//! Python's openpyxl and XlsxWriter leave out parts of a chart that Excel takes from the cells or fills in itself: the
//! values and names, their number format, and that the bars of a series have one colour. BetterOffice shows what the file says.
use std::borrow::Cow;
use std::ops::Range;

use anyhow::{Context, Result, anyhow};
use betteroffice_xlsx::{CellRange, CellValue, Workbook};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, unzip_parts_where};
use quick_xml::{Reader, escape::{escape, unescape}, events::{BytesStart, Event}};
use xlsx_model::{Cell, numfmt::{builtin_format_code, format_value}, styles::FormatCode};

use super::addresses::replaced;
use crate::recalculate;

/// The same workbook with those parts of its charts written out.
pub fn complete<'a>(file: &'a [u8], workbook: &Workbook) -> Result<Cow<'a, [u8]>> {
    let chart = |part: &str| part.starts_with("xl/charts/") && part.ends_with(".xml");
    let charts = unzip_parts_where(file, MAX_TOTAL_UNCOMPRESSED_BYTES, chart).map_err(|e| anyhow!(e))?;
    let mut changed = Vec::new();
    for (part, data) in charts {
        changed.extend(completed(&data, workbook)?.map(|data| (part, data)));
    }
    replaced(file, changed)
}

/// Where the parts of a reference to cells are in the XML.
#[derive(Default)]
struct Reference {
    tag: Range<usize>,
    formula: Range<usize>,
    format: Range<usize>,
    has_values: bool,
    count: u32,
    /// The values that are 0, each with its place in the reference.
    zeros: Vec<(u32, Range<usize>)>,
}

