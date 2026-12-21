use super::*;
use betteroffice_xlsx::{Cell, CellRange};
use ooxml_opc::{rezip_parts, unzip_parts};
use xlsx_model::VAlign;

const LOG: &[u8] = include_bytes!("fixtures/log.xlsx");

fn batch() -> Batch {
    Batch {
        sheet: "Log".into(),
        header: 1,
        append: 0,
        changes: vec![Change {
            cell: "A1".into(),
            before: json!(1),
            value: json!(2),
        }],
    }
}

fn source() -> Workbook {
    let mut sheets = ["Log", "Other", "Hidden", "Internal"].map(Sheet::new);
    for sheet in &mut sheets {
        sheet.set_calculated_value(CellRef::new(0, 0), literal(&json!(1)).unwrap());
    }
    sheets[0].set_cell(
        CellRef::new(0, 1),
        Cell {
            formula: Some("A1+1".into()),
            value: literal(&json!(2)).unwrap(),
            style: None,
        },
    );
    Workbook::open(&package(WorkbookModel {
        sheets: sheets.to_vec(),
        ..Default::default()
    }))
    .unwrap()
}

fn package(model: WorkbookModel) -> Vec<u8> {
    let bytes = Workbook::from_model(model).unwrap().save().unwrap();
    let mut parts = unzip_parts(&bytes).unwrap();
    let (_, xml) = parts
        .iter_mut()
        .find(|(p, _)| p == "xl/workbook.xml")
        .unwrap();
    *xml = std::str::from_utf8(xml)
        .unwrap()
        .replace("name=\"Hidden\"", "name=\"Hidden\" state=\"hidden\"")
        .replace(
            "name=\"Internal\"",
            "name=\"Internal\" state=\"veryHidden\"",
        )
        .into_bytes();
    rezip_parts(&parts).unwrap()
}

#[test]
fn rejects_extra_edits_even_when_the_writer_and_reopened_output_agree() {
    let original = source();
    let mut intended = original.model().clone();
    intended.sheets[0].set_calculated_value(CellRef::new(0, 0), literal(&json!(2)).unwrap());
    let check = |model| {
        let bytes = package(model);
        // Simulate an unintended edit made in memory before the writer saved.
        let edited = Workbook::open(&bytes).unwrap();
        verify(original.model().clone(), &batch(), &edited, &bytes, None)
    };
    // A writer that missed recalculation would also omit the cache from its
    // change report. The reopened file still agrees with that stale writer.
    assert_eq!(
        check(intended.clone()).unwrap_err().to_string(),
        "Unexpected change in Log!B1"
    );
    intended.sheets[0].set_calculated_value(CellRef::new(0, 1), literal(&json!(3)).unwrap());
    check(intended.clone()).unwrap();
    assert!(check(original.model().clone()).is_err());
    for (i, sheet) in intended.sheets.iter().enumerate() {
        let mut extra = intended.clone();
        extra.sheets[i].set_calculated_value(CellRef::new(1, 0), literal(&json!("extra")).unwrap());
        let error = check(extra).unwrap_err().to_string();
        assert_eq!(error, format!("Unexpected change in {}!A2", sheet.name));
    }
    let mut altered = intended.clone();
    altered.sheets[0]
        .cell_mut(CellRef::new(0, 1))
        .unwrap()
        .formula = Some("10+1".into());
    assert!(check(altered).is_err());
    let mut resized = intended.clone();
    resized.sheets[1].row_heights.insert(0, 44.);
    assert!(check(resized).is_err());
    intended.sheets[2].set_cell(CellRef::new(0, 0), Cell::default());
    assert!(check(intended).is_err());
}

#[test]
fn accepts_dependent_calculation_and_preserves_other_sheets() {
    let input = source().save().unwrap();
    let bytes = edit(&input, &mut batch(), false).unwrap();
    let book = Workbook::open(&bytes).unwrap();
    let cell = book.model().sheets[0].cell(CellRef::new(0, 1)).unwrap();
    assert_eq!(cell.formula.as_deref(), Some("A1+1"));
    assert_eq!(cell.value, literal(&json!(3)).unwrap());
    assert_eq!(book.model().sheets[1..], source().model().sheets[1..]);
}

