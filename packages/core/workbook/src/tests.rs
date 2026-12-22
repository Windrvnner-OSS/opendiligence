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
        own: Vec::new(),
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
        verify(original.model().clone(), &batch(), &bytes)
    };
    check(intended.clone()).unwrap();
    assert!(check(original.model().clone()).is_err());
    for (i, sheet) in intended.sheets.iter().enumerate() {
        let mut extra = intended.clone();
        extra.sheets[i].set_calculated_value(CellRef::new(1, 0), literal(&json!("extra")).unwrap());
        let error = check(extra).unwrap_err().to_string();
        assert_eq!(
            error,
            format!("Refused: Unexpected change in {}!A2", sheet.name)
        );
    }
    // Only Excel gives a formula a new result.
    for (formula, value) in [("A1+1", 3), ("10+1", 2)] {
        let mut altered = intended.clone();
        let cell = altered.sheets[0].cell_mut(CellRef::new(0, 1)).unwrap();
        (cell.formula, cell.value) = (Some(formula.into()), literal(&json!(value)).unwrap());
        assert_eq!(
            check(altered).unwrap_err().to_string(),
            "Refused: Unexpected change in Log!B1"
        );
    }
    let mut resized = intended.clone();
    resized.sheets[1].row_heights.insert(0, 44.);
    assert!(check(resized).is_err());
    intended.sheets[2].set_cell(CellRef::new(0, 0), Cell::default());
    assert!(check(intended).is_err());
}

#[test]
fn lists_hidden_sheets_without_cells() {
    let sheets = catalog(&Workbook::open(LOG).unwrap()).unwrap();
    assert_eq!(sheets[1]["visibility"], "visible");
    for (i, name, visibility) in [(0, "Notes", "hidden"), (2, "Lists", "veryHidden")] {
        assert_eq!(
            sheets[i],
            json!({"name":name,"visibility":visibility,"editable":false,"internal":true,"totals":[],"merged":[],"formulas":[],"hidden":{},"cells":{}})
        );
    }
}

#[test]
fn keeps_hidden_content_and_totals_out_of_the_cells() {
    let read = |bytes: &[u8]| {
        let sheets = catalog(&Workbook::open(bytes).unwrap()).unwrap();
        let shown =
            ["E6", "E7", "K6", "K7", "N5"].map(|cell| sheets[1]["cells"].get(cell).is_some());
        json!([
            sheets[1]["hidden"],
            sheets[1]["formulas"],
            sheets[1]["totals"],
            shown
        ])
    };
    let hide = |row: u32, col: u32| {
        let mut model = Workbook::open(LOG).unwrap().model().clone();
        model.sheets[1].row_heights.insert(row - 1, 0.0);
        model.sheets[1].col_widths.insert(col, 0.0);
        read(&package(model))
    };
    // Rows and columns without content don't count.
    assert_eq!(
        hide(9, 20),
        json!([{}, ["E7"], [], [true, true, true, true, true]])
    );
    // The formula in E7 has no result. Column K has the questions.
    let hidden = json!({"E7": null, "K5": "Question / Request", "K6": "First question", "K7": "Second question"});
    assert_eq!(
        hide(7, 10),
        json!([hidden, ["E7"], [], [true, false, false, false, true]])
    );

    // A table over the numbers only, with row 7 as its totals.
    let mut parts = unzip_parts(LOG).unwrap();
    for (name, from, to) in [
        (
            "xl/worksheets/sheet2.xml",
            "</worksheet>",
            r#"<tableParts count="1"><tablePart xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></tableParts></worksheet>"#,
        ),
        (
            "[Content_Types].xml",
            "</Types>",
            r#"<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/></Types>"#,
        ),
    ] {
        let (_, xml) = parts.iter_mut().find(|(part, _)| part == name).unwrap();
        *xml = std::str::from_utf8(xml)
            .unwrap()
            .replace(from, to)
            .into_bytes();
    }
    for (name, xml) in [
        (
            "xl/tables/table1.xml",
            r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="T" displayName="T" ref="E5:E7" totalsRowCount="1"><tableColumns count="1"><tableColumn id="1" name="Number"/></tableColumns></table>"#,
        ),
        (
            "xl/worksheets/_rels/sheet2.xml.rels",
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>"#,
        ),
    ] {
        parts.push((name.into(), xml.into()));
    }
    // K7 is beside the table.
    let shown = json!([{}, [], [7], [true, false, true, true, true]]);
    assert_eq!(read(&rezip_parts(&parts).unwrap()), shown);
}

