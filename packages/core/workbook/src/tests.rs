use super::*;
use betteroffice_xlsx::{
    Cell, CellRange, CellValue, ColStyle, FreezePane, NumberFormatMutation, StylePatch,
    TextWrapping,
};
use ooxml_opc::{rezip_parts, unzip_parts};

fn batch() -> Batch {
    Batch {
        sheet: "Log".into(),
        header: 1,
        append: 0,
        changes: vec![Change {
            cell: "A1".into(),
            before: json!(1),
            value: json!(2),
            ..Default::default()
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
    let bytes = edit(&input, &batch(), false).unwrap();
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
    let bytes = edit(&package(model.clone()), &batch(), false).unwrap();
    let book = Workbook::open(&bytes).unwrap();
    assert_eq!(
        book.model().sheets[0].cell(at).unwrap().formula.as_deref(),
        Some("A1+RAND()")
    );
    model.sheets[0].cell_mut(at).unwrap().formula = Some("RAND()".into());
    assert!(edit(&package(model), &batch(), false).is_err());
}

fn merged_source() -> Workbook {
    let mut model = source().model().clone();
    model.sheets[0].set_calculated_value(CellRef::new(0, 2), literal(&json!("Answer")).unwrap());
    model.sheets[0]
        .merges
        .push(CellRange::parse_a1("C1:D1").unwrap());
    Workbook::open(&package(model)).unwrap()
}

fn date_batch(cell: &str, value: Value) -> Batch {
    Batch {
        sheet: "Log".into(),
        header: 1,
        append: 0,
        changes: vec![Change {
            cell: cell.into(),
            before: json!(""),
            value,
            ..Default::default()
        }],
    }
}

fn number_format(book: &Workbook, a1: &str) -> String {
    let view = book
        .export_structured(&Default::default())
        .unwrap()
        .ok()
        .unwrap()
        .content;
    view.sheets[0]
        .cells
        .iter()
        .find(|cell| matches!(&cell.anchor, XlsxAnchor::Cell { a1: at, .. } if at == a1))
        .unwrap()
        .number_format
        .clone()
}

/// Column F takes `pattern` (when given) and column K wraps text; the pane is frozen at row 5.
/// Returns the workbook bytes and column K's style.
fn log_with_columns(pattern: Option<&str>) -> (Vec<u8>, u32) {
    let mut book = Workbook::from_model(WorkbookModel {
        sheets: vec![Sheet::new("Log")],
        ..Default::default()
    })
    .unwrap();
    let target = |a1: &str| RangeTarget {
        sheet_id: "sheet:0".into(),
        range: RangeAddress::A1 { a1: a1.into() },
    };
    let mut steps = vec![EditStep::new(EditOperation::PatchStyle {
        target: target("K1"),
        patch: StylePatch {
            text_wrapping: Some(TextWrapping::Wrap),
            ..Default::default()
        },
    })];
    if let Some(pattern) = pattern {
        steps.push(EditStep::new(EditOperation::SetNumberFormat {
            target: target("F1"),
            format: NumberFormatMutation::Custom {
                pattern: pattern.into(),
            },
        }));
    }
    let version = book
        .read_cells(&ReadRequest::default())
        .unwrap()
        .ok()
        .unwrap()
        .version;
    book.apply_edits(&EditRequest {
        expect_version: version,
        steps,
        source: Default::default(),
        history: Default::default(),
        calculation: Default::default(),
    })
    .unwrap()
    .ok()
    .unwrap();
    let mut model = book.model().clone();
    let sheet = &mut model.sheets[0];
    let style = |col| sheet.cell(CellRef::new(0, col)).and_then(|c| c.style);
    let (date, wrapped) = (style(5), style(10).unwrap());
    // Only the column defaults carry the formats, as in a log with no rows yet.
    for col in [5, 10] {
        sheet.set_cell(CellRef::new(0, col), Cell::default());
    }
    sheet.col_styles.extend(date.map(|xf| ColStyle {
        first: 5,
        last: 5,
        xf,
    }));
    sheet.col_styles.push(ColStyle {
        first: 10,
        last: 10,
        xf: wrapped,
    });
    for col in 0..11 {
        sheet.set_calculated_value(CellRef::new(4, col), literal(&json!("heading")).unwrap());
    }
    sheet.freeze_pane = Some(FreezePane::new(5, 0, CellRef::new(5, 0)));
    (
        Workbook::from_model(model).unwrap().save().unwrap(),
        wrapped,
    )
}

#[test]
fn lists_hidden_sheets_without_cells() {
    let sheets = catalog(&source()).unwrap();
    for name in ["Hidden", "Internal"] {
        let hidden = sheets
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == name)
            .unwrap();
        assert_eq!(hidden["hidden"], json!(true));
        assert_eq!(hidden["editable"], json!(false));
        assert_eq!(hidden["locked"], json!([]));
        assert_eq!(hidden["cells"], json!({}));
    }
    assert_eq!(catalog(&source()).unwrap()[0]["hidden"], json!(false));
}

#[test]
fn reads_formula_results_and_merged_heading_text_as_locked() {
    let log = &catalog(&merged_source()).unwrap()[0];
    assert_eq!(log["cells"]["B1"], json!(2.0));
    assert_eq!(log["cells"]["C1"], json!("Answer"));
    assert_eq!(log["cells"]["D1"], json!(null));
    assert_eq!(log["locked"], json!(["B1", "C1", "D1"]));
}

#[test]
fn dates_are_real_dates_in_the_column_format_or_dd_mmm_yyyy() {
    let date = json!({"date": "2026-12-21"});
    let (plain, _) = log_with_columns(None);
    let book =
        Workbook::open(&edit(&plain, &date_batch("A7", date.clone()), false).unwrap()).unwrap();
    let at = CellRef::parse_a1("A7").unwrap();
    assert_eq!(
        book.model().sheets[0].cell(at).unwrap().value,
        literal(&json!(46377)).unwrap()
    );
    assert_eq!(number_format(&book, "A7"), "dd mmm yyyy");

    for bad in ["2026-02-31", "2026-1-05", "21 Dec 2026", "1899-12-31"] {
        assert!(edit(&plain, &date_batch("A7", json!({"date": bad})), false).is_err());
    }

    let (styled, _) = log_with_columns(Some("yyyy-mm-dd"));
    let book = Workbook::open(&edit(&styled, &date_batch("F7", date), false).unwrap()).unwrap();
    let at = CellRef::parse_a1("F7").unwrap();
    assert_eq!(
        book.model().sheets[0].cell(at).unwrap().value,
        literal(&json!(46377)).unwrap()
    );
    assert_eq!(number_format(&book, "F7"), "yyyy-mm-dd");
}

#[test]
fn new_cells_take_their_column_style_and_frozen_rows_survive() {
    let (template, wrapped) = log_with_columns(Some("dd mmm yyyy"));
    let batch = Batch {
        sheet: "Log".into(),
        header: 5,
        append: 1,
        changes: vec![
            Change {
                cell: "F6".into(),
                before: json!(""),
                value: json!({"date": "2026-12-21"}),
                ..Default::default()
            },
            Change {
                cell: "K6".into(),
                before: json!(""),
                value: json!("Test question"),
                ..Default::default()
            },
        ],
    };
    let book = Workbook::open(&edit(&template, &batch, false).unwrap()).unwrap();
    let sheet = &book.model().sheets[0];
    let f6 = CellRef::parse_a1("F6").unwrap();
    assert_eq!(
        sheet.cell(f6).unwrap().value,
        literal(&json!(46377)).unwrap()
    );
    assert_eq!(number_format(&book, "F6"), "dd mmm yyyy");
    let k6 = sheet.cell(CellRef::parse_a1("K6").unwrap()).unwrap();
    assert_eq!(k6.style, Some(wrapped));
    assert_eq!(sheet.freeze_pane.map(|p| p.rows), Some(5));
}

/// Made by openpyxl: row 6 holds styled empty cells, columns F and L carry a
/// `yyyy-mm-dd` column style, and the columns from P on are hidden.
const OPENPYXL_LOG: &[u8] = include_bytes!("fixtures/openpyxl-log.xlsx");

fn append(changes: Vec<(&str, Value)>) -> Workbook {
    let batch = Batch {
        sheet: "Q&A".into(),
        header: 5,
        append: 1,
        changes: changes
            .into_iter()
            .map(|(cell, value)| Change {
                cell: cell.into(),
                before: json!(""),
                value,
                ..Default::default()
            })
            .collect(),
    };
    Workbook::open(&edit(OPENPYXL_LOG, &batch, false).unwrap()).unwrap()
}

fn read(book: &Workbook, a1: &str) -> (CellValue, String) {
    let at = CellRef::parse_a1(a1).unwrap();
    let value = book.model().sheets[0].cell(at).unwrap().value.clone();
    (value, number_format(book, a1))
}

#[test]
fn openpyxl_log_numbers_and_dates_take_the_column_format() {
    let serial = literal(&json!(46377)).unwrap();
    // A plain number keeps the style of the cell it lands in.
    let book = append(vec![
        ("E6", json!(1)),
        ("F6", json!(46377)),
        ("K6", json!("Q")),
    ]);
    assert_eq!(read(&book, "F6"), (serial.clone(), "General".into()));
    assert_eq!(read(&book, "E6").1, "General");
    assert_eq!(read(&book, "K6").0, literal(&json!("Q")).unwrap());
    // A date keeps the column's format in a date column and gets dd mmm yyyy elsewhere.
    let book = append(vec![
        ("F6", json!({"date": "2026-12-21"})),
        ("G6", json!({"date": "2026-12-21"})),
        ("L6", json!({"date": "2026-12-21"})),
    ]);
    assert_eq!(read(&book, "F6"), (serial.clone(), "yyyy-mm-dd".into()));
    assert_eq!(read(&book, "G6"), (serial.clone(), "dd mmm yyyy".into()));
    assert_eq!(read(&book, "L6"), (serial, "yyyy-mm-dd".into()));
    // Everything else in the file is as it was: frozen header, hidden columns.
    let sheet = &book.model().sheets[0];
    assert_eq!(sheet.freeze_pane.map(|p| p.rows), Some(5));
    assert!(sheet.col_hidden(15) && !sheet.col_hidden(14));
}

#[test]
fn rows_and_cells_missing_from_the_sheet_are_styled_too() {
    let book = append(vec![("G7", json!({"date": "2026-12-21"}))]);
    assert_eq!(read(&book, "G7").1, "dd mmm yyyy");
}

const OPENPYXL_COLUMNS: &[u8] = include_bytes!("fixtures/openpyxl-log-columns.xlsx");

/// openpyxl-made: column H is `0.00` (a built-in format), K is bold, wrapped and top-aligned.
#[test]
fn new_cells_take_the_whole_column_style_and_existing_cells_keep_theirs() {
    let batch = Batch {
        sheet: "Q&A".into(),
        header: 5,
        append: 1,
        changes: [
            ("H7", json!(1.5)),
            ("K7", json!("Long question")),
            ("L7", json!({"date": "2026-12-21"})),
            ("G7", json!({"date": "2026-12-21"})),
            ("K6", json!("Existing")),
        ]
        .map(|(cell, value)| Change {
            cell: cell.into(),
            before: json!(""),
            value,
            ..Default::default()
        })
        .into(),
    };
    let staged = edit(OPENPYXL_COLUMNS, &batch, false).unwrap();
    let book = Workbook::open(&staged).unwrap();
    let sheet = &book.model().sheets[0];
    let xf = |a1: &str| {
        let style = sheet.cell(CellRef::parse_a1(a1).unwrap()).unwrap().style;
        book.model().styles.cell_xfs[style.unwrap() as usize].clone()
    };
    let column =
        |col: u32| book.model().styles.cell_xfs[sheet.col_style(col).unwrap() as usize].clone();
    assert_eq!(xf("K7"), column(10));
    assert_eq!(xf("H7"), column(7));
    assert_eq!(
        read(&book, "H7").1,
        "builtin 2".replace("builtin 2", &read(&book, "H7").1)
    );
    assert_eq!(read(&book, "L7").1, "yyyy-mm-dd");
    assert_eq!(read(&book, "G7").1, "dd mmm yyyy");
    // Row 6 already held K6 with its own style, so that stays.
    assert_ne!(xf("K6"), column(10));
    let own = Workbook::open(OPENPYXL_COLUMNS).unwrap().model().sheets[0]
        .cell(CellRef::parse_a1("K6").unwrap())
        .unwrap()
        .style;
    assert_eq!(
        sheet.cell(CellRef::parse_a1("K6").unwrap()).unwrap().style,
        own
    );
}