#[test]
fn only_dependent_volatile_results_may_change() {
    let mut model = source().model().clone();
    let at = CellRef::new(0, 1);
    model.sheets[0].cell_mut(at).unwrap().formula = Some("A1+RAND()".into());
    let bytes = edit(&package(model.clone()), &mut batch(), false).unwrap();
    let book = Workbook::open(&bytes).unwrap();
    assert_eq!(
        book.model().sheets[0].cell(at).unwrap().formula.as_deref(),
        Some("A1+RAND()")
    );
    model.sheets[0].cell_mut(at).unwrap().formula = Some("RAND()".into());
    assert!(edit(&package(model), &mut batch(), false).is_err());
}

#[test]
fn lists_hidden_sheets_without_cells() {
    let sheets = catalog(&Workbook::open(LOG).unwrap()).unwrap();
    assert_eq!(sheets[1]["visibility"], "visible");
    for (i, name, visibility) in [(0, "Notes", "hidden"), (2, "Lists", "veryHidden")] {
        assert_eq!(
            sheets[i],
            json!({"name":name,"visibility":visibility,"editable":false,"internal":true,"cells":{}})
        );
    }
}

#[test]
fn reads_formula_values_and_merged_headings() {
    let cells = |book: &Workbook, sheet: usize| catalog(book).unwrap()[sheet]["cells"].clone();
    let mut model = source().model().clone();
    assert_eq!(cells(&source(), 0), json!({"A1": 1.0, "B1": 2.0}));
    // A covered cell can still hold a value that Excel never shows.
    model.sheets[0]
        .merges
        .push(CellRange::parse_a1("A1:B1").unwrap());
    assert_eq!(
        cells(&Workbook::open(&package(model)).unwrap(), 0),
        json!({"A1": 1.0, "B1": null})
    );
    let mut model = Workbook::open(LOG).unwrap().model().clone();
    let at = CellRef::parse_a1("F6").unwrap();
    let zero = Cell {
        formula: Some("Notes!B1".into()),
        value: literal(&json!(0)).unwrap(),
        style: model.sheets[1].effective_style(at),
    };
    model.sheets[1].set_cell(at, zero);
    // A date formula over a blank cell saves 0, which is no date.
    assert_eq!(
        cells(&Workbook::open(&package(model)).unwrap(), 1)["F6"],
        0.0
    );
    let log = cells(&Workbook::open(LOG).unwrap(), 1);
    assert_eq!(log.get("E7"), Some(&Value::Null));
    assert_eq!(log["N5"], "VDR Reference");
    assert!(log["O5"].is_null());
}

#[test]
fn writes_real_dates_only_where_the_cell_shows_dates() {
    let append = |date: &str| Batch {
        sheet: "Q&A".into(),
        header: 5,
        append: 1,
        changes: [
            ("F8", json!({"date":date})),
            ("L8", json!({"date":date})),
            ("G8", json!({"date":date})),
            ("K8", json!("Third question")),
        ]
        .map(|(cell, value)| Change {
            cell: cell.into(),
            before: json!(""),
            value,
        })
        .into(),
    };
    let mut from_1904 = Workbook::open(LOG).unwrap().model().clone();
    from_1904.date_system = DateSystem::V1904;
    for (source, date, serial, days) in [
        (LOG, "2026-12-21", 46377, 20808),
        (&package(from_1904), "2028-02-29", 45350, 21243),
    ] {
        let bytes = edit(source, &mut append(date), false).unwrap();
        let book = Workbook::open(&bytes).unwrap();
        let sheet = &book.model().sheets[1];
        let cell = |a1| sheet.cell(CellRef::parse_a1(a1).unwrap()).unwrap();
        let cells = &catalog(&book).unwrap()[1]["cells"];
        for at in ["F8", "L8"] {
            assert_eq!(cell(at).value, literal(&json!(serial)).unwrap());
            assert_eq!(cells[at], json!({"days":days}));
        }
        assert_eq!(cells["G8"], date);
        let styles = &book.model().styles;
        let style = cell("K8").style.unwrap();
        let alignment = styles.alignment_for(style).unwrap();
        assert!(alignment.wrap_text && alignment.v == Some(VAlign::Top));
        let font = styles.font_for(style).unwrap();
        assert_eq!(
            (font.name.as_deref(), font.size_pt),
            (Some("Arial"), Some(10.))
        );
        assert_eq!(sheet.freeze_pane.unwrap().rows, 5);
    }
    for date in ["2026-02-31", "2026-13-01", "2026-2-3", "1899-12-31"] {
        let error = edit(LOG, &mut append(date), false).unwrap_err();
        assert_eq!(error.to_string(), "Invalid date");
    }
}
