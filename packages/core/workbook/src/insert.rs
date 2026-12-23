//! Inserts empty rows as Excel does: the cells below move down with everything that belongs to them, and every address
//! that names them follows. The library can't: it leaves comments, dropdowns, colour rules and pictures behind, and
//! refuses a workbook with a formula that uses a table's names.
use crate::package::{drop_calc_chain, unpack};
use anyhow::{Context, Result, anyhow, ensure};
use betteroffice_xlsx::{
    Cell, CellRange, CellRef, CellValue, MAX_COLS, MAX_ROWS, Sheet, Workbook, translate_formula,
};
use ooxml_opc::rezip_parts_preserving;
use quick_xml::{
    Reader,
    escape::{escape, partial_escape, unescape},
    events::Event,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{borrow::Cow, collections::BTreeMap};

#[derive(Deserialize)]
pub struct Insert {
    // The first row that moves down.
    pub row: u32,
    pub count: u32,
    // The first and last column of the log.
    pub columns: (String, String),
}

struct Shift {
    // The names of all sheets, and which one is ours.
    sheets: Vec<String>,
    sheet: usize,
    // The first and last column of the log, from 1.
    columns: (u32, u32),
    // The first row that moves down, from 0.
    at: u32,
    count: u32,
    // The column and format of each cell in the row above the new ones, which look the same. Headings look different.
    above: Option<Vec<(u32, u32)>>,
    // The cells with content that move down.
    moving: Vec<CellRef>,
}

// A row in a formula, with its column.
struct Address<'a> {
    text: &'a str,
    // The first and the last sheet it is in, or nothing if it is in another workbook.
    sheets: Option<(usize, usize)>,
    // From 1, or 0 for a whole row.
    col: u32,
    row: u32,
    // The column and row before the colon if it ends a range, and whether that row is fixed. And whether it starts one.
    top: Option<(u32, u32, bool)>,
    starts: bool,
}

// What can end right above the new rows and then belong to them: a range in a formula, which can be in a row of the same
// sheet, or a list of the cells with a dropdown or a colour rule.
#[derive(Clone, Copy)]
enum Grows {
    Never,
    Range(Option<u32>),
    // The range of a name or a rule isn't in a row. It is for all questions if it is fixed.
    Fixed,
    Cells,
}

impl Address<'_> {
    // Whether it ends a range of rows, such as a total's. A running count goes from a fixed row to its own and isn't a
    // total.
    fn ends_rows(&self, cell: Option<u32>) -> bool {
        self.top.is_some_and(|(col, row, fixed)| {
            let running = fixed && cell == Some(self.row) && !self.is_fixed();
            (row < self.row || col == self.col) && !running
        })
    }

    fn is_fixed(&self) -> bool {
        self.text.trim_start_matches('$').contains('$')
    }
}

