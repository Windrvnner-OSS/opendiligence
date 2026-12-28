use super::*;
use betteroffice_xlsx::{Cell, CellRange};
use ooxml_opc::{rezip_parts, unzip_parts};
use quick_xml::{NsReader, events::Event, name::ResolveResult};
use std::collections::{BTreeMap, BTreeSet};
use xlsx_model::{Color, ErrorValue, Fill, HAlign, VAlign};

const LOG: &[u8] = include_bytes!("fixtures/log.xlsx");
const TABLES: &[u8] = include_bytes!("fixtures/tables.xlsx");
const PAIR: &[u8] = include_bytes!("fixtures/pair.xlsx");
const CONTINUED: &[u8] = include_bytes!("../../test/diligence/continued.xlsx");
const TEMPLATE: &[u8] = include_bytes!("../../src/diligence/qa/template.xlsx");

fn batch() -> Batch {
    Batch {
        sheet: "Log".into(),
        header: 1,
        append: 0,
        own: Vec::new(),
        asked: Vec::new(),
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

fn edit(file: &[u8], batch: &mut Batch, text_only: bool) -> Result<Vec<u8>> {
    let saved = super::edit(file, batch, text_only)?;
    opens_in_excel(&saved);
    Ok(saved)
}

// Excel offers to repair a file where one of these is wrong.
fn opens_in_excel(file: &[u8]) {
    let files = unzip_parts(file).unwrap();
    let count = files.len();
    let mut parts = BTreeMap::new();
    for (name, xml) in files {
        let mut reader = NsReader::from_reader(xml.as_slice());
        let mut nodes = Vec::new();
        loop {
            let (space, event) = reader.read_resolved_event().unwrap();
            let node = match event {
                Event::Eof => break,
                Event::Start(node) | Event::Empty(node) => node,
                _ => continue,
            };
            assert!(matches!(space, ResolveResult::Bound(_)), "{name}: {node:?}");
            // Fails if an attribute is there twice.
            let attributes = node.attributes().map(|attribute| {
                let attribute = attribute.unwrap();
                let key = String::from_utf8(attribute.key.as_ref().to_vec()).unwrap();
                (key, String::from_utf8(attribute.value.to_vec()).unwrap())
            });
            let attributes: BTreeMap<_, _> = attributes.collect();
            let tag = String::from_utf8(node.local_name().as_ref().to_vec()).unwrap();
            nodes.push((tag, attributes));
        }
        parts.insert(name, nodes);
    }
    assert_eq!(parts.len(), count);
    let nodes = |part: &str, tag: &str| {
        let nodes = parts[part].iter().filter(|(own, _)| own == tag);
        nodes.map(|(_, node)| node).collect::<Vec<_>>()
    };

    let types = "[Content_Types].xml";
    let own: BTreeSet<_> = (nodes(types, "Override").iter())
        .map(|node| node["PartName"].trim_start_matches('/'))
        .collect();
    let extensions = nodes(types, "Default");
    for part in &own {
        assert!(parts.contains_key(*part), "{part} is missing");
    }
    for part in parts.keys().filter(|part| *part != types) {
        let known = (extensions.iter()).any(|node| part.ends_with(&node["Extension"]));
        assert!(known || own.contains(part.as_str()), "{part} has no type");
        let Some((folder, _)) = part.split_once("_rels/") else {
            continue;
        };
        for link in nodes(part, "Relationship") {
            let mut path: Vec<_> = folder.split_terminator('/').collect();
            if link["Target"].starts_with('/') {
                path.clear();
            }
            for step in link["Target"].trim_start_matches('/').split('/') {
                if step == ".." {
                    path.pop();
                } else {
                    path.push(step);
                }
            }
            assert!(parts.contains_key(&path.join("/")), "{part}: {path:?}");
        }
    }

    let mut formulas = BTreeSet::new();
    for (part, nodes) in &parts {
        let Some(sheet) = part.strip_prefix("xl/worksheets/sheet") else {
            continue;
        };
        let (mut row, mut col) = (0, 0);
        for (tag, node) in nodes.iter().take_while(|(tag, _)| tag != "controls") {
            match tag.as_str() {
                "row" => {
                    let next = node["r"].parse().unwrap();
                    assert!(next > row, "{part}: row {next} after {row}");
                    (row, col) = (next, 0);
                }
                "c" => {
                    let at = CellRef::parse_a1(&node["r"]).unwrap();
                    assert!(at.row + 1 == row && at.col + 1 > col, "{part}: {at:?}");
                    col = at.col + 1;
                }
                "f" => {
                    let at = CellRef::new(row - 1, col - 1).to_a1();
                    formulas.insert((sheet.trim_end_matches(".xml").to_owned(), at));
                }
                _ => {}
            }
        }
    }
    for part in parts.keys().filter(|part| part.starts_with("xl/tables/")) {
        let table = nodes(part, "table")[0];
        let mut range = CellRange::parse_a1(&table["ref"]).unwrap();
        let columns = nodes(part, "tableColumn").len();
        assert_eq!((range.end.col - range.start.col + 1) as usize, columns);
        assert_eq!(nodes(part, "tableColumns")[0]["count"], columns.to_string());
        let totals = table
            .get("totalsRowCount")
            .map(|count| count.parse::<u32>().unwrap());
        range.end.row -= totals.unwrap_or_default();
        for filter in nodes(part, "autoFilter") {
            assert_eq!(filter["ref"], range.to_a1());
        }
    }
    if parts.contains_key("xl/calcChain.xml") {
        let mut sheet = String::new();
        let mut chain = BTreeSet::new();
        for node in nodes("xl/calcChain.xml", "c") {
            sheet = node.get("i").cloned().unwrap_or(sheet);
            chain.insert((sheet.clone(), node["r"].clone()));
        }
        assert_eq!(chain, formulas);
    }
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
            json!({"name":name,"visibility":visibility,"editable":false,"internal":true,"tables":[],"merged":[],"formulas":[],"reads":[],"hidden":{},"hiddenRows":[],"hiddenColumns":[],"cells":{}})
        );
    }
}

