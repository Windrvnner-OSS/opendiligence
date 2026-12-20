use super::*;
use betteroffice_xlsx::Cell;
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