pub fn insert(
    file: &[u8],
    book: &Workbook,
    name: &str,
    header: u32,
    rows: &Insert,
) -> Result<(Vec<u8>, Workbook)> {
    let (id, sheet) = (book.model().sheet_by_name(name)).context("Missing sheet")?;
    let (at, count) = (rows.row.checked_sub(1).context("Invalid row")?, rows.count);
    let looks = (sheet.iter_cells())
        .filter(|(cell, _)| cell.row + 1 == at)
        .filter_map(|(cell, own)| Some((cell.col, own.style?)));
    let filled = |own: &Cell| own.formula.is_some() || own.value != CellValue::Empty;
    let shift = Shift {
        sheets: names(book),
        sheet: id.0 as usize,
        columns: (number(&rows.columns.0), number(&rows.columns.1)),
        at,
        count,
        above: (at > header).then(|| looks.collect()),
        moving: (sheet.iter_cells())
            .filter(|(cell, own)| cell.row >= at && filled(own))
            .map(|(cell, _)| cell)
            .collect(),
    };
    let last = MAX_ROWS.checked_sub(count).context("Too many rows")?;
    if shift.moving.iter().any(|cell| cell.row >= last) {
        refuse!(
            "The rows below the last question can't move down, because the last rows of the sheet have content. \
             Move or delete it in Excel first"
        );
    }
    let part = crate::part(book, id.0)?;
    let mut parts = unpack(file)?;
    let own = belongings(&parts, &part)?;
    for (key, data) in &mut parts {
        let own = own.contains(key);
        let folders = [
            "worksheets/",
            "charts/",
            "drawings/",
            "tables/",
            "pivotCache/",
            "ctrlProps/",
            "workbook.xml",
        ];
        let named = (key.strip_prefix("xl/"))
            .is_some_and(|key| folders.iter().any(|folder| key.starts_with(folder)));
        if (own || named)
            && [".xml", ".vml", ".rels"]
                .iter()
                .any(|end| key.ends_with(end))
        {
            *data = shift.part(std::str::from_utf8(data)?, own)?.into();
        }
    }
    drop_calc_chain(&mut parts)?;
    let next = rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))?;

    // Every cell must still be there, in its place.
    let cells = |sheet: &Sheet, place: &dyn Fn(u32) -> Option<u32>| {
        (sheet.iter_cells())
            .filter_map(|(cell, own)| Some(((place(cell.row)?, cell.col), own.clone())))
            .map(|(at, own)| (at, (own.value, own.style, own.formula.is_some())))
            .collect::<Vec<_>>()
    };
    let reopened = Workbook::open_for_read(&next)?;
    let sheets = (book.model().sheets.iter()).zip(&reopened.model().sheets);
    for (i, (before, after)) in sheets.enumerate() {
        let moves = i == shift.sheet;
        let place = |row| {
            if moves {
                (row < last).then(|| shift.row(row))
            } else {
                Some(row)
            }
        };
        let old = |row| (!moves || !(at..at + count).contains(&row)).then_some(row);
        ensure!(cells(before, &place) == cells(after, &old), "Lost cells");
    }
    Ok((next, reopened))
}

fn names(book: &Workbook) -> Vec<String> {
    let sheets = book.model().sheets.iter();
    sheets.map(|sheet| sheet.name.clone()).collect()
}

// The number of a column, from 1.
fn number(letters: &str) -> u32 {
    (letters.bytes()).fold(0, |col, c| {
        col * 26 + u32::from(c.to_ascii_uppercase() - b'A') + 1
    })
}

// For each sheet, the formulas and names that use a range of its rows, with the last of those rows and the first and last
// column. If the new rows are right below it, they belong to it.
pub fn totals(book: &Workbook) -> Result<Vec<Vec<Value>>> {
    let (model, names) = (book.model(), names(book));
    let mut found = vec![Vec::new(); names.len()];
    let mut read = |text: &str, place: &str, cell: Option<(usize, u32)>| {
        readdress(text, &names, cell.map(|(sheet, _)| sheet), |address| {
            if let Some((sheet, last)) = address.sheets
                && sheet == last
                && address.ends_rows(cell.filter(|cell| cell.0 == sheet).map(|cell| cell.1))
                && (cell.is_some() || address.is_fixed())
            {
                let other = cell.filter(|cell| cell.0 != sheet);
                let place = other.map_or(place.to_owned(), |(other, _)| {
                    format!("{}!{place}", model.sheets[other].name)
                });
                let (from, to) = match (address.top, address.col) {
                    (Some((from, ..)), to @ 1..) => (from, to),
                    _ => (1, MAX_COLS),
                };
                let columns = [from, to].map(|col| CellRef::new(0, col - 1).to_a1());
                let columns = columns.map(|cell| cell.trim_end_matches('1').to_owned());
                found[sheet].push(json!([place, address.row + 1, columns]));
            }
            Ok(String::new())
        })
    };
    for (i, sheet) in model.sheets.iter().enumerate() {
        let tables = model
            .tables
            .iter()
            .filter(|table| table.sheet.0 as usize == i);
        let rows = tables.filter_map(|table| Some((table.range, table.totals_range()?.0)));
        let rows = rows.collect::<Vec<_>>();
        for (at, cell) in sheet.iter_cells() {
            // The totals row of a table takes care of itself.
            let total = |(range, top): &(CellRange, u32)| range.contains(at) && *top <= at.row;
            if let Some(formula) = &cell.formula
                && !rows.iter().any(total)
            {
                read(formula, &at.to_a1(), Some((i, at.row)))?;
            }
        }
    }
    for name in model.defined_names.iter().filter(|name| !name.hidden) {
        read(&name.formula, name.name.trim_start_matches("_xlnm."), None)?;
    }
    Ok(found)
}