#[test]
fn reads_a_log_beside_a_large_sheet() {
    let model = Workbook::open(LOG).unwrap().model().clone();
    let mut beside = model.clone();
    let value = CellValue::Number { value: 1.5 };
    let cell = Cell {
        value,
        ..Cell::default()
    };
    for at in (0..4_000).flat_map(|row| (0..10).map(move |col| CellRef::new(row, col))) {
        beside.sheets[2].set_cell(at, cell.clone());
    }
    let [alone, beside] = [model, beside]
        .map(|model| catalog(&Workbook::open(&package(model)).unwrap()).unwrap()[1].clone());
    assert_eq!(beside, alone);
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
            sheets[1]["tables"],
            sheets[1]["hiddenRows"],
            sheets[1]["hiddenColumns"],
            shown
        ])
    };
    let hide = |row: u32, col: u32| {
        let mut model = Workbook::open(LOG).unwrap().model().clone();
        model.sheets[1].row_heights.insert(row - 1, 0.0);
        model.sheets[1].col_widths.insert(col, 0.0);
        read(&package(model))
    };
    // Rows and columns without content are listed too.
    let all = [true, true, true, true, true];
    assert_eq!(
        hide(9, 20),
        json!([{}, [["E7"]], [], [[9, 9]], [["U", "U"]], all])
    );
    // The formula in E7 has no result. Column K has the questions.
    let hidden = json!({"E7": null, "K5": "Question / Request", "K6": "First question", "K7": "Second question"});
    assert_eq!(
        hide(7, 10),
        json!([
            hidden,
            [["E7"]],
            [],
            [[7, 7]],
            [["K", "K"]],
            [true, false, false, false, true]
        ])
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
    let table = json!({"columns": ["E", "E"], "rows": [5, 7], "totals": true, "headings": true});
    let shown = json!([{}, [], [table], [], [], [true, false, true, true, true]]);
    assert_eq!(read(&rezip_parts(&parts).unwrap()), shown);
    let (_, xml) = parts
        .iter_mut()
        .find(|(part, _)| part == "xl/tables/table1.xml")
        .unwrap();
    *xml = (std::str::from_utf8(xml).unwrap())
        .replace(" totalsRowCount", " headerRowCount=\"0\" totalsRowCount")
        .into_bytes();
    let tables = &read(&rezip_parts(&parts).unwrap())[2];
    assert_eq!(tables[0]["headings"], false);
    // A new question extends such a table that starts below the headings.
    let (_, xml) = (parts.iter_mut())
        .find(|(part, _)| part == "xl/tables/table1.xml")
        .unwrap();
    *xml = (std::str::from_utf8(xml).unwrap())
        .replace("E5:E7", "E6:E7")
        .replace(" totalsRowCount=\"1\"", "")
        .into_bytes();
    let longer = ask(&rezip_parts(&parts).unwrap(), "Q&A", 5, 8..=8).unwrap();
    let sheets = catalog(&Workbook::open(&longer).unwrap()).unwrap();
    let table = json!({"columns": ["E", "E"], "rows": [6, 8], "totals": false, "headings": false});
    assert_eq!(sheets[1]["tables"], json!([table]));
}

