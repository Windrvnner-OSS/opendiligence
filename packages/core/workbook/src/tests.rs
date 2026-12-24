use super::*;
use betteroffice_xlsx::{Cell, CellRange};
use ooxml_opc::{rezip_parts, unzip_parts};
use quick_xml::{NsReader, events::Event, name::ResolveResult};
use std::collections::{BTreeMap, BTreeSet};
use xlsx_model::{Color, Fill, HAlign, VAlign};

const LOG: &[u8] = include_bytes!("fixtures/log.xlsx");
const TABLES: &[u8] = include_bytes!("fixtures/tables.xlsx");
const BELOW: &[u8] = include_bytes!("fixtures/below.xlsx");
const CONTINUED: &[u8] = include_bytes!("../../test/diligence/continued.xlsx");
const TEMPLATE: &[u8] = include_bytes!("../../src/diligence/qa/template.xlsx");

fn batch() -> Batch {
    Batch {
        sheet: "Log".into(),
        header: 1,
        append: 0,
        insert: None,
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
            let bound = matches!(space, ResolveResult::Bound(_)) || name.ends_with(".vml");
            assert!(bound, "{name}: {node:?}");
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
            if link
                .get("TargetMode")
                .is_some_and(|mode| mode == "External")
            {
                continue;
            }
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
            json!({"name":name,"visibility":visibility,"editable":false,"internal":true,"tables":[],"merged":[],"formulas":[],"totals":[],"hidden":{},"hiddenRows":[],"hiddenColumns":[],"cells":{}})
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
    let table = json!({"columns": ["E", "E"], "rows": [5, 7], "totals": true});
    let shown = json!([{}, [], [table], [], [], [true, false, true, true, true]]);
    assert_eq!(read(&rezip_parts(&parts).unwrap()), shown);
}

#[test]
fn reads_formula_values_and_merged_headings() {
    let cells = |book: &Workbook, sheet: usize| catalog(book).unwrap()[sheet]["cells"].clone();
    let marks = |book: &Workbook, sheet: usize| {
        let sheets = catalog(book).unwrap();
        ["merged", "formulas"].map(|key| sheets[sheet][key].clone())
    };
    // What counts the questions, also with a range of one row, beside the last question, in another sheet or in a name. A
    // running count, a name without a fixed range and a range that isn't written out don't.
    let mut below = Workbook::open(BELOW).unwrap().model().clone();
    for (cell, formula) in [
        ("F6", "OFFSET(B5,0,0,4)"),
        ("F7", "COUNTA(B$5:B7)"),
        ("D8", "COUNTA(B5:B8)"),
        ("F8", "RANK(E8,E$5:E$8)"),
        ("C9", "ROWS(5:8)"),
        ("D9", "COUNTA('q&a LOG'!D5:D5,[1]Log!A1:A9,Summary!A1:A2)"),
    ] {
        let at = CellRef::parse_a1(cell).unwrap();
        let total = Cell {
            value: CellValue::Empty,
            formula: Some(formula.to_owned()),
            style: None,
        };
        below.sheets[0].set_cell(at, total);
    }
    below.sheets[0].charts.clear();
    let mut loose = below.defined_names[0].clone();
    (loose.name, loose.formula) = ("Loose".into(), "'Q&A log'!B5:B8".into());
    loose.hidden = false;
    let mut whole = loose.clone();
    (whole.name, whole.formula) = ("Whole".into(), "'Q&A log'!$5:$8".into());
    below.defined_names.extend([loose, whole]);
    let below = catalog(&Workbook::open(&package(below)).unwrap()).unwrap();
    let log = json!([
        ["D8", 8, ["B", "B"]],
        ["F8", 8, ["E", "E"]],
        ["B9", 8, ["B", "B"]],
        ["C9", 8, ["A", "XFD"]],
        ["D9", 5, ["D", "D"]],
        ["Summary!A2", 8, ["B", "B"]],
        ["Print_Area", 12, ["A", "F"]],
        ["Whole", 8, ["A", "XFD"]]
    ]);
    let other = json!([["Q&A log!D9", 2, ["A", "A"]]]);
    assert_eq!([&below[0]["totals"], &below[1]["totals"]], [&log, &other]);
    // The totals row of a table takes care of itself.
    let mut parts = unzip_parts(TABLES).unwrap();
    for (_, xml) in parts
        .iter_mut()
        .filter(|(key, _)| key.ends_with("sheet1.xml"))
    {
        let text = String::from_utf8_lossy(xml).replace("Requests[Question]", "C4:C6");
        *xml = text.into_bytes();
    }
    let tables = catalog(&Workbook::open(&rezip_parts(&parts).unwrap()).unwrap()).unwrap();
    let others = json!([["Cover!A3", 200, ["E", "E"]], ["Print_Area", 7, ["A", "J"]]]);
    assert_eq!(tables[0]["totals"], others);
    // The formula in E7 has no value.
    let log = Workbook::open(LOG).unwrap();
    assert_eq!(marks(&log, 1), [json!([["N5", "O5"]]), json!([["E7"]])]);
    assert_eq!(marks(&source(), 0), [json!([]), json!([["B1"]])]);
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
    // O5 is merged into N5 and has no entry in the file.
    for (filter, cell, append, reason) in [
        ("E5:E7", "O5", 0, "O5 is hidden, merged or linked"),
        (
            "E5:E7",
            "E7",
            0,
            "E7 is a formula. Clear it in Excel if the app should fill in this cell",
        ),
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
    // A new question may use columns beside the filter. Only a filter over the log takes it in.
    for (filter, after) in [("E5:E7", "E5:E8"), ("S5:T7", "S5:T7")] {
        let parts = unzip_parts(&write(filter, "F8", 1).unwrap()).unwrap();
        let after = format!("<autoFilter ref=\"{after}\"");
        assert!((parts.iter()).any(|(_, xml)| String::from_utf8_lossy(xml).contains(&after)));
    }
    // This filter is beside the log.
    write("S5:T7", "P5", 0).unwrap();
}

// Adds a question in each of the rows.
fn ask(
    file: &[u8],
    sheet: &str,
    header: u32,
    rows: std::ops::RangeInclusive<u32>,
) -> Result<Vec<u8>> {
    ask_above(file, sheet, header, rows, None)
}

// The content from this row on moves down.
fn ask_above(
    file: &[u8],
    sheet: &str,
    header: u32,
    rows: std::ops::RangeInclusive<u32>,
    row: Option<u32>,
) -> Result<Vec<u8>> {
    let cells = |row| {
        [
            (format!("A{row}"), json!(row)),
            (format!("C{row}"), json!("New & open")),
            (format!("E{row}"), json!("Open")),
        ]
    };
    let mut batch = Batch {
        sheet: sheet.into(),
        header,
        append: rows.clone().count() as u32,
        insert: row.map(|row| insert::Insert {
            row,
            count: rows.clone().count() as u32,
            columns: ("A".into(), "XFD".into()),
        }),
        own: Vec::new(),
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
    let total = |file: &[u8], rows, row| ask_above(file, "Q&A", 3, rows, Some(row)).unwrap();
    // The formula of the last question in a new row. Excel works out the result.
    let fill = |cells: &mut BTreeMap<String, String>, from: &str, row: &str| {
        let cell = &cells[from];
        let cell = cell[..cell.find("<v>").unwrap()].replace(" t=\"str\"", "") + "</c>";
        cells.insert(from[..1].to_owned() + row, cell.replace(&from[1..], row));
    };

    // A table with formula columns and a totals row.
    let file = total(&total(TABLES, 7..=7, 7), 8..=9, 8);
    let mut expected = formulas(TABLES);
    let cells = expected.get_mut("xl/worksheets/sheet1.xml").unwrap();
    for col in ["C", "G", "J"] {
        let total = cells.remove(&format!("{col}7")).unwrap();
        let moved = total.replace(&format!("\"{col}7\""), &format!("\"{col}10\""));
        cells.insert(format!("{col}10"), moved);
    }
    // The app gives the new rows a formula that is filled down beside the table.
    let beside = cells.remove("K7").unwrap();
    cells.insert("K10".into(), beside.replace("K7", "K10"));
    // I6 is empty.
    for from in ["G6", "H6", "I5", "J6"] {
        for row in ["7", "8", "9"] {
            fill(cells, from, row);
        }
    }
    let count = (expected.get_mut("xl/worksheets/sheet4.xml").unwrap())
        .get_mut("A3")
        .unwrap();
    *count = count.replace("E4:E200", "E4:E203");
    assert_eq!(formulas(&file), expected);
    let sheet = part(&file, "xl/worksheets/sheet1.xml");
    assert!(
        sheet.contains("<row r=\"7\"><c ")
            && sheet.contains("<row r=\"10\" ht=\"30\" customHeight=\"1\"><c ")
    );
    let names = part(TABLES, "xl/workbook.xml").replace("$J$7", "$J$10");
    assert_eq!(part(&file, "xl/workbook.xml"), names);
    // A print area that ends elsewhere stays as it is.
    let mut parts = unzip_parts(TABLES).unwrap();
    let (_, xml) = (parts.iter_mut())
        .find(|(part, _)| part == "xl/workbook.xml")
        .unwrap();
    let names = String::from_utf8_lossy(xml).replace("$J$7", "$J$60");
    *xml = names.clone().into_bytes();
    let longer = total(&rezip_parts(&parts).unwrap(), 7..=7, 7);
    assert_eq!(
        part(&longer, "xl/workbook.xml"),
        names.replace("$J$60", "$J$61")
    );
    let table = part(&file, "xl/tables/table1.xml");
    assert_eq!(
        table.replace("J10", "J7").replace("J9", "J6"),
        part(TABLES, "xl/tables/table1.xml")
    );
    let book = Workbook::open(&file).unwrap();
    let cell = |a1| book.model().sheets[0].cell(CellRef::parse_a1(a1).unwrap());
    let total = cell("A10").unwrap();
    assert_eq!(total.value, literal(&json!("Total")).unwrap());
    // The new questions look like the others, not like totals.
    assert_ne!(cell("A9").unwrap().style, total.style);
    assert_eq!(cell("F7").unwrap().style, cell("F6").unwrap().style);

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

    // A table with two rows to spare, and an empty row below with a note beside it. Excel fills only column G by itself.
    let file = add("Spare", 1, 5..=5, 8..=8);
    let mut expected = formulas(TABLES);
    fill(
        expected.get_mut("xl/worksheets/sheet3.xml").unwrap(),
        "G6",
        "8",
    );
    assert_eq!(formulas(&file), expected);
    let table = part(TABLES, "xl/tables/table2.xml").replace("H6", "H8");
    assert_eq!(part(&file, "xl/tables/table2.xml"), table);

    // An emptied table with one prepared formula, one that only the table has, and one for the wrong row.
    let file = add("Empty", 1, 2..=2, 3..=4);
    let mut expected = formulas(TABLES);
    let cells = expected.get_mut("xl/worksheets/sheet5.xml").unwrap();
    // G4 has a text.
    fill(cells, "G2", "3");
    for row in 2..=4 {
        let formula = "Empty[[#This Row],[Status]]&amp;\" / \"&amp;Empty[[#This Row],[Answer]]";
        cells.insert(
            format!("H{row}"),
            format!("<c r=\"H{row}\"><f>{formula}</f></c>"),
        );
    }
    assert_eq!(formulas(&file), expected);
    let table = part(TABLES, "xl/tables/table3.xml").replace("I2", "I4");
    assert_eq!(
        part(&file, "xl/tables/table3.xml"),
        table.replace(" insertRow=\"1\"", "")
    );
    // It stays as it is if the text in G4 is between, or if the log's headings are below it.
    let table = part(TABLES, "xl/tables/table3.xml");
    for (header, row) in [(1, 5), (3, 4)] {
        let file = ask(TABLES, "Empty", header, row..=row).unwrap();
        assert_eq!(part(&file, "xl/tables/table3.xml"), table);
    }

    // An empty log with formulas already in place.
    let mut sheet = Sheet::new("Log");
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

// The numbers are a table's formula column. Status and the dates are beside the table and formatted cell by cell.
#[test]
fn new_questions_continue_the_formulas_and_date_formats_of_the_last_one() {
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
            insert: None,
            own: Vec::new(),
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
    let row = |row, last| {
        [
            (format!("A{row}"), json!({"formulaRow":last})),
            (format!("B{row}"), json!("New")),
            (format!("D{row}"), json!({"formulaRow":last})),
            (format!("E{row}"), json!({"days":20809})),
        ]
    };
    let file = add(CONTINUED, 1, row(5, 4).into());
    let file = add(&file, 4, [6, 7, 8, 9].map(|new| row(new, 5)).concat());

    let source = part(CONTINUED, "xl/worksheets/sheet1.xml");
    let empty = source.find("<row r=\"6\"").unwrap();
    let mut sheet = source[..empty].replace("A1:F7", "A1:F9");
    for (row, style) in [(5, 1), (6, 6), (7, 5), (8, 5), (9, 5)] {
        sheet += &format!(
            "<row r=\"{row}\"><c r=\"A{row}\"><f>ROW()-ROW(Log[[#Headers],[Number]])</f></c>\
             <c r=\"B{row}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">New</t></is></c>\
             <c r=\"D{row}\"><f>IF(C{row}=\"\",\"Open\",\"Closed\")</f></c>\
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
        .replacen("</row>", "<c r=\"G1\" s=\"1\"/></row>", 1)
        .replace(
            "</row><row r=\"6\">",
            "<c r=\"H4\" s=\"5\"/></row><row r=\"6\">",
        )
        .replace(
            "</row><row r=\"7\">",
            "<c r=\"H6\" s=\"1\"/></row><row r=\"7\">",
        )
        .into_bytes();
    let [_, question, status, date] = row(5, 4);
    let days = date.1.clone();
    let cells = vec![("A5".into(), json!(9)), question, status, date];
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

// Everything else in the file stays exactly as it is.
#[test]
fn rows_below_the_questions_move_down_as_in_excel() {
    let rows = insert::Insert {
        row: 9,
        count: 2,
        columns: ("A".into(), "F".into()),
    };
    let book = Workbook::open(BELOW).unwrap();
    let file = insert::insert(BELOW, &book, "Q&A log", 4, &rows).unwrap().0;
    opens_in_excel(&file);
    let new = [9, 10].map(|row| {
        let cells = [("A", 2), ("B", 2), ("C", 2), ("D", 2), ("E", 3), ("F", 2)];
        let cells = cells.map(|(col, style)| format!("<c r=\"{col}{row}\" s=\"{style}\"/>"));
        format!("<row r=\"{row}\">{}</row>", cells.concat())
    });
    let new = new.concat() + "<row r=\"11\"";
    let mut expected = unzip_parts(BELOW).unwrap();
    for (part, changes) in [
        (
            "worksheets/sheet1",
            vec![
                ("ref=\"A1:F12\"", "ref=\"A1:F14\""),
                // Each row has its own formula.
                ("<f t=\"shared\" ref=\"F5:F8\" si=\"0\">", "<f>"),
                (
                    "r=\"F6\" s=\"2\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"F6\" s=\"2\"><f>TODAY()-E6</f>",
                ),
                (
                    "r=\"F7\" s=\"2\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"F7\" s=\"2\"><f>TODAY()-E7</f>",
                ),
                (
                    "r=\"F8\" s=\"2\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"F8\" s=\"2\"><f>TODAY()-E8</f>",
                ),
                ("<row r=\"12\"", "<row r=\"14\""),
                ("<c r=\"A12\"", "<c r=\"A14\""),
                ("<c r=\"B12\"", "<c r=\"B14\""),
                ("<c r=\"C12\"", "<c r=\"C14\""),
                ("<c r=\"E12\"><f>B9*2", "<c r=\"E14\"><f>B11*2"),
                ("<row r=\"11\"", "<row r=\"13\""),
                ("<c r=\"A11\"", "<c r=\"A13\""),
                ("<c r=\"B11\"", "<c r=\"B13\""),
                ("<c r=\"C11\"", "<c r=\"C13\""),
                ("<c r=\"D11\"", "<c r=\"D13\""),
                ("<c r=\"A9\"", "<c r=\"A11\""),
                // The new questions count too.
                (
                    "<c r=\"B9\" s=\"4\"><f>COUNTA(B5:B8)",
                    "<c r=\"B11\" s=\"4\"><f>COUNTA(B5:B10)",
                ),
                (
                    "<c r=\"D9\" s=\"4\"><f>COUNTIF(D5:D8,",
                    "<c r=\"D11\" s=\"4\"><f>COUNTIF(D5:D10,",
                ),
                ("<mergeCell ref=\"A11:D11\"", "<mergeCell ref=\"A13:D13\""),
                // Colour rules, a data bar and dropdowns.
                ("sqref=\"A9:D9\"", "sqref=\"A11:D11\""),
                ("sqref=\"D5:D8\"", "sqref=\"D5:D10\""),
                ("<formula>$B$9&gt;3", "<formula>$B$11&gt;3"),
                ("sqref=\"F5:F9\"", "sqref=\"F5:F11\""),
                ("<xm:sqref>F5:F9", "<xm:sqref>F5:F11"),
                ("sqref=\"B12\"", "sqref=\"B14\""),
                ("<formula1>$A$11:$A$12", "<formula1>$A$13:$A$14"),
                ("<hyperlink ref=\"B12\"", "<hyperlink ref=\"B14\""),
                (
                    "<hyperlink ref=\"C12\" location=\"'Q&amp;A log'!A9\"",
                    "<hyperlink ref=\"C14\" location=\"&apos;Q&amp;A log&apos;!A11\"",
                ),
                ("<brk id=\"10\"", "<brk id=\"12\""),
                // The new rows look like the last question.
                ("<row r=\"9\"", new.as_str()),
            ],
        ),
        (
            "worksheets/sheet2",
            vec![
                ("<f>'Q&amp;A log'!B9<", "<f>'Q&amp;A log'!B11<"),
                ("!B5:B8)", "!B5:B10)"),
                ("<f t=\"shared\" ref=\"A5:A12\" si=\"0\">", "<f>"),
                (
                    "r=\"A6\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"A6\"><f>'Q&amp;A log'!A6&amp;\" \"&amp;A2</f>",
                ),
                (
                    "r=\"A7\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"A7\"><f>'Q&amp;A log'!A7&amp;\" \"&amp;A3</f>",
                ),
                (
                    "r=\"A8\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"A8\"><f>'Q&amp;A log'!A8&amp;\" \"&amp;A4</f>",
                ),
                (
                    "r=\"A9\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"A9\"><f>'Q&amp;A log'!A11&amp;\" \"&amp;A5</f>",
                ),
                (
                    "r=\"A10\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"A10\"><f>'Q&amp;A log'!A12&amp;\" \"&amp;A6</f>",
                ),
                (
                    "r=\"A11\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"A11\"><f>'Q&amp;A log'!A13&amp;\" \"&amp;A7</f>",
                ),
                (
                    "r=\"A12\"><f t=\"shared\" si=\"0\"/>",
                    "r=\"A12\"><f>'Q&amp;A log'!A14&amp;\" \"&amp;A8</f>",
                ),
            ],
        ),
        ("workbook", vec![("$F$12", "$F$14"), ("$B$9", "$B$11")]),
        (
            "comments1",
            vec![
                ("ref=\"A11\"", "ref=\"A13\""),
                ("ref=\"B9\"", "ref=\"B11\""),
            ],
        ),
        (
            "threadedComments/threadedComment1",
            vec![("ref=\"A11\"", "ref=\"A13\"")],
        ),
        (
            "drawings/vmlDrawing1",
            vec![
                (
                    "<x:Anchor>1, 15, 9, 10, 3, 15, 11, 11<",
                    "<x:Anchor>1, 15, 11, 10, 3, 15, 13, 11<",
                ),
                ("<x:Row>10<", "<x:Row>12<"),
                (
                    "<x:Anchor>2, 15, 7, 10, 4, 15, 10, 7<",
                    "<x:Anchor>2, 15, 9, 10, 4, 15, 12, 7<",
                ),
                ("<x:Row>8<", "<x:Row>10<"),
            ],
        ),
        (
            "drawings/drawing1",
            vec![
                ("<xdr:row>21<", "<xdr:row>23<"),
                ("<xdr:row>12<", "<xdr:row>14<"),
                ("<xdr:row>9<", "<xdr:row>11<"),
            ],
        ),
        ("charts/chart1", vec![("$B$9:$D$9", "$B$11:$D$11")]),
    ] {
        let (_, xml) = (expected.iter_mut())
            .find(|(key, _)| key.rsplit_once('.').unwrap().0 == format!("xl/{part}"))
            .unwrap();
        let mut text = String::from_utf8(xml.clone()).unwrap();
        for (from, to) in changes {
            assert!(text.contains(from), "{part} {from}");
            text = text.replace(from, to);
        }
        *xml = text.into_bytes();
    }
    for ((part, after), (_, expected)) in unzip_parts(&file).unwrap().iter().zip(&expected) {
        let [after, expected] = [after, expected].map(|xml| String::from_utf8_lossy(xml));
        assert_eq!(after, expected, "{part}");
    }
    ask_above(BELOW, "Q&A log", 4, 9..=10, Some(9)).unwrap();

    // Some apps start each part with a mark.
    let mut marked = unzip_parts(BELOW).unwrap();
    for (_, xml) in marked.iter_mut().filter(|(key, _)| !key.ends_with(".png")) {
        xml.splice(..0, "\u{feff}".bytes());
    }
    let marked = rezip_parts(&marked).unwrap();
    let book = Workbook::open(&marked).unwrap();
    let marked = insert::insert(&marked, &book, "Q&A log", 4, &rows)
        .unwrap()
        .0;
    assert_eq!(unzip_parts(&marked).unwrap(), unzip_parts(&file).unwrap());
}

// The parts of a file with two new rows above row 9, after a change to the file. New text can go before an old one.
fn insert_after(changes: &[(&str, &str, &str)]) -> Result<impl Fn(&str) -> String + use<>> {
    let mut parts = unzip_parts(BELOW).unwrap();
    for (part, from, to) in changes {
        let name = format!("xl/{part}");
        if !parts.iter().any(|(key, _)| *key == name) {
            parts.push((name.clone(), Vec::new()));
        }
        let (_, xml) = parts.iter_mut().find(|(key, _)| *key == name).unwrap();
        let text = std::str::from_utf8(xml).unwrap();
        assert!(text.contains(from), "{from}");
        *xml = text.replacen(from, to, 1).into_bytes();
    }
    let file = rezip_parts(&parts).unwrap();
    let rows = insert::Insert {
        row: 9,
        count: 2,
        columns: ("B".into(), "F".into()),
    };
    let book = Workbook::open(&file).unwrap();
    let name = &book.model().sheets[0].name;
    let parts = unzip_parts(&insert::insert(&file, &book, name, 4, &rows)?.0).unwrap();
    Ok(move |part: &str| {
        let (_, xml) = (parts.iter())
            .find(|(key, _)| *key == format!("xl/{part}"))
            .unwrap();
        String::from_utf8(xml.clone()).unwrap()
    })
}

#[test]
fn only_addresses_in_the_moved_rows_change() {
    let sheet = "worksheets/sheet1.xml";
    // In a row below the questions.
    for (from, to) in [
        ("A8+$B$9+C$10+$D12", "A8+$B$11+C$12+$D14"),
        (
            "YTD2025+LOG10(9)+Rate_9+A9.B+1E9+{9,10}",
            "YTD2025+LOG10(9)+Rate_9+A9.B+1E9+{9,10}",
        ),
        ("\"A9 \"\"B9\"\"\"&amp;A9", "\"A9 \"\"B9\"\"\"&amp;A11"),
        (
            "SUM(9:9,$8:$12,A:A,A1:A1048576,A9,)",
            "SUM(11:11,$8:$14,A:A,A1:A1048576,A11,)",
        ),
        (
            "Summary!A9+'It''s 9'!A9+[1]Log!A9+'q&amp;a LOG'!A9",
            "Summary!A9+'It''s 9'!A9+[1]Log!A9+'q&amp;a LOG'!A11",
        ),
        // Other sheets, or those of another file.
        (
            "SUM('Summary:Summary'!B9,[1]Jan:Mar!B9,'[1]Q&amp;A log:Summary'!B9)",
            "SUM('Summary:Summary'!B9,[1]Jan:Mar!B9,'[1]Q&amp;A log:Summary'!B9)",
        ),
        (
            "COUNTA(Log[[#This Row],[Q9]],Log[Q9])",
            "COUNTA(Log[[#This Row],[Q9]],Log[Q9])",
        ),
        // A total also counts the new questions. A cell or a part of a row is no total.
        (
            "SUM('Q&amp;A log'!$F$5:$F$8,F8:F8,5:8)",
            "SUM('Q&amp;A log'!$F$5:$F$10,F8:F10,5:10)",
        ),
        (
            "SUM(B5 : B8,'Q&amp;A log'!B5: B8,9 :\n12,Summary!A9 B9)",
            "SUM(B5 : B10,'Q&amp;A log'!B5: B10,11 :\n14,Summary!A9 B11)",
        ),
        ("SUM(A8:D8,B8,F5:F7)", "SUM(A8:D8,B8,F5:F7)"),
    ] {
        let part = insert_after(&[(sheet, "<f>B9*2<", &format!("<f>{from}<"))]).unwrap();
        let sheet = part(sheet);
        assert!(
            sheet.contains(&format!("<c r=\"E14\"><f>{to}<")),
            "{from}: {sheet}"
        );
    }
    // A total can also be above the headings, beside the questions, in another sheet or in a name.
    let (summary, first) = (
        "worksheets/sheet2.xml",
        "<f t=\"shared\" ref=\"F5:F8\" si=\"0\">",
    );
    let last = "r=\"F8\" s=\"2\"><f t=\"shared\" si=\"0\"/>";
    for (part, from, to, grown) in [
        (
            sheet,
            "</row><row r=\"4\"",
            "<c r=\"D1\"><f>COUNTA(B5:B8)</f></c></row><row r=\"4\"",
            "COUNTA(B5:B10)",
        ),
        (
            sheet,
            first,
            &format!("<f>COUNTIF(D5:D8,1)</f>{first}"),
            "COUNTIF(D5:D10,1)",
        ),
        (
            sheet,
            last,
            "r=\"F8\" s=\"2\"><f>COUNTIF(D$5:D$8,1)</f>",
            "COUNTIF(D$5:D$10,1)",
        ),
        (
            sheet,
            last,
            "r=\"F8\" s=\"2\"><f>COUNTIF(D5:D8,1)</f>",
            "COUNTIF(D5:D10,1)",
        ),
        // A range beside the log is about something else. So is the cell of a small chart.
        (
            summary,
            "<f>'Q&amp;A log'!B9<",
            "<f>SUM('Q&amp;A log'!H5:I8)+SUM('Q&amp;A log'!A5:A8)<",
            "!H5:I8)+SUM('Q&amp;A log'!A5:A8)",
        ),
        (
            sheet,
            "<pageMargins",
            "<x14:sparkline><xm:sqref>F8</xm:sqref></x14:sparkline><pageMargins",
            "<xm:sqref>F8</xm:sqref>",
        ),
        // The address in a linked file isn't ours.
        (
            sheet,
            "<hyperlink ref=\"B12\"",
            "<hyperlink ref=\"A12\" r:id=\"rId1\" location=\"A12\"/><hyperlink ref=\"B12\"",
            "<hyperlink ref=\"A14\" r:id=\"rId1\" location=\"A12\"/>",
        ),
        // A running count ends at its own row.
        (
            sheet,
            last,
            "r=\"F8\" s=\"2\"><f>COUNTA(B$5:B8)</f>",
            "COUNTA(B$5:B8)",
        ),
        (
            summary,
            "<f>'Q&amp;A log'!B9<",
            "<f>COUNTIF('Q&amp;A log'!D5:D8,A1)<",
            "COUNTIF('Q&amp;A log'!D5:D10,A1)",
        ),
        (
            "workbook.xml",
            "'Q&amp;A log'!$B$9<",
            "'Q&amp;A log'!$D$5:$D$8<",
            "'Q&amp;A log'!$D$5:$D$10<",
        ),
        (
            "workbook.xml",
            "'Q&amp;A log'!$B$9<",
            "'Q&amp;A log'!D5:D8,'Q&amp;A log'!$D$8<",
            "'Q&amp;A log'!D5:D8,'Q&amp;A log'!$D$8<",
        ),
        // Whole rows.
        (
            "workbook.xml",
            "'Q&amp;A log'!$B$9<",
            "'Q&amp;A log'!$5:$8<",
            "'Q&amp;A log'!$5:$10<",
        ),
        (
            "workbook.xml",
            "'Q&amp;A log'!$B$9<",
            "'Q&amp;A log'!5:8<",
            "'Q&amp;A log'!5:8<",
        ),
        // The filter's hidden name has the range of the filter.
        ("workbook.xml", "$A$4:$F$8<", "$A$4:$F$8<", "$A$4:$F$8<"),
        // A rule for questions that are asked twice.
        (
            sheet,
            "\"Closed\"",
            "COUNTIF($B$5:$B$8,B5)&gt;1",
            "COUNTIF($B$5:$B$10,B5)&gt;1",
        ),
        // Areas of one row and one cell.
        (
            sheet,
            "sqref=\"D5:D8\"",
            "sqref=\"D5:D7 A8:D8 F8\"",
            "sqref=\"D5:D7 A8:D10 F8:F10\"",
        ),
        // The camera tool's picture of some cells.
        (
            "drawings/drawing1.xml",
            "<a:picLocks",
            "<a14:cameraTool cellRange=\"$A$9:$B$12\"/><a:picLocks",
            "$A$11:$B$14",
        ),
        // A list of formulas beside the questions, and one below them.
        (
            sheet,
            first,
            &format!("<f t=\"array\" ref=\"F5:F8\">D5:D8</f>{first}"),
            "ref=\"F5:F8\"",
        ),
        (
            sheet,
            "<f>B9*2",
            "<f t=\"array\" ref=\"E12:E13\">B9*2",
            "ref=\"E14:E15\">B11*2",
        ),
    ] {
        let text = insert_after(&[(part, from, to)]).unwrap()(part);
        assert!(text.contains(grown), "{grown}: {text}");
    }
    // The letters of some languages have marks.
    for name in ["ที่ดิน", "हिन्दी", "数据"] {
        let formula = format!("<f>{name}!B9<");
        let part = insert_after(&[
            (
                "workbook.xml",
                "name=\"Q&amp;A log\"",
                &format!("name=\"{name}\""),
            ),
            ("worksheets/sheet2.xml", "<f>'Q&amp;A log'!B9<", &formula),
        ]);
        let sheet = part.unwrap()("worksheets/sheet2.xml");
        assert!(sheet.contains(&formula.replace("B9", "B11")));
    }
}

#[test]
fn everything_below_the_questions_belongs_to_its_rows() {
    let sheet = "worksheets/sheet1.xml";
    // A button that moves and grows with the cells, one that only moves, and one that stays. Excel writes each twice.
    let (vml, end) = ("drawings/vmlDrawing1.vml", "<legacyDrawing r:id=\"rId3\"/>");
    for (old, new, to) in [
        ("", "moveWithCells=\"1\" sizeWithCells=\"1\"", 11),
        ("<x:SizeWithCells/>", "moveWithCells=\"1\"", 9),
        ("<x:MoveWithCells/><x:SizeWithCells/>", "", 9),
    ] {
        let button = |to, link| {
            let place = format!("<x:Anchor>1, 0, 7, 0, 2, 0, {to}, 0</x:Anchor>");
            format!("ObjectType=\"Button\">{old}{place}<x:FmlaLink>{link}</x:FmlaLink>")
        };
        let control = |to, link| {
            let place =
                format!("<from><xdr:row>7</xdr:row></from><to><xdr:row>{to}</xdr:row></to>");
            format!("linkedCell=\"{link}\"><anchor {new}>{place}</anchor>")
        };
        let first = format!("<x:ClientData {}</x:ClientData></xml>", button(9, "B12"));
        let second = format!(
            "{end}<controls><control {}</control></controls>",
            control(9, "B12")
        );
        let part = insert_after(&[(vml, "</xml>", &first), (sheet, end, &second)]).unwrap();
        assert!(part(vml).contains(&button(to, "B14")));
        assert!(part(sheet).contains(&control(to, "B14")));
    }
    // Another part of the sheet can be a pivot table or a view.
    let own = "threadedComments/threadedComment1.xml";
    for (part, end, from, to) in [
        (
            own,
            "</Thr",
            "<location ref=\"A9:C12\"/>",
            "<location ref=\"A11:C14\"/>",
        ),
        (
            own,
            "</Thr",
            "<location ref=\"H2:J8\"/>",
            "<location ref=\"H2:J8\"/>",
        ),
        (
            own,
            "</Thr",
            "<nsvFilter ref=\"A9:C12\"/>",
            "<nsvFilter ref=\"A11:C14\"/>",
        ),
        (
            sheet,
            "<pageMargins",
            "<inputCells r=\"B12\"/>",
            "<inputCells r=\"B14\"/>",
        ),
        // A pivot table's source and a button have parts of their own.
        (
            "pivotCache/1.xml",
            "",
            "<worksheetSource ref=\"A4:F8\" sheet=\"Q&amp;a Log\"/>",
            "<worksheetSource ref=\"A4:F10\" sheet=\"Q&amp;a Log\"/>",
        ),
        (
            "ctrlProps/1.xml",
            "",
            "<formControlPr fmlaLink=\"'Q&amp;A log'!B12\"/>",
            "!B14\"/>",
        ),
        // A picture's link is written like a web address.
        (
            "drawings/_rels/drawing1.xml.rels",
            "</Rel",
            "<Relationship Id=\"rId9\" Type=\"x/hyperlink\" Target=\"#'Q&amp;A%20log'!B12\"/>",
            "Target=\"#&apos;Q&amp;A%20log&apos;!B14\"",
        ),
    ] {
        let text = insert_after(&[(part, end, &format!("{from}{end}"))]).unwrap()(part);
        assert!(text.contains(to), "{to}: {text}");
    }
    // A picture can stay where it is.
    let drawing = "drawings/drawing1.xml";
    let part = insert_after(&[(drawing, "editAs=\"oneCell\"", "editAs=\"absolute\"")]);
    assert_eq!(part.unwrap()(drawing).matches("<xdr:row>12<").count(), 2);
    // The row above the new ones can have a height and a format of its own. A filter can hide it.
    for (row, new) in [
        (
            "ht=\"30\" customHeight=\"1\" hidden=\"1\"",
            "<row r=\"9\" customHeight=\"1\" ht=\"30\">",
        ),
        (
            "ht=\"30\" s=\"2\" customFormat=\"1\"",
            "<row r=\"9\" customFormat=\"1\" s=\"2\">",
        ),
        ("outlineLevel=\"1\"", "<row r=\"9\" outlineLevel=\"1\">"),
    ] {
        let part = insert_after(&[(sheet, "<row r=\"8\"", &format!("<row r=\"8\" {row}"))]);
        assert!(part.unwrap()(sheet).contains(new));
    }
    // LibreOffice can list the empty rows at the end of the sheet.
    let last =
        "<row r=\"1048575\"><c r=\"A1048575\" s=\"2\"/></row><row r=\"1048576\"/></sheetData>";
    let text = insert_after(&[(sheet, "</sheetData>", last)]).unwrap()(sheet);
    assert!(!text.contains("104857"));
}

#[test]
fn names_what_cannot_move_down() {
    let sheet = "worksheets/sheet1.xml";
    let (summary, total) = ("worksheets/sheet2.xml", "<f>'Q&amp;A log'!B9<");
    let first = "<f t=\"shared\" ref=\"F5:F8\" si=\"0\">";
    for (part, from, to, reason) in [
        (
            "threadedComments/threadedComment1.xml",
            "</Thr",
            "<location ref=\"H8:J9\"/></Thr",
            "the pivot table in H8:J9 is partly beside the questions. Move it in Excel first",
        ),
        // The filters of this one are in rows 7 and 8.
        (
            "threadedComments/threadedComment1.xml",
            "</Thr",
            "<location ref=\"H10:J12\" rowPageCount=\"2\"/></Thr",
            "the pivot table in H10:J12 is partly beside the questions. Move it in Excel first",
        ),
        (
            sheet,
            "</sheetData>",
            "<row r=\"1048576\"><c r=\"A1048576\"><v>1</v></c></row></sheetData>",
            "the last rows of the sheet have content. Move or delete it in Excel first",
        ),
        (
            sheet,
            first,
            &format!("<f t=\"array\" ref=\"H7:H9\">A7:A9</f>{first}"),
            "the array formula in H7:H9 is partly beside the questions. Move it in Excel first",
        ),
        (
            summary,
            total,
            "<f>SUM('Q&amp;A log:Summary'!B9)<",
            "a formula names cells in all sheets from Q&A log to Summary at once. Change it in Excel first",
        ),
    ] {
        let error = insert_after(&[(part, from, to)]).err().unwrap();
        assert_eq!(
            error.to_string(),
            format!("Refused: The rows below the last question can't move down, because {reason}")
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
        insert: None,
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
        json!([{"name":"Q&A","visibility":"visible","editable":true,"internal":false,"tables":[],"merged":[],"formulas":[],"totals":[],"hidden":{},"hiddenRows":[],"hiddenColumns":[["P","XFD"]],"cells":{
            "E3":"Project []","E5":"Number","F5":"Date of Question","G5":"Asking Party / Firm",
            "H5":"Category","I5":"Status","J5":"Priority","K5":"Question / Request",
            "L5":"Response Date","M5":"Answer","N5":"VDR Reference Folder / referenced file"
        }}])
    );
    let mut first = Batch {
        sheet: "Q&A".into(),
        header: 5,
        append: 1,
        insert: None,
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
    ] {
        let broken = change(BELOW, book, from, to);
        assert!(package::check_xml(BELOW, &broken).is_err(), "{to}");
        // The app didn't write this part.
        let saved = change(&broken, "xl/styles.xml", "<fonts ", "<fonts  ");
        package::check_xml(&broken, &saved).unwrap();
    }
    package::check_xml(BELOW, &change(BELOW, book, "<sheets>", "<sheets >")).unwrap();
}

// Some apps start each XML file with a byte order mark.
#[test]
fn saves_a_log_with_byte_order_marks() {
    let mut parts = unzip_parts(LOG).unwrap();
    for (_, xml) in parts.iter_mut().filter(|(part, _)| part.ends_with(".xml")) {
        xml.splice(..0, "\u{feff}".bytes());
    }
    let marked = ask(&rezip_parts(&parts).unwrap(), "Q&A", 3, 8..=9).unwrap();
    let plain = ask(LOG, "Q&A", 3, 8..=9).unwrap();
    assert_eq!(unzip_parts(&marked).unwrap(), unzip_parts(&plain).unwrap());
}