// The worksheet and the parts it links to, such as its tables, comments and drawings.
fn belongings(parts: &[(String, Vec<u8>)], part: &str) -> Result<Vec<String>> {
    let (folder, file) = part.rsplit_once('/').context("Unclear worksheet")?;
    let mut own = vec![part.to_owned()];
    let links = format!("{folder}/_rels/{file}.rels");
    let Some((_, links)) = parts.iter().find(|(key, _)| *key == links) else {
        return Ok(own);
    };
    let mut reader = Reader::from_reader(links.as_slice());
    loop {
        let node = match reader.read_event()? {
            Event::Eof => return Ok(own),
            Event::Start(node) | Event::Empty(node) => node,
            _ => continue,
        };
        let Some(target) = node.try_get_attribute("Target")? else {
            continue;
        };
        let target = unescape(std::str::from_utf8(&target.value)?)?.into_owned();
        let mut path: Vec<_> = folder.split('/').collect();
        if target.starts_with('/') {
            path.clear();
        }
        for step in target.trim_start_matches('/').split('/') {
            if step == ".." {
                path.pop();
            } else {
                path.push(step);
            }
        }
        own.push(path.join("/"));
    }
}

impl Shift {
    fn row(&self, row: u32) -> u32 {
        // A range can go on to the last row of the sheet.
        let moved = u32::min(row.saturating_add(self.count), MAX_ROWS - 1);
        if row < self.at { row } else { moved }
    }

