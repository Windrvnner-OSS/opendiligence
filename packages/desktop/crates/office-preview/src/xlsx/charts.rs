//! A chart keeps a copy of its cells. Excel makes it anew, with the number formats and without hidden cells. BetterOffice
//! takes the bare values of all cells, or what the file has. Python's openpyxl and XlsxWriter leave parts of the copy out,
//! and that the bars of a series have one colour.
use std::borrow::Cow;
use std::ops::Range;

use anyhow::{Context, Result, anyhow};
use betteroffice_xlsx::{CellRange, CellRef, CellValue, DateSystem, Workbook};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, unzip_parts_where};
use quick_xml::{Reader, escape::{escape, unescape}, events::Event, name::QName};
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

/// Where a copy of cells is in the XML.
#[derive(Default)]
struct Reference<'a> {
    role: Role,
    /// The name of its element, such as `c:numRef`.
    tag: Range<usize>,
    formula: Range<usize>,
    format: Range<usize>,
    /// What follows its address.
    copy: Range<usize>,
    values: Vec<Range<usize>>,
    prefix: &'a str,
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Role {
    /// Of a series or a chart. It also shows if its cell is hidden.
    #[default]
    Name,
    Labels,
    Values,
    /// Of bubbles or error bars.
    Sizes,
}

// Nothing if BetterOffice shows the chart as Excel does.
fn completed(data: &[u8], workbook: &Workbook) -> Result<Option<Vec<u8>>> {
    // The reader skips a byte order mark without counting it in its position.
    let data = data.strip_prefix("\u{feff}".as_bytes()).unwrap_or(data);
    let mut reader = Reader::from_reader(data);
    let (mut edits, mut references, mut series) = (Vec::new(), Vec::new(), Vec::new());
    let (mut bars, mut since_1904, mut visible_only, mut role, mut text, mut reference) = (None, None, false, Role::Name, 0, Reference::default());
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event()?;
        let end = reader.buffer_position() as usize;
        match event {
            Event::Eof => break,
            Event::Start(node) | Event::Empty(node) => match node.local_name().as_ref() {
                b"chartSpace" if workbook.model().date_system == DateSystem::V1904 => since_1904 = Some((end..end, format!("<{}date1904 val=\"1\"/>", prefix(data, start + 1, &node.name())?))),
                b"date1904" => since_1904 = None,
                // Drawn from the pivot table, without its totals.
                b"pivotSource" => return Ok(None),
                b"plotVisOnly" => visible_only = !matches!(node.try_get_attribute("val")?.as_ref().map(|on| on.value.as_ref()), Some(b"0" | b"false")),
                b"barChart" | b"bar3DChart" => bars = Some(end),
                b"varyColors" => bars = None,
                b"ser" => series.push(start..end),
                b"title" | b"tx" => role = Role::Name,
                b"cat" | b"xVal" => role = Role::Labels,
                b"val" | b"yVal" => role = Role::Values,
                b"bubbleSize" | b"plus" | b"minus" => role = Role::Sizes,
                b"numRef" | b"strRef" | b"multiLvlStrRef" => {
                    let name = node.name();
                    reference = Reference { role, tag: start + 1..start + 1 + name.as_ref().len(), prefix: prefix(data, start + 1, &name)?, ..Reference::default() };
                }
                b"f" | b"formatCode" | b"v" => text = end,
                _ => {}
            },
            Event::End(node) => match node.local_name().as_ref() {
                b"barChart" | b"bar3DChart" => {
                    let prefix = prefix(data, start + 2, &node.name())?;
                    edits.extend(bars.take().map(|at| (at..at, format!("<{prefix}varyColors val=\"0\"/>"))));
                }
                b"ser" => series.last_mut().context("A series that did not start.")?.end = end,
                b"f" => (reference.formula, reference.copy) = (text..start, end..end),
                b"formatCode" => reference.format = text..start,
                b"v" => reference.values.push(text..start),
                b"numRef" | b"strRef" | b"multiLvlStrRef" => {
                    reference.copy.end = end;
                    references.push(std::mem::take(&mut reference));
                }
                _ => {}
            },
            _ => {}
        }
    }
    let (mut in_file, mut from_cells, mut refused, mut copies) = (true, true, false, Vec::new());
    for reference in references {
        let address = unescape(std::str::from_utf8(&data[reference.formula.clone()])?)?;
        let Some(cells) = filled(workbook, &address, visible_only && reference.role != Role::Name) else { continue };
        let copy = copied(data, workbook, &reference, &cells);
        in_file &= copy.in_file;
        from_cells &= copy.from_cells;
        refused |= copy.refused;
        let name = format!("{}{}Ref", reference.prefix, copy.kind);
        copies.push((reference.copy.clone(), format!("{}</{name}>", copy.text)));
        copies.push((reference.tag.clone(), name));
        // Excel leaves out a series of hidden cells.
        if reference.role == Role::Values && cells.levels.iter().all(Vec::is_empty) {
            let hidden = series.iter().find(|series| series.contains(&reference.tag.start));
            copies.extend(hidden.map(|series| (series.clone(), String::new())));
        }
    }
    if !from_cells || (refused && !in_file) {
        edits.extend(copies);
    }
    edits.extend(since_1904);
    if edits.is_empty() {
        return Ok(None);
    }
    edits.sort_by_key(|(place, _)| (place.start, std::cmp::Reverse(place.end)));
    let (mut next, mut done) = (Vec::new(), 0);
    for (place, text) in edits {
        // Within a series that is left out.
        if place.start < done {
            continue;
        }
        next.extend_from_slice(&data[done..place.start]);
        next.extend_from_slice(text.as_bytes());
        done = place.end;
    }
    next.extend_from_slice(&data[done..]);
    Ok(Some(next))
}