// Nothing if no part is missing.
fn completed(data: &[u8], workbook: &Workbook) -> Result<Option<Vec<u8>>> {
    // The reader skips a byte order mark without counting it in its position.
    let data = data.strip_prefix("\u{feff}".as_bytes()).unwrap_or(data);
    let mut reader = Reader::from_reader(data);
    let mut edits = Vec::new();
    let (mut bars, mut categories, mut point, mut text, mut reference) = (None, false, 0, 0, Reference::default());
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event()?;
        let end = reader.buffer_position() as usize;
        match event {
            Event::Eof => break,
            Event::Start(node) | Event::Empty(node) => match node.local_name().as_ref() {
                b"barChart" | b"bar3DChart" => bars = Some(end),
                b"varyColors" => bars = None,
                b"cat" => categories = true,
                b"numRef" | b"strRef" => reference = Reference { tag: start + 1..start + 1 + node.name().as_ref().len(), ..Reference::default() },
                b"numCache" | b"strCache" => reference.has_values = true,
                b"ptCount" => reference.count = number(&node, "val")?,
                b"pt" => point = number(&node, "idx")?,
                b"f" | b"formatCode" | b"v" => text = end,
                _ => {}
            },
            Event::End(node) => {
                let (name, local) = (node.name(), node.local_name());
                let prefix = std::str::from_utf8(&name.as_ref()[..name.as_ref().len() - local.as_ref().len()])?;
                match local.as_ref() {
                    b"barChart" | b"bar3DChart" => edits.extend(bars.take().map(|at| (at..at, format!("<{prefix}varyColors val=\"0\"/>")))),
                    b"cat" => categories = false,
                    b"f" => reference.formula = text..start,
                    b"formatCode" => reference.format = text..start,
                    b"v" if &data[text..start] == b"0" => reference.zeros.push((point, text..start)),
                    kind @ (b"numRef" | b"strRef") => {
                        let reference = std::mem::take(&mut reference);
                        let general = data[reference.format.clone()].eq_ignore_ascii_case(b"General");
                        if reference.has_values && !general {
                            continue;
                        }
                        let address = unescape(std::str::from_utf8(&data[reference.formula])?)?;
                        let (count, mut levels) = filled(workbook, &address).unwrap_or_default();
                        let points = |cells: &[(u32, &Cell)], text: &dyn Fn(&Cell) -> String| -> String {
                            cells.iter().map(|(index, cell)| format!("<{prefix}pt idx=\"{index}\"><{prefix}v>{}</{prefix}v></{prefix}pt>", escape(text(cell)))).collect()
                        };
                        if levels.len() > 1 {
                            // Only categories have levels, such as years and their quarters.
                            if categories {
                                let shown = |cell: &Cell| format_value(&cell.value, format_code(workbook, cell), workbook.model().date_system).text;
                                let levels: String = levels.iter().map(|cells| format!("<{prefix}lvl>{}</{prefix}lvl>", points(cells, &shown))).collect();
                                edits.push((reference.tag, format!("{prefix}multiLvlStrRef")));
                                edits.push((start..end, format!("<{prefix}multiLvlStrCache><{prefix}ptCount val=\"{count}\"/>{levels}</{prefix}multiLvlStrCache></{prefix}multiLvlStrRef>")));
                            }
                            continue;
                        }
                        let cells = levels.pop().unwrap_or_default();
                        let is_number = matches!(cells.first(), Some((_, Cell { value: CellValue::Number { .. }, .. })));
                        let format = escape(cells.first().map_or("General", |(_, cell)| format_code(workbook, cell)));
                        if general {
                            edits.push((reference.format, format.into_owned()));
                            // XlsxWriter writes 0 for a formula and for `#N/A`.
                            let zeros = reference.zeros.into_iter().filter(|_| reference.count == count);
                            edits.extend(zeros.filter_map(|(index, place)| {
                                let cell = cells.binary_search_by_key(&index, |(index, _)| *index).ok()?;
                                Some((place, kept(&cells[cell].1.value, true)))
                            }));
                            continue;
                        }
                        // openpyxl calls every category a number.
                        let numbers = kind == b"numRef" && (is_number || !categories);
                        let (kind, format) = match numbers {
                            true => ("num", format!("<{prefix}formatCode>{format}</{prefix}formatCode>")),
                            false => ("str", String::new()),
                        };
                        let points = points(&cells, &|cell| kept(&cell.value, numbers));
                        edits.push((reference.tag, format!("{prefix}{kind}Ref")));
                        edits.push((start..end, format!("<{prefix}{kind}Cache>{format}<{prefix}ptCount val=\"{count}\"/>{points}</{prefix}{kind}Cache></{prefix}{kind}Ref>")));
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    edits.retain(|(place, text)| data[place.clone()] != *text.as_bytes());
    if edits.is_empty() {
        return Ok(None);
    }
    edits.sort_by_key(|(place, _)| place.start);
    let (mut next, mut copied) = (Vec::new(), 0);
    for (place, text) in edits {
        next.extend_from_slice(&data[copied..place.start]);
        next.extend_from_slice(text.as_bytes());
        copied = place.end;
    }
    next.extend_from_slice(&data[copied..]);
    Ok(Some(next))
}

fn number(node: &BytesStart, attribute: &str) -> Result<u32> {
    let value = node.try_get_attribute(attribute)?.context("A chart value without a number.")?;
    Ok(std::str::from_utf8(&value.value)?.parse()?)
}

/// How many cells there are at `Sheet!A1:A3`, one row or one column, and those that are filled, each with its place. More
/// of them beside each other are the levels of categories, the last one next to the axis. That is the first one here.
fn filled<'a>(workbook: &'a Workbook, address: &str) -> Option<(u32, Vec<Vec<(u32, &'a Cell)>>)> {
    let model = workbook.model();
    let CellRange { start, end } = CellRange::parse_a1(address.rsplit_once('!')?.1).ok()?;
    let (rows, columns) = (end.row - start.row + 1, end.col - start.col + 1);
    let (count, depth) = (rows.max(columns), rows.min(columns));
    if depth > MAX_LEVELS {
        return None;
    }
    let mut levels = vec![Vec::new(); depth as usize];
    for (sheet, at) in recalculate::cells(model, address).ok()? {
        let (row, column) = (at.row - start.row, at.col - start.col);
        let (index, level) = if rows >= columns { (row, column) } else { (column, row) };
        if let Some(cell) = model.sheet(sheet)?.cell(at).filter(|cell| cell.value != CellValue::Empty) {
            levels[(depth - 1 - level) as usize].push((index, cell));
        }
    }
    Some((count, levels))
}

/// As many as BetterOffice draws.
const MAX_LEVELS: u32 = 8;

/// What Excel keeps with a chart for a cell. Among numbers, a text counts as 0.
fn kept(value: &CellValue, numbers: bool) -> String {
    match value {
        CellValue::Number { value } => value.to_string(),
        CellValue::Error { value } => value.as_str().to_owned(),
        _ if numbers => "0".to_owned(),
        CellValue::Text { value } => value.clone(),
        CellValue::Bool { value } => value.to_string().to_uppercase(),
        CellValue::Empty => String::new(),
    }
}

fn format_code<'a>(workbook: &'a Workbook, cell: &Cell) -> &'a str {
    match workbook.model().styles.format_code_for(cell.style.unwrap_or(0)) {
        FormatCode::Custom(code) => code,
        FormatCode::Builtin(id) => builtin_format_code(id).unwrap_or("General"),
    }
}