    // Moves the addresses in a part. In our own ones, an address without a sheet is in ours.
    fn part(&self, xml: &str, own: bool) -> Result<String> {
        let mut reader = Reader::from_str(xml);
        // Excel doesn't close every tag of a comment's box.
        reader.config_mut().check_end_names = false;
        reader.config_mut().allow_unmatched_ends = true;
        let mut patches = Vec::new();
        // Of formulas that were filled down, a file can hold only the first. If one changes, each needs its own.
        let (mut first, mut filled, mut changed) = (BTreeMap::new(), Vec::new(), own);
        let mut path = Vec::<String>::new();
        let mut cell = None;
        let (mut totals, mut keeps, mut moved) = (false, String::new(), 0);
        let (mut note, mut corners) = (false, Vec::new());
        loop {
            let start = reader.buffer_position() as usize;
            let (node, open) = match reader.read_event()? {
                Event::Eof => break,
                Event::End(_) => {
                    path.pop();
                    continue;
                }
                Event::Start(node) => (node, true),
                Event::Empty(node) => (node, false),
                _ => continue,
            };
            let end = reader.buffer_position() as usize;
            let name = std::str::from_utf8(node.local_name().into_inner())?.to_owned();
            let parent = path.last().cloned().unwrap_or_default();
            let mut attributes = BTreeMap::new();
            for attribute in node.attributes() {
                let attribute = attribute?;
                let Cow::Borrowed(raw) = attribute.value else {
                    return Err(anyhow!("Unclear attribute"));
                };
                let from = raw.as_ptr() as usize - xml.as_ptr() as usize;
                let value = unescape(std::str::from_utf8(raw)?)?.into_owned();
                let key = std::str::from_utf8(attribute.key.into_inner())?.to_owned();
                attributes.insert(key, (from..from + raw.len(), value));
            }
            let read = |key| attributes.get(key).map_or("", |(_, value)| value.as_str());
            let row = if own && parent == "sheetData" {
                read("r").parse()?
            } else {
                0
            };
            let ends = row > MAX_ROWS - self.count;
            if ends || row == self.at && self.above.is_some() {
                let mut ahead = reader.clone();
                if open {
                    ahead.read_to_end(node.name())?;
                }
                let end = ahead.buffer_position() as usize;
                if ends {
                    // Some apps list the empty rows at the end of the sheet.
                    patches.push((start..end, String::new()));
                    reader = ahead;
                    continue;
                }
                let tall = matches!(read("customHeight"), "1" | "true");
                let looks = (attributes.iter())
                    .filter(|(key, _)| match key.as_str() {
                        "s" | "customFormat" | "outlineLevel" => true,
                        "ht" | "customHeight" => tall,
                        _ => false,
                    })
                    .map(|(key, (_, value))| format!(" {key}=\"{value}\""))
                    .collect::<String>();
                let tag = std::str::from_utf8(node.name().into_inner())?;
                let prefix = tag.trim_end_matches("row");
                let new = (self.at..self.at + self.count).map(|row| {
                    let cells = (self.above.iter().flatten())
                        .map(|&(col, style)| (CellRef::new(row, col).to_a1(), style))
                        .map(|(cell, style)| format!("<{prefix}c r=\"{cell}\" s=\"{style}\"/>"))
                        .collect::<String>();
                    format!("<{tag} r=\"{}\"{looks}>{cells}</{tag}>", row + 1)
                });
                patches.push((end..end, new.collect()));
            }
            match name.as_str() {
                "c" if parent == "row" => cell = CellRef::parse_a1(read("r")).ok(),
                "table" => {
                    // Its totals row moves.
                    totals = !matches!(read("totalsRowCount"), "" | "0")
                        && CellRange::parse_a1(read("ref")).is_ok_and(|own| own.end.row >= self.at);
                }
                // A pivot table's filters are above it, after an empty row.
                "location" if own => {
                    let filters = read("rowPageCount")
                        .parse()
                        .map_or(0, |count: u32| count + 1);
                    self.keep_whole("pivot table", read("ref"), filters)?;
                }
                "f" if own && matches!(read("t"), "array" | "dataTable") => {
                    self.keep_whole("array formula", read("ref"), 0)?;
                }
                // Whether a picture or a button moves and grows with the cells. In the older format, a mark means that it
                // doesn't.
                "oneCellAnchor" | "twoCellAnchor" => keeps = read("editAs").to_owned(),
                "anchor" => {
                    let [moves, grows] = ["moveWithCells", "sizeWithCells"]
                        .map(|key| matches!(read(key), "1" | "true"));
                    let mark = if grows { "" } else { "oneCell" };
                    keeps = if moves { mark } else { "absolute" }.to_owned();
                }
                "ClientData" => (note, keeps) = (read("ObjectType") == "Note", String::new()),
                "MoveWithCells" => keeps = "absolute".to_owned(),
                "SizeWithCells" if keeps.is_empty() => keeps = "oneCell".to_owned(),
                _ => {}
            }
            let shared = name == "f" && read("t") == "shared";
            for (key, (place, value)) in &attributes {
                let next = match (name.as_str(), key.as_str()) {
                    ("row", "r") if own => {
                        let row = value.parse::<u32>()?.checked_sub(1);
                        (self.row(row.context("Invalid row")?) + 1).to_string()
                    }
                    ("brk", "id") if own && parent == "rowBreaks" => {
                        self.row(value.parse()?).to_string()
                    }
                    ("worksheetSource" | "dataRef", "ref") => {
                        let own =
                            read("sheet").to_lowercase() == self.sheets[self.sheet].to_lowercase();
                        self.follow(value, own, Grows::Range(None))?
                    }
                    ("c" | "inputCells" | "cellWatch", "r")
                    | (_, "ref" | "sqref" | "activeCell" | "r1" | "r2")
                        if own && !shared =>
                    {
                        // A table's filter ends above its totals row. The new rows also get the dropdowns and colour rules.
                        let grows = match name.as_str() {
                            "autoFilter" if totals => Grows::Cells,
                            "dataValidation" | "conditionalFormatting" => Grows::Cells,
                            _ => Grows::Never,
                        };
                        self.follow(value, own, grows)?
                    }
                    ("Relationship", "Target") if value.starts_with('#') => {
                        self.follow(value, false, Grows::Never)?
                    }
                    // With a file or a website, the location is there.
                    ("hyperlink", "location")
                        if attributes.keys().any(|key| key.ends_with(":id")) =>
                    {
                        continue;
                    }
                    ("cfvo", "val")
                    | ("hyperlink", "location")
                    | (_, "textlink" | "linkedCell" | "listFillRange" | "cellRange")
                    | (_, "fmlaLink" | "fmlaRange" | "fmlaGroup") => {
                        self.follow(value, own, Grows::Never)?
                    }
                    _ => continue,
                };
                if next != *value {
                    patches.push((place.clone(), escape(next.as_str()).into_owned()));
                }
            }
            let known = match name.as_str() {
                "f" | "formula" | "formula1" | "formula2" | "sqref" | "definedName" => true,
                "calculatedColumnFormula" | "totalsRowFormula" => true,
                "FmlaLink" | "FmlaRange" | "FmlaGroup" | "FmlaPict" => true,
                "row" => own && matches!(parent.as_str(), "from" | "to"),
                "Row" | "Anchor" => own && parent == "ClientData",
                _ => false,
            };
            let mut ahead = reader.clone();
            let text = if known && open {
                let span = ahead.read_to_end(node.name())?;
                span.start as usize..span.end as usize
            } else {
                end..end
            };
            ensure!(!xml[text.clone()].contains("<!"), "Unclear formula");
            // Some have the formula in a tag of its own.
            if !known || xml[text.clone()].contains('<') {
                if open {
                    path.push(name);
                }
                continue;
            }
            reader = ahead;
            let value = unescape(&xml[text.clone()])?.into_owned();
            let mut place = |row: u32, end: bool| {
                let next = match keeps.as_str() {
                    "absolute" => row,
                    "oneCell" if end => row + moved,
                    _ => self.row(row),
                };
                moved = next - row;
                next
            };
            let sum = Grows::Range(cell.filter(|_| own).map(|cell| cell.row));
            let next = match name.as_str() {
                "row" => place(value.trim().parse()?, parent == "to").to_string(),
                // The box of a comment or a button has the column, the row and their offsets for two corners.
                "Anchor" => {
                    let numbers = value.split(',').map(|number| number.trim().parse::<u32>());
                    let mut numbers = numbers.collect::<Result<Vec<_>, _>>()?;
                    ensure!(numbers.len() == 8, "Unclear drawing");
                    let rows = [numbers[2], numbers[6]];
                    let [top, end] = if note {
                        rows.map(|row| row + self.count)
                    } else {
                        [place(rows[0], false), place(rows[1], true)]
                    };
                    (numbers[2], numbers[6]) = (top, end);
                    let numbers = numbers.iter().map(u32::to_string).collect::<Vec<_>>();
                    corners = vec![(text, numbers.join(", "))];
                    // A comment moves with its cell, which comes later.
                    if !note && rows != [top, end] {
                        patches.append(&mut corners);
                    }
                    continue;
                }
                "Row" => {
                    let row = value.trim().parse()?;
                    if row >= self.at {
                        patches.append(&mut corners);
                    }
                    self.row(row).to_string()
                }
                "f" if shared => {
                    let cell = cell.context("Missing address")?;
                    let index = read("si").to_owned();
                    if !value.is_empty() {
                        first.insert(index.clone(), (value, cell));
                    }
                    let (formula, from) = first.get(&index).context("Missing formula")?;
                    let formula = translate_formula(formula, *from, cell)?;
                    let next = self.follow(&formula, own, sum)?;
                    changed |= next != formula;
                    let tag = std::str::from_utf8(node.name().into_inner())?;
                    let next = format!("<{tag}>{}</{tag}>", partial_escape(next.as_str()));
                    filled.push((start..reader.buffer_position() as usize, next));
                    continue;
                }
                "f" if parent == "c" => self.follow(&value, own, sum)?,
                "totalsRowFormula" => self.follow(&value, own, Grows::Range(None))?,
                // Each small chart has one cell.
                "sqref" if own && parent != "sparkline" => {
                    self.follow(&value, own, Grows::Cells)?
                }
                // A filter has a hidden name.
                "definedName" if !matches!(read("hidden"), "1" | "true") => {
                    self.follow(&value, own, Grows::Fixed)?
                }
                _ if own => self.follow(&value, own, Grows::Fixed)?,
                _ => self.follow(&value, own, Grows::Never)?,
            };
            if next != value {
                changed = true;
                patches.push((text, partial_escape(next.as_str()).into_owned()));
            }
        }
        if changed {
            patches.append(&mut filled);
        }
        patches.sort_by_key(|(place, _)| place.start);
        let (mut next, mut copied) = (String::new(), 0);
        for (place, text) in patches {
            next += &xml[copied..place.start];
            next += &text;
            copied = place.end;
        }
        Ok(next + &xml[copied..])
    }