fn prefix<'a>(data: &'a [u8], start: usize, name: &QName) -> Result<&'a str> {
    let length = name.as_ref().len() - name.local_name().as_ref().len();
    Ok(std::str::from_utf8(&data[start..start + length])?)
}

/// The copy that Excel makes of cells.
struct Copy {
    kind: &'static str,
    text: String,
    /// The file has the same one.
    in_file: bool,
    /// BetterOffice makes the same one from the cells.
    from_cells: bool,
    /// BetterOffice makes none, because of a gap, and shows the series as it is in the file.
    refused: bool,
}

fn copied(data: &[u8], workbook: &Workbook, reference: &Reference, cells: &Cells) -> Copy {
    let Reference { role, prefix, .. } = *reference;
    let shown = |cell: &Cell| format_value(&cell.value, format_code(workbook, cell), workbook.model().date_system).text;
    let is_number = |cell: &Cell| matches!(cell.value, CellValue::Number { .. });
    let is_text = |cell: &Cell| matches!(cell.value, CellValue::Text { .. } | CellValue::Bool { .. });
    let all = || cells.levels.iter().flatten().map(|(_, cell)| *cell);
    // Only categories have levels, such as years and their quarters.
    let kind = match role {
        _ if cells.levels.len() > 1 => "multiLvlStr",
        Role::Name => "str",
        Role::Labels if all().any(is_text) => "str",
        _ => "num",
    };
    let first = all().next().map_or("General", |cell| format_code(workbook, cell));
    let own_format = |cell: &Cell| Some(format_code(workbook, cell)).filter(|code| *code != first);
    let (mut same_text, mut stored) = (true, reference.values.iter());
    let level = |cells: &Vec<(u32, &Cell)>| cells.iter().filter_map(|(index, cell)| {
        let (text, format) = match kind {
            "num" => (kept(&cell.value), own_format(cell).map(|code| format!(" formatCode=\"{}\"", escape(code)))),
            _ => (shown(cell), None),
        };
        if text.is_empty() {
            return None;
        }
        same_text &= stored.next().is_some_and(|value| alike(&data[value.clone()], &text));
        let text = escape(&text);
        Some(format!("<{prefix}pt idx=\"{index}\"{}><{prefix}v>{text}</{prefix}v></{prefix}pt>", format.unwrap_or_default()))
    }).collect::<String>();
    let levels: Vec<String> = cells.levels.iter().map(level).collect();
    same_text &= stored.next().is_none();
    let stored = &data[reference.format.clone()];
    let general = stored.is_empty() || stored.eq_ignore_ascii_case(b"General");
    let (format, points) = match kind {
        "multiLvlStr" => (String::new(), levels.iter().map(|level| format!("<{prefix}lvl>{level}</{prefix}lvl>")).collect()),
        // BetterOffice leaves a copy with an extension as it is.
        "str" => (String::new(), format!("{}<{prefix}extLst/>", levels[0])),
        _ => {
            let format = if general { escape(first) } else { String::from_utf8_lossy(stored) };
            (format!("<{prefix}formatCode>{format}</{prefix}formatCode>"), format!("{}<{prefix}extLst/>", levels[0]))
        }
    };
    let same_kind = data[reference.tag.clone()] == *format!("{prefix}{kind}Ref").as_bytes() && (kind != "num" || !general || first == "General");
    let has_gap = cells.levels.iter().any(|cells| cells.last().is_some_and(|(last, _)| *last as usize + 1 > cells.len()));
    let bare = all().all(|cell| match kind {
        "num" => role != Role::Labels || own_format(cell).is_none(),
        _ => !is_number(cell) || shown(cell) == kept(&cell.value),
    });
    Copy {
        kind,
        text: format!("<{prefix}{kind}Cache>{format}<{prefix}ptCount val=\"{}\"/>{points}</{prefix}{kind}Cache>", cells.count),
        in_file: same_kind && same_text,
        from_cells: same_kind && !cells.hidden && bare && !reference.values.is_empty(),
        refused: kind == "multiLvlStr" || has_gap || (kind == "num" && !all().all(is_number)),
    }
}