#[test]
fn lists_the_ranges_that_formulas_and_names_read() {
    let mut model = Workbook::open(LOG).unwrap().model().clone();
    let summary = "COUNTA('Q&A'!$K$6:$K$7)+COUNTA('Q&A'!K:K)+COUNTA(Questions)";
    let same = ((9..=30).chain([40])).map(|row| (0, format!("A{row}"), summary));
    let own = [
        ("T1", "COUNTIF(E6:K7,\"Open\")+K7+SUM(E6:F6)"),
        ("T2", "COUNTA(Offset(M5,1,0,2,1))"),
        // Filled down.
        ("T7", "COUNTA(K$6:K7)"),
        ("T8", "COUNTA(K$6:K7)"),
        // A share of the total isn't a running count, and a total takes in new questions.
        ("U6", "N6/SUM(N$6:N$7)"),
        ("U7", "N7/SUM(N$6:N$7)"),
        ("U8", "SUM(N$6:N$7)"),
        ("V7", "SUM(O$6:O7)-SUM(O$6:O6)"),
    ];
    for (sheet, cell, formula) in same.chain(own.map(|(cell, text)| (1, cell.into(), text))) {
        let value = Cell {
            formula: Some(formula.into()),
            ..Cell::default()
        };
        model.sheets[sheet].set_cell(CellRef::parse_a1(&cell).unwrap(), value);
    }
    for name in ["Questions", "Z_1_.wvu.FilterData", "_xlnm.Print_Titles"] {
        model.defined_names.push(xlsx_model::DefinedName {
            name: name.into(),
            formula: "'Q&A'!$L$6:$L$7".into(),
            local_sheet: None,
            hidden: false,
        });
    }
    let first = model.sheets[0].name.clone();
    let sheets = catalog(&Workbook::open(&package(model)).unwrap()).unwrap();
    // Every cell is named, neighbours in a column together.
    let places = ["A9:A30", "A40"].map(|cells| format!("{first}!{cells}"));
    let reads = json!([
        ["E6", "K7", ["Q&A!T1"]],
        ["K6", "K7", places],
        ["L6", "L7", ["the name Questions"]],
        ["M6", "M7", ["Q&A!T2"]],
        ["N6", "N7", ["Q&A!U6:U7"]]
    ]);
    assert_eq!(sheets[1]["reads"], reads);
    assert_eq!(sheets[0]["reads"], json!([]));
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
    assert_eq!(marks(&log, 1), [json!([["N5", "O5"]]), json!([["E7"]])]);
    assert_eq!(marks(&source(), 0), [json!([]), json!([["B1"]])]);
    // An error isn't waiting for Excel to calculate it.
    let uncalculated =
        |book: &Workbook, sheet: usize| catalog(book).unwrap()[sheet]["uncalculated"].clone();
    assert_eq!(uncalculated(&log, 1), json!(["E7"]));
    assert_eq!(uncalculated(&source(), 0), json!([]));
    let mut model = source().model().clone();
    let failed = Cell {
        formula: Some("1/0".into()),
        value: CellValue::Error {
            value: ErrorValue::Div0,
        },
        ..Default::default()
    };
    model.sheets[0].set_cell(CellRef::parse_a1("C1").unwrap(), failed);
    let book = Workbook::open(&package(model)).unwrap();
    assert_eq!(cells(&book, 0)["C1"], Value::Null);
    assert_eq!(uncalculated(&book, 0), json!([]));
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
    // Without a value, only an area over several rows is listed.
    let mut model = log.model().clone();
    for (first, last) in [("Q6", "R6"), ("Q7", "R8")] {
        let [start, end] = [first, last].map(|a1| CellRef::parse_a1(a1).unwrap());
        model.sheets[1].merges.push(CellRange::new(start, end));
        for at in [start, end] {
            let style = model.sheets[1].effective_style(CellRef::parse_a1("F6").unwrap());
            model.sheets[1].set_cell(
                at,
                Cell {
                    style,
                    ..Default::default()
                },
            );
        }
    }
    let blank = cells(&Workbook::open(&package(model)).unwrap(), 1);
    let read = ["Q6", "R6", "Q7", "R8"].map(|a1| blank.get(a1));
    assert_eq!(read, [None, None, Some(&json!("")), Some(&Value::Null)]);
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
    // C3 is typed over and D3 is edited. C5 is a count and D5 a total.
    let mut model = source().model().clone();
    for (cell, formula) in [
        ("C2", "ROW()-ROW(C$1)"),
        ("C4", "ROW()-ROW(C$1)"),
        ("C5", "COUNTA(B2:B4)"),
        ("D2", "TODAY()-B2"),
        ("D3", "DATE(2026,12,20)-B3"),
        ("D4", "TODAY()-B4"),
        ("D5", "SUM(D2:D4)"),
        ("E2", "TODAY()-B2"),
    ] {
        let filled = Cell {
            formula: Some(formula.into()),
            ..Default::default()
        };
        model.sheets[0].set_cell(CellRef::parse_a1(cell).unwrap(), filled);
    }
    let same = json!([
        ["B1"],
        ["C5"],
        ["C2", "C4"],
        ["D3"],
        ["D5"],
        ["D2", "D4"],
        ["E2"]
    ]);
    assert_eq!(marks(&Workbook::open(&package(model)).unwrap(), 0)[1], same);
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
        batch.own = vec!["E5".into(), "F5".into(), "K5".into(), "P5".into()];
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
    // Refuse new headings even beside an existing filter or in the same batch as a question.
    for (filter, cell, append) in [
        ("E5:E7", "O5", 0),
        ("E5:E7", "P5", 1),
        ("E4:N7", "P5", 0),
        ("E5:R7", "Q5", 0),
        ("S5:T7", "P5", 0),
        ("E5:N7", "E5", 0),
        ("E5:N7", "P8", 1), // Mapped, but no actual heading.
        ("E5:N7", "M8", 1), // A heading exists, but is not mapped.
    ] {
        let error = write(filter, cell, append).unwrap_err();
        assert_eq!(
            error.to_string(),
            format!(
                "Refused: Q&A!{cell} is outside the log's existing columns or data rows. Check the columns in Project Settings"
            )
        );
    }
    assert_eq!(
        write("E5:E7", "E7", 0).unwrap_err().to_string(),
        "Refused: Q&A!E7 is a formula. Clear it in Excel if the app should fill in this cell"
    );
    // A new question may use columns beside the filter. Only a filter over the log takes it in.
    for (filter, after) in [("E5:E7", "E5:E8"), ("S5:T7", "S5:T7")] {
        let parts = unzip_parts(&write(filter, "F8", 1).unwrap()).unwrap();
        let after = format!("<autoFilter ref=\"{after}\"");
        assert!((parts.iter()).any(|(_, xml)| String::from_utf8_lossy(xml).contains(&after)));
    }
}

#[test]
fn writes_into_a_hidden_row_which_stays_hidden() {
    let mut model = source().model().clone();
    model.sheets[0].row_heights.insert(1, 0.0);
    model.sheets[0].set_calculated_value(CellRef::new(1, 0), literal(&json!(5)).unwrap());
    let mut batch = batch();
    (batch.changes[0].cell, batch.changes[0].before) = ("A2".into(), json!(5));
    let saved = Workbook::open(&edit(&package(model), &mut batch, false).unwrap()).unwrap();
    let log = &saved.model().sheets[0];
    assert!(log.row_hidden(1));
    let value = &log.cell(CellRef::new(1, 0)).unwrap().value;
    assert_eq!(*value, literal(&json!(2)).unwrap());
}

