use super::*;
use betteroffice_xlsx::{Cell, CellRange, Sheet};
use ooxml_opc::{rezip_parts, unzip_parts};
use xlsx_model::{Color, Fill, HAlign, VAlign};

const LOG: &[u8] = include_bytes!("fixtures/log.xlsx");
const TEMPLATE: &[u8] = include_bytes!("../../src/diligence/qa/template.xlsx");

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
    // A date formula over a blank cell saves 0. Neither that nor a day past 9999 is a date.
    for value in [0., 2_026_122_101.] {
        let mut model = Workbook::open(LOG).unwrap().model().clone();
        let sheet = &mut model.sheets[1];
        let at = CellRef::parse_a1("F6").unwrap();
        let cell = Cell {
            formula: Some("Notes!B1".into()),
            value: CellValue::Number { value },
            style: sheet.effective_style(at),
        };
        sheet.set_cell(at, cell);
        let log = cells(&Workbook::open(&package(model)).unwrap(), 1);
        assert_eq!(log["F6"], value);
    }
    let log = cells(&Workbook::open(LOG).unwrap(), 1);
    assert_eq!(log.get("E7"), Some(&Value::Null));
    assert_eq!(log["N5"], "VDR Reference");
}

#[test]
fn names_the_cell_it_cannot_write() {
    let mut parts = unzip_parts(LOG).unwrap();
    let (_, xml) = parts
        .iter_mut()
        .find(|(p, _)| p == "xl/worksheets/sheet2.xml")
        .unwrap();
    *xml = std::str::from_utf8(xml)
        .unwrap()
        .replace("</sheetData>", "</sheetData><autoFilter ref=\"E5:E7\"/>")
        .into_bytes();
    let filtered = rezip_parts(&parts).unwrap();
    // O5 is merged into N5 and has no entry in the file.
    for (cell, append, reason) in [
        ("O5", 0, "hidden, merged or linked"),
        ("E7", 0, "a formula"),
        ("F8", 1, "outside the log's table or filter"),
    ] {
        let mut batch = batch();
        (batch.sheet, batch.header, batch.append) = ("Q&A".into(), 5, append);
        (batch.changes[0].cell, batch.changes[0].before) = (cell.into(), json!(""));
        let error = edit(&filtered, &mut batch, false).unwrap_err();
        assert_eq!(error.to_string(), format!("Q&A!{cell} is {reason}"));
    }
}