    // Whether a range has a column of the log. Another list can be beside it.
    fn has_column(&self, address: &Address) -> bool {
        let from = address.top.map_or(address.col, |(col, ..)| col);
        address.col == 0 || from <= self.columns.1 && self.columns.0 <= address.col
    }

    // Refuses what Excel can't take apart.
    fn keep_whole(&self, what: &str, range: &str, above: u32) -> Result<()> {
        let place = CellRange::parse_a1(range).map_err(|e| anyhow!("{e:?}"))?;
        if place.start.row.saturating_sub(above) < self.at && self.at <= place.end.row {
            refuse!(
                "The rows below the last question can't move down, because the {what} in {range} is partly beside the \
                 questions. Move it in Excel first"
            );
        }
        Ok(())
    }

    // Moves the rows in a formula or a list of addresses. Everything else in it stays as it is.
    fn follow(&self, text: &str, own: bool, grows: Grows) -> Result<String> {
        readdress(text, &self.sheets, own.then_some(self.sheet), |address| {
            let &Address { col, row, .. } = address;
            let ours =
                (address.sheets).is_some_and(|(first, last)| (first..=last).contains(&self.sheet));
            if !ours {
                return Ok(address.text.to_owned());
            }
            if address.sheets != Some((self.sheet, self.sheet)) {
                // Excel can't change the rows of one sheet only. That matters if content moves out or in.
                let (left, top, _) = address.top.unwrap_or((col, row, false));
                let covers = |cell: &CellRef| {
                    (col == 0 || (left..=col).contains(&(cell.col + 1)))
                        && [cell.row, cell.row + self.count]
                            .iter()
                            .any(|at| (top..=row).contains(at))
                };
                if !address.starts && self.moving.iter().any(covers) {
                    // The formula can have what is hidden.
                    let (first, last) = address.sheets.unwrap_or_default();
                    refuse!(
                        "The rows below the last question can't move down, because a formula names them in all sheets \
                         from {} to {} at once. Change it in Excel first",
                        self.sheets[first],
                        self.sheets[last]
                    );
                }
                return Ok(address.text.to_owned());
            }
            let letters = address.text.trim_end_matches(|c: char| c.is_ascii_digit());
            let last = self.above.is_some() && row + 1 == self.at;
            let total = last && self.has_column(address);
            let next = match grows {
                Grows::Cells if last && !address.starts => {
                    let end = format!("{letters}{}", row + 1 + self.count);
                    return Ok(match address.top {
                        Some(_) => end,
                        None => format!("{}:{end}", address.text),
                    });
                }
                Grows::Range(cell) if total && address.ends_rows(cell) => row + self.count,
                Grows::Fixed if total && address.ends_rows(None) && address.is_fixed() => {
                    row + self.count
                }
                // In an empty log, a range that starts right below the headings is for the questions.
                Grows::Range(_) | Grows::Fixed | Grows::Cells
                    if self.above.is_none()
                        && address.starts
                        && row == self.at
                        && self.has_column(address) =>
                {
                    row
                }
                _ => self.row(row),
            };
            Ok(format!("{letters}{}", next + 1))
        })
    }
}