#[test]
fn reads_formula_values_and_merged_headings() {
    let cells = |book: &Workbook, sheet: usize| catalog(book).unwrap()[sheet]["cells"].clone();
    let marks = |book: &Workbook, sheet: usize| {
        let sheets = catalog(book).unwrap();
        ["merged", "formulas"].map(|key| sheets[sheet][key].clone())
    };
    // The formula in E7 has no value.
    let log = Workbook::open(LOG).unwrap();
    assert_eq!(marks(&log, 1), [json!(["N5"]), json!(["E7"])]);
    assert_eq!(marks(&source(), 0), [json!([]), json!(["B1"])]);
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
    let write = |filter: &str, cell: &str, append: u32| {
        let mut parts = unzip_parts(LOG).unwrap();
        let (_, xml) = parts
            .iter_mut()
            .find(|(p, _)| p == "xl/worksheets/sheet2.xml")
            .unwrap();
        *xml = std::str::from_utf8(xml)
            .unwrap()
            .replace(
                "</sheetData>",
                &format!("</sheetData><autoFilter ref=\"{filter}\"/>"),
            )
            .replace("</mergeCells>", "<mergeCell ref=\"Q7:R7\"/></mergeCells>")
            .into_bytes();
        let mut batch = batch();
        (batch.sheet, batch.header, batch.append) = ("Q&A".into(), 5, append);
        batch.own = vec!["E5".into(), "K5".into()];
        (batch.changes[0].cell, batch.changes[0].before) = (cell.into(), json!(""));
        if append > 0 {
            batch.changes.push(Change {
                cell: "E8".into(),
                before: json!(""),
                value: json!(3),
            });
        }
        edit(&rezip_parts(&parts).unwrap(), &mut batch, false)
    };
    let heading = "P5 is outside the log's table or filter. Add this heading in Excel, \
        inside the table or filter, then check the columns in Project Settings";
    let row = "F8 is outside the log's table or filter. Extend it in Excel first";
    // O5 is merged into N5 and has no entry in the file.
    for (filter, cell, append, reason) in [
        ("E5:E7", "O5", 0, "O5 is hidden, merged or linked"),
        (
            "E5:E7",
            "E7",
            0,
            "E7 is a formula. Clear it in Excel if the app should fill in this cell",
        ),
        ("E5:E7", "F8", 1, row),
        ("E5:E7", "P5", 0, heading),
        // With a question in the same batch.
        ("E5:E7", "P5", 1, heading),
        // The filter starts above the headings.
        ("E4:N7", "P5", 0, heading),
        // A merged area below the new heading.
        ("E5:R7", "Q5", 0, "Q7:R7 is hidden, merged or linked"),
    ] {
        let error = write(filter, cell, append).unwrap_err();
        assert_eq!(error.to_string(), format!("Refused: Q&A!{reason}"));
    }
    // This filter is beside the log.
    write("S5:T7", "P5", 0).unwrap();
}