#[test]
fn writes_real_dates_only_where_the_cell_shows_dates() {
    for (format, date) in [
        ("dd mmm yyyy", true),
        (builtin_format_code(14).unwrap(), true),
        ("[$-409]d-mmm-yy", true),
        ("0 \"days\"", false),
        ("[$KYD] #,##0", false),
        ("[Red]mmm\\-yy", false),
        ("\"Due by \"dd mmm", false),
        ("0.00%", false),
        ("General", false),
    ] {
        assert_eq!(is_date(format), date, "{format}");
    }
    let append = |days: i64| Batch {
        sheet: "Q&A".into(),
        header: 5,
        append: 1,
        changes: [
            ("F8", json!({"days":days})),
            ("L8", json!({"days":days})),
            ("G8", json!({"days":days})),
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
    for (source, serial) in [(LOG, 46377), (&package(from_1904), 44915)] {
        let bytes = edit(source, &mut append(20808), false).unwrap();
        let book = Workbook::open(&bytes).unwrap();
        let sheet = &book.model().sheets[1];
        let cell = |a1| sheet.cell(CellRef::parse_a1(a1).unwrap()).unwrap();
        let cells = &catalog(&book).unwrap()[1]["cells"];
        for at in ["F8", "L8"] {
            assert_eq!(cell(at).value, literal(&json!(serial)).unwrap());
            assert_eq!(cells[at], json!({"days":20808}));
        }
        assert_eq!(cells["G8"], "2026-12-21");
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
        // 1899-12-31 and 10000-01-01.
        for days in [-25_568, 2_932_897] {
            let error = edit(source, &mut append(days), false).unwrap_err();
            assert_eq!(error.to_string(), "Invalid date");
        }
    }
}

#[test]
fn the_template_matches_the_app_and_takes_a_first_question() {
    let sheets = catalog(&Workbook::open(TEMPLATE).unwrap()).unwrap();
    // The title and headings are the ones in log.ts and template.ts.
    assert_eq!(
        sheets,
        json!([{"name":"Q&A","visibility":"visible","editable":true,"internal":false,"cells":{
            "E3":"Project []","E5":"Number","F5":"Date of Question","G5":"Asking Party / Firm",
            "H5":"Category","I5":"Status","J5":"Priority","K5":"Question / Request",
            "L5":"Response Date","M5":"Answer","N5":"VDR Reference Folder / referenced file"
        }}])
    );
    let mut first = Batch {
        sheet: "Q&A".into(),
        header: 5,
        append: 1,
        changes: [
            ("E3", "Project []", json!("Project Alder")),
            ("E6", "", json!(1)),
            ("K6", "", json!("First question")),
            ("F6", "", json!({"days":20808})),
        ]
        .map(|(cell, before, value)| Change {
            cell: cell.into(),
            before: json!(before),
            value,
        })
        .into(),
    };
    let bytes = edit(TEMPLATE, &mut first, false).unwrap();
    // The other side can see who made a file, with what and when.
    for file in [TEMPLATE, &bytes] {
        for (name, data) in unzip_parts(file).unwrap() {
            let text = String::from_utf8(data).unwrap();
            for mark in [
                "docProps",
                "calcPr",
                "workbookProtection",
                "definedNames",
                "indexedColors",
            ] {
                assert!(!text.contains(mark), "{name} has {mark}");
            }
        }
    }
    let book = Workbook::open(&bytes).unwrap();
    let sheet = &book.model().sheets[0];
    let styles = &book.model().styles;
    let cell = |a1| sheet.cell(CellRef::parse_a1(a1).unwrap()).unwrap();
    let align = |a1| styles.alignment_for(cell(a1).style.unwrap()).unwrap();
    assert_eq!(cell("F6").value, literal(&json!(46377)).unwrap());
    assert_eq!(
        styles.format_code_for(cell("F6").style.unwrap()),
        FormatCode::Custom("dd mmm yyyy")
    );
    assert_eq!(
        [align("E6").h, align("F6").h],
        [Some(HAlign::Left), Some(HAlign::Left)]
    );
    assert!(align("K6").wrap_text);
    // The app's viewer shows a black fill only if the file names the color.
    assert_eq!(
        styles.fill_for(cell("E5").style.unwrap()),
        Some(&Fill::Solid(Color::Rgb("#000000".into())))
    );
    assert_eq!(sheet.freeze_pane.unwrap().rows, 5);
    assert_eq!(
        [14, 15, 16_383].map(|col| sheet.col_hidden(col)),
        [false, true, true]
    );
}

#[test]
fn leaves_today_formulas_for_excel_to_update() {
    let number = |value| CellValue::Number { value };
    let blank = CellValue::Text { value: "".into() };
    let mut model = source().model().clone();
    let set = |model: &mut WorkbookModel, a1, formula: &str, value: &CellValue| {
        let cell = Cell {
            formula: Some(formula.into()),
            value: value.clone(),
            style: None,
        };
        model.sheets[0].set_cell(CellRef::parse_a1(a1).unwrap(), cell);
    };
    let formulas = [
        ("C1", "TODAY()-A1", number(7.)),
        ("D1", "IF(A1>0,TODAY()-A1,\"\")", number(7.)),
        ("E1", "NETWORKDAYS(A1,TODAY())", number(5.)),
        ("F1", "C1+1", number(8.)),
        // The edit changes A1 to 2, so this one is due a date.
        ("G1", "IF(A1=1,\"\",TODAY())", blank.clone()),
    ];
    for (a1, formula, value) in &formulas {
        set(&mut model, a1, formula, value);
    }
    let mut append = batch();
    append.append = 1;
    (append.changes[0].cell, append.changes[0].before) = ("A2".into(), json!(""));
    for mut batch in [batch(), append] {
        let bytes = edit(&package(model.clone()), &mut batch, false).unwrap();
        let book = Workbook::open(&bytes).unwrap();
        for (a1, formula, value) in &formulas {
            let at = CellRef::parse_a1(a1).unwrap();
            let cell = book.model().sheets[0].cell(at).unwrap();
            assert_eq!(cell.formula.as_deref(), Some(*formula));
            assert_eq!(&cell.value, value);
        }
    }
    // None of these lacks only TODAY() or NOW(). "21 Dec" lacks a year, which Excel wouldn't add on opening.
    for formula in [
        "UNKNOWN(A1)",
        "\"21/12/2026\"+A1",
        "TODAY()-\"21/12/2026\"",
        "\"21 Dec\"+A1",
    ] {
        let mut model = model.clone();
        set(&mut model, "H1", formula, &number(1.));
        let error = edit(&package(model), &mut batch(), false).unwrap_err();
        assert!(
            error.to_string().starts_with("Incomplete calculation"),
            "{formula}: {error}"
        );
    }
}