// Excel writes more digits.
fn alike(stored: &[u8], text: &str) -> bool {
    let number = |text: &str| text.parse::<f64>().ok();
    let stored = String::from_utf8_lossy(stored);
    unescape(&stored).is_ok_and(|stored| stored == text) || number(&stored).zip(number(text)).is_some_and(|(a, b)| (a - b).abs() <= b.abs() * 1e-9)
}

/// The cells of a reference.
struct Cells<'a> {
    /// How many there are, without the hidden ones.
    count: usize,
    hidden: bool,
    /// Those with a value, each with its place. Several columns beside each other are the levels of categories. The first
    /// one here is the one next to the axis, the last column.
    levels: Vec<Vec<(u32, &'a Cell)>>,
}

/// The cells at `Sheet!A1:A3`, one row or one column or the levels of categories. None if all of them are empty.
fn filled<'a>(workbook: &'a Workbook, address: &str, visible_only: bool) -> Option<Cells<'a>> {
    let (_, sheet, CellRange { start, end }) = recalculate::place(workbook.model(), address).ok()?;
    let (rows, columns) = (end.row - start.row + 1, end.col - start.col + 1);
    let (length, depth) = (rows.max(columns), rows.min(columns));
    if depth > MAX_LEVELS || length > MAX_POINTS {
        return None;
    }
    let at = |index, level| match rows >= columns {
        true => CellRef::new(start.row + index, start.col + level),
        false => CellRef::new(start.row + level, start.col + index),
    };
    let has_value = |at| sheet.cell(at).filter(|cell| cell.value != CellValue::Empty);
    if (0..depth).all(|level| (0..length).all(|index| has_value(at(index, level)).is_none())) {
        return None;
    }
    let shows = |at: CellRef| !visible_only || !(sheet.row_hidden(at.row) || sheet.col_hidden(at.col));
    let places: Vec<u32> = (0..length).filter(|index| (0..depth).any(|level| shows(at(*index, level)))).collect();
    let level = |level| {
        let mut hidden = None;
        let cells = (0..length).filter_map(|index| {
            let at = at(index, level);
            let cell = has_value(at);
            if shows(at) {
                // The name of a group whose first row is hidden holds for the next one.
                let cell = cell.or(hidden.take().filter(|_| level + 1 < depth))?;
                return Some((places.binary_search(&index).ok()? as u32, cell));
            }
            hidden = cell.or(hidden);
            None
        });
        cells.collect()
    };
    Some(Cells { count: places.len(), hidden: places.len() < length as usize, levels: (0..depth).rev().map(level).collect() })
}

/// As many as BetterOffice draws.
const MAX_LEVELS: u32 = 8;
/// As many as BetterOffice takes from a file.
const MAX_POINTS: u32 = 65_536;

/// What Excel keeps for a cell among numbers. A text counts as 0.
fn kept(value: &CellValue) -> String {
    match value {
        CellValue::Number { value } => value.to_string(),
        CellValue::Error { value } => value.as_str().to_owned(),
        _ => "0".to_owned(),
    }
}

fn format_code<'a>(workbook: &'a Workbook, cell: &Cell) -> &'a str {
    match workbook.model().styles.format_code_for(cell.style.unwrap_or(0)) {
        FormatCode::Custom(code) => code,
        FormatCode::Builtin(id) => builtin_format_code(id).unwrap_or("General"),
    }
}