// Replaces each address in a formula or a list of addresses. One without a sheet is in our own, if there is one.
fn readdress(
    text: &str,
    sheets: &[String],
    own: Option<usize>,
    mut replace: impl FnMut(&Address) -> Result<String>,
) -> Result<String> {
    let (mut next, mut rest) = (String::new(), text);
    let home = own.map(|own| (own, own));
    let mut place = home;
    // The address and the word before a colon.
    let (mut top, mut before, mut colon) = (None, "", false);
    while let Some(start) = rest.chars().next() {
        let (token, after) = rest.split_at(token(rest, start));
        rest = after;
        let word = start == '\'' || start == '[' || is_word(start);
        if let Some(after) = rest.strip_prefix('!').filter(|_| word) {
            let name = (token.trim_matches('\'').replace("''", "'")).replace("%20", " ");
            // Several sheets are named by the first and the last.
            let first = (colon && top.is_none()).then_some(before);
            let (first, last) = (name.split_once(':')).unwrap_or((first.unwrap_or(&name), &name));
            let find = |name: &str| {
                let name = name.to_lowercase();
                sheets.iter().position(|sheet| sheet.to_lowercase() == name)
            };
            place = find(first)
                .zip(find(last))
                .map(|(a, b)| (usize::min(a, b), usize::max(a, b)));
            next = next + token + "!";
            rest = after;
            continue;
        }
        let (col, row) = token.split_at(token.trim_end_matches(|c: char| c.is_ascii_digit()).len());
        let letters = col.trim_matches('$').to_uppercase();
        let starts = rest.starts_with(':');
        let is_address = if letters.is_empty() {
            starts || colon && top.is_some()
        } else {
            (letters.len() < 3 || letters.len() == 3 && *letters <= *"XFD")
                && letters.bytes().all(|c| c.is_ascii_uppercase())
                && !rest.starts_with('(')
        };
        if is_address && let Ok(row @ 1..=MAX_ROWS) = row.parse::<u32>() {
            let col = number(&letters);
            let address = Address {
                text: token,
                sheets: place,
                col,
                row: row - 1,
                top: top.filter(|_| colon),
                starts,
            };
            next += &replace(&address)?;
            (top, colon) = (Some((col, row - 1, address.is_fixed())), false);
            continue;
        }
        next += token;
        colon = token == ":";
        if !colon {
            (place, top, before) = (home, None, token);
        }
    }
    Ok(next)
}

// In some languages, the letters of a name have marks that aren't letters.
fn is_word(c: char) -> bool {
    let sign = c.is_ascii_punctuation() || c.is_whitespace();
    !sign || matches!(c, '_' | '.' | '$' | '\\' | '?')
}

// The length of the text, sheet name, word or sign that a formula goes on with.
fn token(text: &str, start: char) -> usize {
    if start == '"' {
        return text[1..].find('"').map_or(text.len(), |end| end + 2);
    }
    let (mut quoted, mut depth) = (false, 0);
    let mut chars = text.char_indices();
    while let Some((i, c)) = chars.next() {
        match c {
            // Before a sign in the name of a table's column.
            '\'' if depth > 0 => drop(chars.next()),
            '\'' if i == 0 => quoted = true,
            '\'' if quoted && !text[i + 1..].starts_with('\'') => return i + 1,
            '\'' if quoted => drop(chars.next()),
            _ if quoted => {}
            '[' => depth += 1,
            ']' if depth > 0 => depth -= 1,
            _ if depth > 0 || is_word(c) => {}
            _ => return usize::max(i, start.len_utf8()),
        }
    }
    text.len()
}