// Adds a question in each of the rows.
fn ask(
    file: &[u8],
    sheet: &str,
    header: u32,
    rows: std::ops::RangeInclusive<u32>,
) -> Result<Vec<u8>> {
    let columns = if header == 5 {
        ["E", "K", "I"]
    } else {
        ["A", "C", "E"]
    };
    let [number, question, status] = columns;
    let cells = |row| {
        [
            (format!("{number}{row}"), json!(row)),
            (format!("{question}{row}"), json!("New & open")),
            (format!("{status}{row}"), json!("Open")),
        ]
    };
    let mut batch = Batch {
        sheet: sheet.into(),
        header,
        append: rows.clone().count() as u32,
        own: columns.map(|col| format!("{col}{header}")).into(),
        asked: (header + 1..*rows.start()).collect(),
        changes: (rows.flat_map(cells))
            .map(|(cell, value)| Change {
                cell,
                before: json!(""),
                value,
            })
            .collect(),
    };
    edit(file, &mut batch, false)
}

#[test]
fn new_questions_extend_tables_and_filters() {
    let formulas = |file: &[u8]| package::take_out(file).unwrap().1;
    let part = |file: &[u8], name: &str| {
        let parts = unzip_parts(file).unwrap();
        let (_, xml) = parts.into_iter().find(|(part, _)| part == name).unwrap();
        String::from_utf8(xml).unwrap()
    };
    let add = |sheet, header, once, twice| {
        let file = ask(TABLES, sheet, header, once).unwrap();
        ask(&file, sheet, header, twice).unwrap()
    };
    // A sorted filter, above formulas with a result that are filled down, and a cell with only a space. Row 6 has no
    // question.
    let file = add("Sorted & filtered", 1, 5..=5, 7..=8);
    assert_eq!(formulas(&file), formulas(TABLES));
    let sheet = part(&file, "xl/worksheets/sheet2.xml");
    assert!(sheet.contains(r#"<autoFilter ref="A1:G8"><sortState ref="A1:G4">"#));
    // A custom view's own filter.
    assert!(sheet.contains(r#"<autoFilter ref="A1:G4"/>"#));
    let names = part(TABLES, "xl/workbook.xml").replace("$G$4", "$G$8");
    assert_eq!(part(&file, "xl/workbook.xml"), names);

    // Table formulas, including columns with a formula only in the table XML, stay as supplied.
    let file = add("Spare", 1, 5..=5, 8..=8);
    assert_eq!(formulas(&file), formulas(TABLES));
    let table = part(TABLES, "xl/tables/table2.xml").replace("H6", "H8");
    assert_eq!(part(&file, "xl/tables/table2.xml"), table);

    let file = add("Empty", 1, 2..=2, 3..=3);
    assert_eq!(formulas(&file), formulas(TABLES));
    let table = part(TABLES, "xl/tables/table3.xml").replace("I2", "I3");
    assert_eq!(
        part(&file, "xl/tables/table3.xml"),
        table.replace(" insertRow=\"1\"", "")
    );
    // Do not pull the sender's note at G4 into the table.
    let error = ask(TABLES, "Empty", 1, 3..=4).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("Empty!G4 has content below the table")
    );
    let file = ask(TABLES, "Empty", 1, 5..=5).unwrap();
    assert_eq!(
        part(&file, "xl/tables/table3.xml"),
        part(TABLES, "xl/tables/table3.xml")
    );

    // An empty log with formulas already in place.
    let mut sheet = Sheet::new("Log");
    for (col, name) in [(0, "Number"), (2, "Question"), (4, "Status")] {
        sheet.set_calculated_value(CellRef::new(0, col), literal(&json!(name)).unwrap());
    }
    for row in 1..=3 {
        let (formula, value) = (Some("1+1".into()), CellValue::Number { value: 2. });
        let cell = Cell {
            formula,
            value,
            style: None,
        };
        sheet.set_cell(CellRef::new(row, 6), cell);
    }
    let sheets = vec![sheet];
    let log = package(WorkbookModel {
        sheets,
        ..Default::default()
    });
    ask(&log, "Log", 1, 2..=2).unwrap();
}

#[test]
fn new_questions_get_the_dropdowns_and_colour_rules_of_the_ones_above() {
    // Colour rules, dropdowns, and the elements in which Excel keeps the newer kinds and small charts.
    let xml = |rules: &[&str], lists: &[&str], [rule, list, chart]: [&str; 3]| {
        let rule_xml = |cells: &&str| {
            format!(
                r#"<conditionalFormatting sqref="{cells}"><cfRule type="expression" priority="1"><formula>$E2="Open"</formula></cfRule></conditionalFormatting>"#
            )
        };
        let list_xml = |cells: &&str| {
            format!(
                r#"<dataValidation type="list" sqref="{cells}"><formula1>"Open,Closed"</formula1></dataValidation>"#
            )
        };
        let rules = rules.iter().map(rule_xml).collect::<String>();
        let lists = lists.iter().map(list_xml).collect::<String>();
        format!(
            r#"</sheetData>{rules}<dataValidations>{lists}</dataValidations><extLst><ext xmlns:x="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main" uri="test"><x:conditionalFormattings><x:conditionalFormatting><x:cfRule type="expression"><xm:f>$E2="Open"</xm:f></x:cfRule><xm:sqref>{rule}</xm:sqref></x:conditionalFormatting></x:conditionalFormattings><x:dataValidations><x:dataValidation type="list"><xm:sqref>{list}</xm:sqref></x:dataValidation></x:dataValidations><x:sparklineGroups><x:sparklineGroup><x:sparklines><x:sparkline><xm:sqref>{chart}</xm:sqref></x:sparkline></x:sparklines></x:sparklineGroup></x:sparklineGroups></ext></extLst>"#
        )
    };
    let sheet = |file: &[u8]| {
        let parts = unzip_parts(file).unwrap();
        let mut sheets = parts.into_iter();
        let (_, sheet) = sheets
            .find(|(part, _)| part.ends_with("sheet1.xml"))
            .unwrap();
        String::from_utf8(sheet).unwrap()
    };
    // Two new questions below these.
    let add = |questions: u32, rules: String| {
        let mut log = Sheet::new("Log");
        for at in (0..=questions).flat_map(|row| [0, 2, 4].map(|col| CellRef::new(row, col))) {
            log.set_calculated_value(at, literal(&json!("Text")).unwrap());
        }
        let sheets = vec![log];
        let mut parts = unzip_parts(&package(WorkbookModel {
            sheets,
            ..Default::default()
        }))
        .unwrap();
        let (_, xml) = (parts.iter_mut())
            .find(|(part, _)| part.ends_with("sheet1.xml"))
            .unwrap();
        *xml = String::from_utf8_lossy(xml)
            .replace("</sheetData>", &rules)
            .into_bytes();
        let rows = questions + 2..=questions + 3;
        sheet(&ask(&rezip_parts(&parts).unwrap(), "Log", 1, rows).unwrap())
    };
    // The third rule is only for the last question, and columns A and C have another dropdown below.
    let saved = add(
        3,
        xml(
            &["A2:E4", "C2:C3 C4", "A4:E4", "A1:E3", "A2:E99", "A2:E5"],
            &["E2:E4", "C2:C4", "C5:C9", "A2:A4", "A6"],
            ["B2:E4", "D2:D4", "F4"],
        ),
    );
    let expected = xml(
        &["A2:E6", "C2:C3 C4:C6", "A4:E4", "A1:E3", "A2:E99", "A2:E6"],
        &["E2:E6", "C2:C4", "C5:C9", "A2:A5", "A6"],
        ["B2:E6", "D2:D6", "F4"],
    );
    assert!(saved.contains(&expected), "{saved}");
    // A log with one question.
    let saved = add(1, xml(&["A2:E2"], &["E2"], ["B2:E2", "D2", "F2"]));
    let expected = xml(&["A2:E4"], &["E2:E4"], ["B2:E4", "D2:D4", "F2"]);
    assert!(saved.contains(&expected), "{saved}");
    // Questions in rows 3 and 5, with a blank row between them. A rule for the last one can start there, and E7 has
    // another dropdown.
    let [new, other] = ["A6:E8", "E7"].map(|area| CellRange::parse_a1(area).unwrap());
    for (areas, next) in [
        ("C3 C5", "C3 C5:C8"),
        ("C4:C5", "C4:C8"),
        ("C2 C5", "C2 C5"),
        ("C5", "C5"),
        ("C3:E5", "C3:E6 C7:D7 C8:E8"),
    ] {
        let saved = package::lengthen_areas(areas, (Some(2), 4), new, &[other]);
        assert_eq!(saved, next, "{areas}");
    }
}

#[test]
fn new_questions_inherit_date_formats_without_copying_formulas() {
    let part = |file: &[u8], name: &str| {
        let (_, xml) = (unzip_parts(file).unwrap().into_iter())
            .find(|(part, _)| part == name)
            .unwrap();
        String::from_utf8(xml).unwrap()
    };
    let add = |file: &[u8], append, cells: Vec<(String, Value)>| {
        let mut batch = Batch {
            sheet: "Requests".into(),
            header: 1,
            append,
            own: ["A1", "B1", "D1", "E1", "G1", "H1"]
                .map(String::from)
                .into(),
            asked: Vec::new(),
            changes: (cells.into_iter())
                .map(|(cell, value)| Change {
                    cell,
                    before: json!(""),
                    value,
                })
                .collect(),
        };
        edit(file, &mut batch, false).unwrap()
    };
    let row = |row| {
        [
            (format!("B{row}"), json!("New")),
            (format!("E{row}"), json!({"days":20809})),
        ]
    };
    let file = add(CONTINUED, 1, row(5).into());
    let file = add(&file, 4, [6, 7, 8, 9].map(row).concat());
    assert_eq!(
        package::take_out(&file).unwrap().1,
        package::take_out(CONTINUED).unwrap().1
    );

    let source = part(CONTINUED, "xl/worksheets/sheet1.xml");
    let empty = source.find("<row r=\"6\"").unwrap();
    let mut sheet = source[..empty].replace("A1:F7", "A1:F9");
    for (row, style) in [(5, 1), (6, 6), (7, 5), (8, 5), (9, 5)] {
        sheet += &format!(
            "<row r=\"{row}\">\
             <c r=\"B{row}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">New</t></is></c>\
             <c r=\"E{row}\" s=\"{style}\"><v>46378</v></c></row>"
        );
    }
    sheet += &source[source.find("</sheetData>").unwrap()..];
    assert_eq!(part(&file, "xl/worksheets/sheet1.xml"), sheet);
    let table = part(CONTINUED, "xl/tables/table1.xml").replace("A1:C4", "A1:C9");
    assert_eq!(part(&file, "xl/tables/table1.xml"), table);
    // Only the date format of the question above. E6 keeps its own look, E7 has its own date format, and the others use
    // a format that the file has.
    let own = "<xf fontId=\"0\" fillId=\"3\" borderId=\"0\" applyAlignment=\"1\" pivotButton=\"0\" \
        quotePrefix=\"0\" xfId=\"0\" numFmtId=\"14\" applyNumberFormat=\"1\"><alignment horizontal=\"left\"/></xf>";
    let styles = (part(CONTINUED, "xl/styles.xml"))
        .replace("<cellXfs count=\"6\">", "<cellXfs count=\"7\">")
        .replace("</cellXfs>", &(own.to_owned() + "</cellXfs>"));
    assert_eq!(part(&file, "xl/styles.xml"), styles);

    // A number that was asked for, an array formula that already covers the new row, and questions without a date.
    let mut parts = unzip_parts(CONTINUED).unwrap();
    let (_, xml) = parts
        .iter_mut()
        .find(|(part, _)| part == "xl/worksheets/sheet1.xml")
        .unwrap();
    *xml = source
        .replace("<f>IF(C4", "<f t=\"array\" ref=\"D4:D6\">IF(C4")
        .replace("<c r=\"E3\" s=\"1\" t=\"n\"><v>46370</v></c>", "")
        .replace(
            "<c r=\"E4\" s=\"3\" t=\"n\"><v>46371</v></c>",
            "<c r=\"E4\" s=\"2\"/>",
        )
        .replacen("</row>", r#"<c r="G1" s="1" t="inlineStr"><is><t>Sent</t></is></c><c r="H1" t="inlineStr"><is><t>Due</t></is></c></row>"#, 1)
        .replace(
            "</row><row r=\"6\">",
            "<c r=\"H4\" s=\"5\"/></row><row r=\"6\">",
        )
        .replace(
            "</row><row r=\"7\">",
            "<c r=\"H6\" s=\"1\"/></row><row r=\"7\">",
        )
        .into_bytes();
    let [question, date] = row(5);
    let days = date.1.clone();
    let cells = vec![("A5".into(), json!(9)), question, date];
    let file = add(&rezip_parts(&parts).unwrap(), 1, cells);
    let sheet = part(&file, "xl/worksheets/sheet1.xml");
    assert!(sheet.contains("<c r=\"A5\"><v>9</v></c>") && !sheet.contains("<c r=\"D5\""));
    assert!(sheet.contains("<c r=\"E5\" s=\"1\"><v>46378</v></c>"));

    // Later dates for older questions, one in a column where only the heading has a date format, and one above the
    // first question with a date format.
    let dates = ["E3", "E4", "G4", "H2"].map(|cell| (cell.into(), days.clone()));
    let file = add(&file, 0, dates.into());
    let sheet = part(&file, "xl/worksheets/sheet1.xml");
    assert!(sheet.contains("<c r=\"E3\" s=\"1\"><v>46378</v></c>"));
    assert!(sheet.contains("<c r=\"E4\" s=\"3\"><v>46378</v></c>"));
    assert!(sheet.contains("<c r=\"G4\" t=\"inlineStr\">"));
    assert!(sheet.contains("<c r=\"H2\" s=\"5\"><v>46378</v></c>"));
    let styles = part(CONTINUED, "xl/styles.xml");
    assert_eq!(part(&file, "xl/styles.xml"), styles);
}

// Other apps can put a prefix before every tag, leave out the addresses, and save blank cells with an empty text.
#[test]
fn saves_the_files_of_other_apps() {
    let with = |change: &dyn Fn(String) -> String| {
        let mut parts = unzip_parts(CONTINUED).unwrap();
        for (part, xml) in &mut parts {
            if part == "xl/worksheets/sheet1.xml" {
                // The place of a button has rows too.
                let button = "<controls><d:row xmlns:d=\"drawing\">4</d:row></controls><tableParts";
                let text = String::from_utf8(xml.clone()).unwrap();
                *xml = change(text.replace("<tableParts", button)).into_bytes();
            }
        }
        rezip_parts(&parts).unwrap()
    };
    let answer = |file: &[u8], cell: &str, before: &str, value: &str| {
        let mut batch = batch();
        batch.sheet = "Requests".into();
        batch.changes = vec![Change {
            cell: cell.into(),
            before: json!(before),
            value: json!(value),
        }];
        edit(file, &mut batch, !before.is_empty()).unwrap()
    };
    let expected = unzip_parts(&answer(&with(&|xml| xml), "C2", "", "VDR 1")).unwrap();

    let empty = "<c r=\"C2\" t=\"inlineStr\"><is><t/></is></c><c r=\"D2\"";
    let file = with(&|xml| xml.replace("<c r=\"D2\"", empty));
    assert_eq!(
        unzip_parts(&answer(&file, "C2", "", "VDR 1")).unwrap(),
        expected
    );

    for mark in ["", "\u{feff}"] {
        let file = with(&|mut xml| {
            for row in ["1", "4"] {
                for col in ["A", "B", "C", "D", "E", "F"] {
                    xml = xml.replace(&format!(" r=\"{col}{row}\""), "");
                }
            }
            ["1", "2", "3", "4"]
                .iter()
                .fold(mark.to_owned() + &xml, |xml, row| {
                    xml.replace(&format!("<row r=\"{row}\""), "<row")
                })
        });
        let file = crate::addresses::add(&file).unwrap();
        assert_eq!(
            unzip_parts(&answer(&file, "C2", "", "VDR 1")).unwrap(),
            expected
        );
    }

    let mut file = with(&|xml| {
        (xml.replace("</", "\n")
            .replace('<', "<x:")
            .replace('\n', "</x:"))
        .replacen("xmlns=", "xmlns:x=", 1)
    });
    for (cell, before, value) in [
        ("C4", "VDR 2.1", "VDR 3"),
        ("C2", "", "VDR 0"),
        ("C3", "", "VDR 2"),
        ("C2", "VDR 0", "VDR 1"),
    ] {
        file = answer(&file, cell, before, value);
    }
    let cells = &catalog(&Workbook::open(&file).unwrap()).unwrap()[0]["cells"];
    assert_eq!(
        [&cells["C2"], &cells["C3"], &cells["C4"]],
        ["VDR 1", "VDR 2", "VDR 3"]
    );
}

#[test]
fn leaves_a_separate_table_between_questions_alone() {
    let mut parts = unzip_parts(TABLES).unwrap();
    let (_, xml) = parts
        .iter_mut()
        .find(|(name, _)| name == "xl/worksheets/sheet1.xml")
        .unwrap();
    // Questions in rows 2 and 8, with an independent table and its totals in rows 3–7.
    *xml = String::from_utf8_lossy(xml)
        .replace(r#"<row r="1"><c r="A1" t="inlineStr"><is><t>Project Alder</t></is></c></row>"#,
            r#"<row r="1"><c r="A1" t="inlineStr"><is><t>Number</t></is></c><c r="C1" t="inlineStr"><is><t>Question</t></is></c><c r="E1" t="inlineStr"><is><t>Status</t></is></c></row><row r="2"><c r="A2"><v>1</v></c><c r="C2" t="inlineStr"><is><t>First</t></is></c></row>"#)
        .replace("</sheetData>", r#"<row r="8"><c r="A8"><v>2</v></c><c r="C8" t="inlineStr"><is><t>Second</t></is></c></row></sheetData>"#)
        .into_bytes();
    let source = rezip_parts(&parts).unwrap();
    let saved = ask(&source, "Q&A", 1, 9..=9).unwrap();
    assert_eq!(
        package::take_out(&source).unwrap().1,
        package::take_out(&saved).unwrap().1
    );
    let sheet = &catalog(&Workbook::open(&saved).unwrap()).unwrap()[0];
    assert_eq!(sheet["cells"]["C9"], "New & open");
    assert_eq!(sheet["tables"][0]["rows"], json!([3, 7]));
}

#[test]
fn rejects_growth_through_totals_but_uses_blank_rows_above_them() {
    for (file, header, total, range) in [(TABLES, 3, 7, "A3:J7"), (PAIR, 1, 4, "A1:C4")] {
        for rows in [total..=total, total + 1..=total + 2] {
            let error = ask(file, "Q&A", header, rows).unwrap_err();
            assert_eq!(
                error.to_string(),
                format!(
                    "Refused: Q&A!{range} has a totals row at row {total}. Insert blank rows above it in Excel"
                )
            );
        }
    }

    // A sender leaves one prepared row with formulas above the totals.
    let mut parts = unzip_parts(TABLES).unwrap();
    let (_, xml) = parts
        .iter_mut()
        .find(|(name, _)| name == "xl/worksheets/sheet1.xml")
        .unwrap();
    let mut sheet = String::from_utf8(xml.clone()).unwrap();
    let from = sheet.find("<c r=\"A6\"").unwrap();
    let to = sheet.find("<c r=\"F6\"").unwrap();
    sheet.replace_range(from..to, "");
    *xml = sheet.into_bytes();
    let source = rezip_parts(&parts).unwrap();
    assert!(ask(&source, "Q&A", 3, 6..=7).is_err());
    let saved = ask(&source, "Q&A", 3, 6..=6).unwrap();
    assert_eq!(
        package::take_out(&source).unwrap().1,
        package::take_out(&saved).unwrap().1
    );
    let files = [source, saved].map(|file| BTreeMap::from_iter(unzip_parts(&file).unwrap()));
    for name in [
        "xl/tables/table1.xml",
        "xl/workbook.xml",
        "xl/calcChain.xml",
    ] {
        assert_eq!(files[0].get(name), files[1].get(name));
    }
    let rows = files.map(|parts| {
        let sheet = std::str::from_utf8(&parts["xl/worksheets/sheet1.xml"]).unwrap();
        sheet[sheet.find("<row r=\"7\"").unwrap()..].to_string()
    });
    assert_eq!(rows[0], rows[1]);
}

#[test]
fn refuses_to_extend_a_table_through_merges_or_links() {
    for (metadata, address) in [
        (
            r#"<mergeCells count="1"><mergeCell ref="D7:E7"/></mergeCells>"#,
            "D7:E7",
        ),
        (
            r#"<hyperlinks><hyperlink ref="D7" location="A1"/></hyperlinks>"#,
            "D7",
        ),
    ] {
        let mut parts = unzip_parts(TABLES).unwrap();
        let (_, xml) = parts
            .iter_mut()
            .find(|(name, _)| name == "xl/worksheets/sheet3.xml")
            .unwrap();
        *xml = String::from_utf8_lossy(xml)
            .replace("</sheetData>", &format!("</sheetData>{metadata}"))
            .into_bytes();
        let error = ask(&rezip_parts(&parts).unwrap(), "Spare", 1, 7..=7).unwrap_err();
        assert_eq!(
            error.to_string(),
            format!(
                "Refused: Spare!{address} contains a merge, link or table. Make room above it in Excel"
            )
        );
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
        own: ["E5", "F5", "G5", "K5", "L5"].map(String::from).into(),
        asked: Vec::new(),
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
        // Also in a hidden row, which the chat can show.
        let mut model = book.model().clone();
        model.sheets[1].row_heights.insert(7, 0.0);
        let sheets = catalog(&Workbook::open(&package(model)).unwrap()).unwrap();
        assert_eq!(sheets[1]["hidden"]["F8"], json!({"days":20808}));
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
        json!([{"name":"Q&A","visibility":"visible","editable":true,"internal":false,"tables":[],"merged":[],"formulas":[],"uncalculated":[],"reads":[],"hidden":{},"hiddenRows":[],"hiddenColumns":[["P","XFD"]],"cells":{
            "E3":"Project []","E5":"Number","F5":"Date of Question","G5":"Asking Party / Firm",
            "H5":"Category","I5":"Status","J5":"Priority","K5":"Question / Request",
            "L5":"Response Date","M5":"Answer","N5":"VDR Reference Folder / referenced file"
        }}])
    );
    let mut first = Batch {
        sheet: "Q&A".into(),
        header: 5,
        append: 1,
        own: ["E5", "F5", "G5", "K5", "L5"].map(String::from).into(),
        asked: Vec::new(),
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
    sheet.set_calculated_value(CellRef::new(0, 0), literal(&json!("Number")).unwrap());
    for row in 1..=2000 {
        sheet.set_calculated_value(CellRef::new(row, 1), literal(&json!("Question")).unwrap());
    }
    let log = package(WorkbookModel {
        sheets: vec![sheet],
        ..Default::default()
    });
    let number = |rows: Vec<u32>| {
        let mut batch = batch();
        batch.own = vec!["A1".into()];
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
    // Separate cells.
    number((1..=1000).map(|i| i * 2).collect()).unwrap();
}

#[test]
fn a_save_with_broken_xml_fails() {
    let change = |source: &[u8], part: &str, from: &str, to: &str| {
        let mut parts = unzip_parts(source).unwrap();
        let (_, xml) = parts.iter_mut().find(|(name, _)| name == part).unwrap();
        let text = String::from_utf8(xml.clone()).unwrap();
        assert!(text.contains(from), "{from}");
        *xml = text.replacen(from, to, 1).into_bytes();
        rezip_parts(&parts).unwrap()
    };
    let book = "xl/workbook.xml";
    for (from, to) in [
        ("</sheets>", "</sheet>"),
        ("</sheets>", ""),
        ("</workbook>", ""),
        ("</workbook>", "</workbook"),
        ("</workbook>", "</workbook>k>"),
        ("</workbook>", "</workbook><workbook/>"),
        ("<calcPr ", "<definedName<calcPr "),
        ("<sheet ", "<sheet name=\"x\" "),
        ("</sheets>", "a & b</sheets>"),
        ("</sheets>", "\u{b}</sheets>"),
        ("</sheets>", "\u{fffe}</sheets>"),
    ] {
        let broken = change(LOG, book, from, to);
        assert!(package::check_xml(LOG, &broken).is_err(), "{to}");
        // The app didn't write this part.
        let saved = change(&broken, "xl/styles.xml", "<fonts ", "<fonts  ");
        package::check_xml(&broken, &saved).unwrap();
    }
    package::check_xml(LOG, &change(LOG, book, "<sheets>", "<sheets >")).unwrap();
}

// Some apps start each XML file with a byte order mark.
#[test]
fn saves_a_log_with_byte_order_marks() {
    let mut parts = unzip_parts(LOG).unwrap();
    for (_, xml) in parts.iter_mut().filter(|(part, _)| part.ends_with(".xml")) {
        xml.splice(..0, "\u{feff}".bytes());
    }
    let marked = ask(&rezip_parts(&parts).unwrap(), "Q&A", 5, 8..=9).unwrap();
    let plain = ask(LOG, "Q&A", 5, 8..=9).unwrap();
    assert_eq!(unzip_parts(&marked).unwrap(), unzip_parts(&plain).unwrap());
}

// The app names a real date by its text.
#[test]
fn corrects_a_cell_with_a_real_date() {
    let fix = |file: &[u8], cell: &str, before: Value, value: Value| {
        let mut fixed = batch();
        fixed.sheet = "Q&A".into();
        fixed.header = 5;
        let text_only = before.is_string() && value.is_string();
        fixed.changes = vec![Change {
            cell: cell.into(),
            before,
            value,
        }];
        edit(file, &mut fixed, text_only)
    };
    let shown = |file: &[u8], cell: &str| {
        catalog(&Workbook::open(file).unwrap()).unwrap()[1]["cells"][cell].clone()
    };
    let mut from_1904 = Workbook::open(LOG).unwrap().model().clone();
    from_1904.date_system = DateSystem::V1904;
    for source in [LOG, &package(from_1904)] {
        let dated = fix(source, "L8", json!(""), json!({"days":20808})).unwrap();
        assert_eq!(shown(&dated, "L8"), json!({"days":20808}));
        let moved = fix(&dated, "L8", json!("2026-12-21"), json!({"days":20809})).unwrap();
        assert_eq!(shown(&moved, "L8"), json!({"days":20809}));
        let text = fix(&dated, "L8", json!("2026-12-21"), json!("To follow")).unwrap();
        assert_eq!(shown(&text, "L8"), "To follow");
        let cleared = fix(&dated, "L8", json!("2026-12-21"), json!("")).unwrap();
        assert_eq!(shown(&cleared, "L8"), Value::Null);
        // Someone changed it since.
        let error = fix(&moved, "L8", json!("2026-12-21"), json!({"days":20810})).unwrap_err();
        assert_eq!(error.to_string(), "Changed target");
    }
}