#[test]
fn names_what_stops_new_questions() {
    let add = |cells: &str, filter: &str, table: &str| {
        let mut parts = unzip_parts(LOG).unwrap();
        for (name, xml) in &mut parts {
            let text = std::str::from_utf8(xml).unwrap();
            *xml = match &**name {
                "xl/worksheets/sheet2.xml" => text
                    .replace("</sheetData>", &format!("{cells}</sheetData>{filter}"))
                    .replace(
                        "</worksheet>",
                        r#"<tableParts count="1"><tablePart xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></tableParts></worksheet>"#,
                    ),
                "[Content_Types].xml" => text.replace(
                    "</Types>",
                    r#"<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/></Types>"#,
                ),
                _ => continue,
            }
            .into_bytes();
        }
        let columns = "EFGHIJKLM".chars().zip(1..);
        let columns = columns.map(|(name, id)| {
            let formula = table
                .contains("calculated")
                .then_some("<calculatedColumnFormula>1</calculatedColumnFormula>");
            format!(
                r#"<tableColumn id="{id}" name="{name}">{}</tableColumn>"#,
                formula.unwrap_or_default()
            )
        });
        let (range, attributes) = table.split_once(' ').unwrap_or((table, ""));
        let xml = format!(
            r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Requests" displayName="Requests" ref="{range}" {attributes}><tableColumns count="9">{}</tableColumns></table>"#,
            columns.collect::<String>()
        );
        parts.push(("xl/tables/table1.xml".into(), xml.into_bytes()));
        parts.push((
            "xl/worksheets/_rels/sheet2.xml.rels".into(),
            br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>"#.to_vec(),
        ));
        let mut batch = batch();
        (batch.sheet, batch.header, batch.append) = ("Q&A".into(), 5, 1);
        (batch.changes[0].cell, batch.changes[0].before) = ("E8".into(), json!(""));
        edit(&rezip_parts(&parts).unwrap(), &mut batch, false)
    };
    let boundary = |range: &str| {
        format!(
            "The table or filter in Q&A!{range} must run from the headings in row 5 to the last question in row 7. \
             Change its range or remove it in Excel, or move it to another sheet if it isn't part of the log"
        )
    };
    let sorted = "The filter in Q&A!E5:M7 is sorted, or another app saved it. \
        Turn the filter off and on again in Excel";
    let header = "The table in Q&A!E5:M7 has a totals row or no header row. Change that in Excel, under Table Design";
    let calculated = "The table in Q&A!E5:M7 has a column that Excel fills with a formula, which the app can't extend. \
        Convert the table to a range in Excel, under Table Design";
    let below = "Q&A!K9 has content below the last question. \
        Unhide it if it is hidden, then move or delete it in Excel";
    let total = r#"<row r="9" hidden="1"><c r="K9"><v>2</v></c></row>"#;
    let sort = r#"<autoFilter ref="E5:M7"><sortState ref="E6:M7"/></autoFilter>"#;
    for (cells, filter, table, refusal) in [
        (total, "", "E5:M7", below.to_owned()),
        ("", "", "E5:M9", boundary("E5:M9")),
        ("", "", "E4:M7", boundary("E4:M7")),
        (
            "",
            r#"<autoFilter ref="E5:M8"/>"#,
            "E5:M7",
            boundary("E5:M8"),
        ),
        ("", sort, "E5:M7", sorted.to_owned()),
        ("", "", "E5:M7 totalsRowCount=\"1\"", header.to_owned()),
        ("", "", "E5:M7 headerRowCount=\"0\"", header.to_owned()),
        (
            "",
            "",
            "E5:M7 comment=\"calculated\"",
            calculated.to_owned(),
        ),
    ] {
        let error = add(cells, filter, table).unwrap_err();
        assert_eq!(error.to_string(), format!("Refused: {refusal}"));
    }
    let blank = r#"<row r="9"><c r="K9" t="str"><f>IF(E9="","",1)</f><v></v></c></row>"#;
    let book = Workbook::open(&add(blank, "", "E5:M7").unwrap()).unwrap();
    assert_eq!(book.model().tables[0].range.to_a1(), "E5:M8");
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
        own: Vec::new(),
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
        json!([{"name":"Q&A","visibility":"visible","editable":true,"internal":false,"totals":[],"merged":[],"formulas":[],"hidden":{},"cells":{
            "E3":"Project []","E5":"Number","F5":"Date of Question","G5":"Asking Party / Firm",
            "H5":"Category","I5":"Status","J5":"Priority","K5":"Question / Request",
            "L5":"Response Date","M5":"Answer","N5":"VDR Reference Folder / referenced file"
        }}])
    );
    let mut first = Batch {
        sheet: "Q&A".into(),
        header: 5,
        append: 1,
        own: Vec::new(),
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
fn numbers_many_questions_in_one_save() {
    let mut sheet = Sheet::new("Log");
    for row in 1..=2000 {
        sheet.set_calculated_value(CellRef::new(row, 1), literal(&json!("Question")).unwrap());
    }
    let log = package(WorkbookModel {
        sheets: vec![sheet],
        ..Default::default()
    });
    let number = |rows: Vec<u32>| {
        let mut batch = batch();
        batch.changes = (rows.into_iter())
            .map(|row| Change {
                cell: format!("A{}", row + 1),
                before: json!(""),
                value: json!(row),
            })
            .collect();
        edit(&log, &mut batch, false)
    };
    let book = Workbook::open(&number((1..=2000).collect()).unwrap()).unwrap();
    for row in 1..=2000 {
        let cell = book.model().sheets[0].cell(CellRef::new(row, 0)).unwrap();
        assert_eq!(cell.value, literal(&json!(row)).unwrap());
    }
    let every_other = |count: u32| number((1..=count).map(|i| i * 2).collect());
    every_other(128).unwrap();
    assert_eq!(
        every_other(129).unwrap_err().to_string(),
        "Refused: This save changes too many separate cells. Save fewer questions or answers at a time, \
         or number the questions in Excel first"
    );
}
