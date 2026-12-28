//! Grow the exact containing table/filter before the edit. BetterOffice writes
//! new cells outside the original range but leaves both references unchanged.
use crate::{Batch, serial, shows_dates};
use anyhow::{Context, Result, anyhow, bail, ensure};
use betteroffice_xlsx::{
    Cell, CellRange, CellRef, CellValue, DefinedName, SheetId, Workbook, WorkbookModel,
};
use ooxml_opc::{rezip_parts_preserving, unzip_parts};
use quick_xml::{
    Reader,
    events::{BytesStart, Event},
    name::LocalName,
};
use std::collections::BTreeMap;

const SIGNED: &str = "Refused: This workbook has a digital signature or macros, which the app can't keep. \
    Save a copy without them in Excel";

fn unpack(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>> {
    let mut parts = unzip_parts(bytes).map_err(|e| anyhow!(e))?;
    // The XML reader skips a byte order mark without counting it, so the places it gives would be off.
    for (_, data) in (parts.iter_mut()).filter(|(part, _)| part.ends_with(".xml")) {
        if data.starts_with("\u{feff}".as_bytes()) {
            data.drain(.."\u{feff}".len());
        }
    }
    Ok(parts)
}

// Only extend existing tables, filters and rules downwards. Date cells with a new
// format go back into the worksheet alongside the unchanged formula cells.
pub fn prepare(
    file: &[u8],
    batch: &Batch,
    book: &Workbook,
    expected: &mut WorkbookModel,
    preserved: &mut Cells,
) -> Result<Vec<u8>> {
    let (id, sheet) = book
        .model()
        .sheet_by_name(&batch.sheet)
        .context("Missing sheet")?;
    let columns = (batch.own.iter())
        .map(|cell| {
            CellRef::parse_a1(cell)
                .ok()
                .map(|at| at.col)
                .context("Invalid heading address")
        })
        .collect::<Result<Vec<_>>>()?;
    let changes = batch
        .changes
        .iter()
        .map(crate::Change::at)
        .collect::<Result<Vec<_>>>()?;
    let last = changes
        .iter()
        .map(|at| at.row)
        .max()
        .context("Missing changes")?;
    let prior = last
        .checked_sub(batch.append)
        .context("Missing prior row")?;
    let blank = |cell: &Cell| match &cell.value {
        CellValue::Empty => cell.formula.is_none(),
        CellValue::Text { value } => cell.formula.is_none() && value.trim().is_empty(),
        _ => false,
    };
    let headed = |&col: &u32| {
        sheet
            .cell(CellRef::new(batch.header.saturating_sub(1), col))
            .is_some_and(|cell| !blank(cell))
    };
    for (&at, change) in changes.iter().zip(&batch.changes) {
        // The plain template also has a project title above the headings.
        if batch.sheet == "Q&A"
            && batch.header == 5
            && change.cell == "E3"
            && change.before == "Project []"
        {
            continue;
        }
        let mapped = columns.is_empty() && batch.append == 0 || columns.contains(&at.col);
        if at.row < batch.header || !mapped || !headed(&at.col) {
            refuse!(
                "{}!{} is outside the log's existing columns or data rows. Check the columns in Project Settings",
                batch.sheet,
                change.cell
            );
        }
        if at.row > prior && change.before != "" {
            refuse!(
                "{}!{} already has content. Make room for the new questions in Excel",
                batch.sheet,
                change.cell
            );
        }
    }
    // A table or filter separated from the log by other content stays as it is.
    let missing = |range: CellRange| {
        let next = CellRange::new(range.start, CellRef::new(last, range.end.col));
        let new = |&at: &CellRef| at.row > prior && next.contains(at);
        let other = |(at, cell): (CellRef, &Cell)| {
            (range.end.row + 1..=prior).contains(&at.row)
                && next.contains(at)
                && cell.formula.is_none()
                && !blank(cell)
        };
        if range.end.row + 1 >= batch.header
            && range.end.row < last
            && changes.iter().any(new)
            && !sheet.iter_cells().any(other)
        {
            last - range.end.row
        } else {
            0
        }
    };
    let mut parts = unpack(file)?;
    let part = crate::part(book, id.0)?;
    let taken = preserved.entry(part.clone()).or_default();
    let cells = &mut expected.sheets[id.0 as usize];
    let tables = || book.model().tables.iter().filter(|t| t.sheet == id);
    for table in expected.tables.iter_mut().filter(|t| t.sheet == id) {
        let range = table.range;
        let touched = |&at: &CellRef| at.row > prior && range.contains(at);
        if let Some((total, _)) = table.totals_range() {
            let own = columns
                .iter()
                .any(|col| (range.start.col..=range.end.col).contains(col));
            if changes
                .iter()
                .any(|&at| at.row >= total && range.contains(at))
                || batch.append > 0 && own && total + 1 > batch.header && last >= total
            {
                refuse!(
                    "{}!{} has a totals row at row {}. Insert blank rows above it in Excel",
                    batch.sheet,
                    range.to_a1(),
                    total + 1
                );
            }
        }
        let by = missing(range);
        if by == 0 && !changes.iter().any(touched) {
            continue;
        }
        if by > 0 {
            let path = CellRange::new(
                CellRef::new(range.end.row + 1, range.start.col),
                CellRef::new(last, range.end.col),
            );
            if let Some((at, _)) = sheet.cells_in_range(path).find(|(at, cell)| {
                !columns.contains(&at.col) && cell.formula.is_none() && !blank(cell)
            }) {
                refuse!(
                    "{}!{} has content below the table. Insert blank rows above it in Excel",
                    batch.sheet,
                    at.to_a1()
                );
            }
            let links = sheet.hyperlinks.iter().map(|link| &link.range);
            let other = tables().map(|t| &t.range);
            if let Some(block) = sheet
                .merges
                .iter()
                .chain(links)
                .chain(other)
                .find(|r| r.overlaps(&path))
            {
                refuse!(
                    "{}!{} contains a merge, link or table. Make room above it in Excel",
                    batch.sheet,
                    block.to_a1()
                );
            }
        }
        let xml = table_part(&mut parts, &table.name)?;
        // Excel marks an emptied table until it has a row.
        let text = std::str::from_utf8(xml)?.replace(" insertRow=\"1\"", "");
        *xml = lengthen(&text, by)?.into_bytes();
        table.range.end.row += by;
    }
    // A date takes the number format of the nearest question above that shows one, or else below, and only that: colours
    // and borders often mark answered questions.
    for change in &batch.changes {
        let (at, days) = (change.at()?, change.value["days"].as_i64());
        let Some(days) = days.filter(|_| !shows_dates(&expected.styles, cells, at)) else {
            continue;
        };
        let above = (batch.header..at.row)
            .rev()
            .map(|row| CellRef::new(row, at.col));
        let below = (cells.iter_cells())
            .map(|(cell, _)| cell)
            .filter(|cell| cell.col == at.col && cell.row > at.row);
        let near = (above.chain(below)).find(|&at| shows_dates(&expected.styles, cells, at));
        let Some(near) = near else {
            continue;
        };
        let styles = &mut expected.styles.cell_xfs;
        let [own, dated] = [at, near].map(|at| cells.effective_style(at).unwrap_or(0));
        let mut format = styles[own as usize].clone();
        format.num_fmt_id = styles[dated as usize].num_fmt_id;
        let equal = styles.iter().position(|other| *other == format);
        let style = equal.unwrap_or(styles.len()) as u32;
        if equal.is_none() {
            let (_, xml) = (parts.iter_mut())
                .find(|(key, _)| key.ends_with("/styles.xml"))
                .context("Missing styles")?;
            let number = format.num_fmt_id.context("Missing number format")?;
            *xml = add_format(std::str::from_utf8(xml)?, own, number)?.into_bytes();
            styles.push(format);
        }
        let mut cell = cells.cell(at).cloned().unwrap_or_default();
        cell.style = Some(style);
        cells.set_cell(at, cell);
        let (a1, value) = (at.to_a1(), serial(expected.date_system, days)?);
        let xml = format!("<c r=\"{a1}\" s=\"{style}\"><v>{value}</v></c>");
        taken.insert(a1, xml);
    }
    if batch.append > 0 {
        let asked = (batch.asked.iter().map(|row| row - 1)).filter(|&row| row <= prior);
        let asked = asked.collect::<Vec<_>>();
        let above = asked.iter().rev().nth(1).copied();
        let end = asked.last().copied().unwrap_or(prior + 1);
        // The log's columns: from the first to the last heading that the app knows, and the headings next to them.
        let from = *columns.iter().min().context("Missing headings")?;
        let to = *columns.iter().max().unwrap_or(&from);
        let new = CellRange::new(
            CellRef::new(
                prior + 1,
                (0..from).rev().take_while(headed).last().unwrap_or(from),
            ),
            CellRef::new(last, (to + 1..).take_while(headed).last().unwrap_or(to)),
        );
        let longer =
            |areas: &str, others: &[CellRange]| lengthen_areas(areas, (above, end), new, others);
        let (_, xml) = (parts.iter_mut())
            .find(|(key, _)| *key == part)
            .context("Missing worksheet")?;
        *xml = lengthen_rules(std::str::from_utf8(xml)?, longer)?.into_bytes();
        for rule in &mut cells.conditional_formats {
            rule.sqref = longer(&rule.sqref, &[]);
        }
    }
    if let Some(filter) = &mut cells.auto_filter
        && let by = missing(filter.range)
        && by > 0
    {
        let (_, xml) = (parts.iter_mut())
            .find(|(key, _)| *key == part)
            .context("Missing worksheet")?;
        *xml = lengthen(std::str::from_utf8(xml)?, by)?.into_bytes();
        let end = filter.range.end.row;
        filter.range.end.row += by;
        if let Some(raw) = &mut filter.raw_xml {
            *raw = lengthen(raw, by)?;
        }
        let (_, xml) = (parts.iter_mut())
            .find(|(key, _)| key == "xl/workbook.xml")
            .context("Missing workbook")?;
        let names = &mut expected.defined_names;
        lengthen_filter_name(xml, names, id, end, by)?;
    }
    rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))
}

// Adds a copy of a cell format with another number format.
fn add_format(xml: &str, own: u32, number: u16) -> Result<String> {
    let mut reader = Reader::from_str(xml);
    let (mut list, mut count, mut copy) = (None, 0, String::new());
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event()?;
        let end = reader.buffer_position() as usize;
        match &event {
            Event::Eof => bail!("Unclear styles"),
            Event::Start(node) if node.local_name().as_ref() == b"cellXfs" => list = Some(start),
            Event::End(node) if node.local_name().as_ref() == b"cellXfs" => {
                let list = list.context("Unclear styles")?;
                let formats = xml[list..start].replacen(
                    &format!("count=\"{count}\""),
                    &format!("count=\"{}\"", count + 1),
                    1,
                );
                return Ok([&xml[..list], &formats, &copy, &xml[start..]].concat());
            }
            Event::Start(node) | Event::Empty(node)
                if list.is_some() && node.local_name().as_ref() == b"xf" =>
            {
                if count == own {
                    let mut tag = node.to_owned().clear_attributes().to_owned();
                    tag.extend_attributes((node.attributes().flatten()).filter(|attribute| {
                        !matches!(attribute.key.as_ref(), b"numFmtId" | b"applyNumberFormat")
                    }));
                    tag.push_attribute(("numFmtId", number.to_string().as_str()));
                    tag.push_attribute(("applyNumberFormat", "1"));
                    let mut close = "/>";
                    if let Event::Start(_) = event {
                        reader.read_to_end(node.name())?;
                        close = ">";
                    }
                    let rest = &xml[end..reader.buffer_position() as usize];
                    copy = format!("<{}{close}{rest}", std::str::from_utf8(&tag)?);
                }
                count += 1;
            }
            _ => {}
        }
    }
}

// Keep Excel's internal filter range in sync. Never extend user names or print areas.
fn lengthen_filter_name(
    xml: &mut Vec<u8>,
    names: &mut [DefinedName],
    sheet: SheetId,
    end: u32,
    by: u32,
) -> Result<()> {
    let kind = "_xlnm._FilterDatabase";
    let text = std::str::from_utf8(xml)?;
    let Some(name) =
        (names.iter_mut()).find(|name| name.local_sheet == Some(sheet) && name.name == kind)
    else {
        return Ok(());
    };
    let before = name
        .formula
        .rsplit('!')
        .next()
        .unwrap_or_default()
        .to_owned();
    let mut range = match CellRange::parse_a1(&before) {
        Ok(range) if range.end.row == end => range,
        _ => return Ok(()),
    };
    range.end.row += by;
    // Another app can have left out this name in the file, or saved an older range.
    let owner = format!(" localSheetId=\"{}\"", sheet.0);
    let place = text.match_indices("definedName ").find_map(|(start, _)| {
        let node = &text[start..start + text[start..].find('<')?];
        (node.contains(&format!(" name=\"{kind}\"")) && node.contains(&owner))
            .then(|| node.strip_suffix(&before))?
            .map(|rest| start + rest.len())
    });
    if let Some(place) = place {
        name.formula.truncate(name.formula.len() - before.len());
        name.formula += &range.to_a1();
        xml.splice(place..place + before.len(), range.to_a1().into_bytes());
    }
    Ok(())
}

// Changes the areas of the dropdowns and colour rules in a sheet's XML. For a dropdown, longer also gets the areas of
// all of them, since a cell can have only one. The kinds that Excel added later list their areas in an element.
fn lengthen_rules(xml: &str, longer: impl Fn(&str, &[CellRange]) -> String) -> Result<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().expand_empty_elements = true;
    let kind = |name: LocalName| match name.as_ref() {
        b"dataValidation" => Some(true),
        b"conditionalFormatting" => Some(false),
        _ => None,
    };
    let mut lists = Vec::new();
    let mut inside = None;
    loop {
        match reader.read_event()? {
            Event::Eof => break,
            Event::End(node) if kind(node.local_name()).is_some() => inside = None,
            Event::Start(node) => {
                if let Some(dropdown) = kind(node.local_name()) {
                    inside = Some(dropdown);
                    if let Some(areas) = node.try_get_attribute("sqref")? {
                        // The reader gives the piece of this XML itself.
                        let from = areas.value.as_ptr() as usize - xml.as_ptr() as usize;
                        lists.push((dropdown, from..from + areas.value.len()));
                    }
                }
                if let Some(dropdown) = inside.filter(|_| node.local_name().as_ref() == b"sqref") {
                    let from = reader.buffer_position() as usize;
                    let to = from + reader.read_text(node.name())?.len();
                    lists.push((dropdown, from..to));
                }
            }
            _ => {}
        }
    }
    let dropdowns = (lists.iter().filter(|(dropdown, _)| *dropdown))
        .flat_map(|(_, place)| xml[place.clone()].split(' '))
        .filter_map(|area| CellRange::parse_a1(area).ok())
        .collect::<Vec<_>>();
    let mut next = String::new();
    let mut copied = 0;
    for (dropdown, place) in lists {
        let others = if dropdown { &dropdowns[..] } else { &[] };
        next += &xml[copied..place.start];
        next += &longer(&xml[place.clone()], others);
        copied = place.end;
    }
    Ok(next + &xml[copied..])
}

// Areas that end at the last question, or between it and the last new row, go on to that row, except where they or these
// others are already. One that starts at the last question is only for that question, unless the one above has it too or
// there is none.
pub fn lengthen_areas(
    sqref: &str,
    (above, last): (Option<u32>, u32),
    new: CellRange,
    others: &[CellRange],
) -> String {
    let areas = (sqref.split(' '))
        .map(|area| (area, CellRange::parse_a1(area).ok()))
        .collect::<Vec<_>>();
    let ranges = (areas.iter().filter_map(|&(_, range)| range)).collect::<Vec<_>>();
    let goes_on = |range: &CellRange| {
        let shared = |row| {
            let [from, to] = [row, last - 1].map(|row| CellRef::new(row, range.start.col));
            (ranges.iter()).any(|range| range.overlaps(&CellRange::new(from, to)))
        };
        range.start.row <= last
            && (last..new.end.row).contains(&range.end.row)
            && above.is_none_or(shared)
            && range.start.col <= new.end.col
            && new.start.col <= range.end.col
    };
    (areas.iter())
        .map(|&(area, range)| {
            let Some(range) = range.filter(goes_on) else {
                return area.into();
            };
            let mut next = vec![range];
            for row in new.start.row.max(range.end.row + 1)..=new.end.row {
                let cells = (range.start.col..=range.end.col)
                    .map(|col| CellRef::new(row, col))
                    .filter(|&at| !(ranges.iter().chain(others)).any(|range| range.contains(at)))
                    .collect::<Vec<_>>();
                for cells in cells.chunk_by(|left, right| left.col + 1 == right.col) {
                    let (from, to) = (cells[0], cells[cells.len() - 1]);
                    let own = (row, from.col, to.col);
                    let mut above = next.iter_mut();
                    match above.find(|area| (area.end.row + 1, area.start.col, area.end.col) == own)
                    {
                        Some(area) => area.end = to,
                        None => next.push(CellRange::new(from, to)),
                    }
                }
            }
            let next = next.iter().map(CellRange::to_a1).collect::<Vec<_>>();
            next.join(" ")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn table_part<'a>(parts: &'a mut [(String, Vec<u8>)], name: &str) -> Result<&'a mut Vec<u8>> {
    let name = format!("displayName=\"{name}\"");
    (parts.iter_mut())
        .find(|(key, xml)| {
            key.starts_with("xl/tables/") && String::from_utf8_lossy(xml).contains(&name)
        })
        .map(|(_, xml)| xml)
        .context("Missing table source")
}

// Lengthens the table or filter in this XML, and the filter inside a table.
fn lengthen(xml: &str, by: u32) -> Result<String> {
    let mut reader = Reader::from_str(xml);
    let mut next = String::new();
    let mut copied = 0;
    let mut depth = 0;
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event()?;
        match &event {
            Event::Start(_) => depth += 1,
            Event::End(_) => depth -= 1,
            _ => {}
        }
        match event {
            Event::Eof => break,
            // A custom view has its own filter further down.
            Event::Start(node) | Event::Empty(node)
                if depth <= 2 && matches!(node.local_name().as_ref(), b"table" | b"autoFilter") =>
            {
                let tag = &xml[start..];
                let from = start + tag.find(" ref=\"").context("Unclear table or filter")? + 6;
                let to = from + xml[from..].find('"').context("Unclear table or filter")?;
                let mut range = CellRange::parse_a1(&xml[from..to])
                    .ok()
                    .context("Unclear table or filter")?;
                range.end.row += by;
                next += &xml[copied..from];
                next += &range.to_a1();
                copied = to;
            }
            _ => {}
        }
    }
    Ok(next + &xml[copied..])
}

// Reuse only changed worksheets. Preserve unrelated package parts byte-for-byte.
// Model equality after reopening also covers formulas, styles and hidden sheets.
pub fn preserve(source: &[u8], saved: Vec<u8>) -> Result<Vec<u8>> {
    let mut original = unpack(source)?;
    let mut updates = BTreeMap::from_iter(unpack(&saved)?);
    for (key, data) in &mut original {
        ensure!(
            !key.starts_with("_xmlsignatures/") && !key.ends_with("vbaProject.bin"),
            SIGNED
        );
        if !key.starts_with("xl/worksheets/") || !key.ends_with(".xml") {
            continue;
        }
        // The library declares the namespace of its new cells at every save. Twice would make the file invalid.
        let namespace = r#" xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main""#;
        let next = String::from_utf8(updates.remove(key).context("Lost worksheet")?)?
            .replace(&namespace.repeat(2), namespace)
            .into_bytes();
        if *data == next {
            continue;
        }
        ensure!(
            metadata(data)? == metadata(&next)?,
            "Worksheet metadata changed"
        );
        *data = next;
    }
    rezip_parts_preserving(&original, source).map_err(|e| anyhow!(e))
}

// The characters that XML can't hold. Excel has codes for them, such as _x000B_.
pub fn needs_code(c: char) -> bool {
    matches!(c, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}')
}

// The library also opens a file with broken XML, which Excel would refuse or repair.
pub fn check_xml(source: &[u8], saved: &[u8]) -> Result<()> {
    let source = BTreeMap::from_iter(unpack(source)?);
    for (part, data) in unpack(saved)? {
        if source.get(&part) == Some(&data) {
            continue;
        }
        let text = std::str::from_utf8(&data)?;
        ensure!(!text.contains(needs_code), "{part} has a broken character");
        let mut reader = Reader::from_str(text);
        reader.config_mut().expand_empty_elements = true;
        let (mut open, mut roots) = (0, 0);
        loop {
            // This also fails on an end tag that doesn't match.
            match reader.read_event()? {
                Event::Eof => break,
                Event::End(_) => open -= 1,
                Event::Start(node) => {
                    roots += u32::from(open == 0);
                    open += 1;
                    // The reader takes a tag that starts inside another one for a part of its name.
                    ensure!(!node.contains(&b'<'), "{part} has a broken tag");
                    node.attributes().collect::<Result<Vec<_>, _>>()?;
                }
                Event::Text(text) if open == 0 => {
                    ensure!(
                        text.trim_ascii().is_empty(),
                        "{part} has text outside its tags"
                    );
                }
                _ => {}
            }
        }
        ensure!(open == 0 && roots == 1, "{part} is incomplete");
    }
    Ok(())
}

// The XML of a worksheet's cells, by worksheet and address.
pub type Cells = BTreeMap<String, BTreeMap<String, String>>;

// Excel calculates every formula when it opens the file. Until then each keeps the result it saved, so take the formula
// cells out before the edit, and put them back as they were at the end.
pub fn take_out(file: &[u8]) -> Result<(Vec<u8>, Cells)> {
    let mut parts = unpack(file)?;
    let mut taken = Cells::new();
    replace_cells(&mut parts, |part, at, cell| {
        let mut tags = cell
            .split('<')
            .filter_map(|tag| tag.split([' ', '\t', '\r', '\n', '/', '>']).next());
        tags.find(|&tag| tag == "f" || tag.ends_with(":f"))?;
        (taken.entry(part.into()).or_default()).insert(at.into(), cell.into());
        Some(format!("<c r=\"{at}\"><v>0</v></c>"))
    })?;
    if !taken.is_empty() {
        let (_, data) = (parts.iter_mut())
            .find(|(key, _)| key == "xl/workbook.xml")
            .context("Missing workbook")?;
        calculate_on_load(data)?;
    }
    let file = rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))?;
    Ok((file, taken))
}

pub fn put_back(file: &[u8], mut taken: Cells) -> Result<Vec<u8>> {
    let mut parts = unpack(file)?;
    replace_cells(&mut parts, |part, at, _| taken.get_mut(part)?.remove(at))?;
    ensure!(taken.values().all(BTreeMap::is_empty), "Lost formula");
    rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))
}

fn replace_cells(
    parts: &mut [(String, Vec<u8>)],
    mut replace: impl FnMut(&str, &str, &str) -> Option<String>,
) -> Result<()> {
    for (part, data) in parts {
        if !part.starts_with("xl/worksheets/") || !part.ends_with(".xml") {
            continue;
        }
        let mut reader = Reader::from_reader(data.as_slice());
        let mut next = Vec::new();
        let mut copied = 0;
        loop {
            let start = reader.buffer_position() as usize;
            let (node, open) = match reader.read_event()? {
                Event::Eof => break,
                Event::Start(node) => (node, true),
                Event::Empty(node) => (node, false),
                _ => continue,
            };
            if node.local_name().as_ref() != b"c" {
                continue;
            }
            let at = node.try_get_attribute("r")?.map(|at| at.value);
            let at = std::str::from_utf8(at.as_deref().unwrap_or_default())?;
            if open {
                reader.read_to_end(node.name())?;
            }
            let end = reader.buffer_position() as usize;
            if let Some(cell) = replace(part, at, std::str::from_utf8(&data[start..end])?) {
                next.extend_from_slice(&data[copied..start]);
                next.extend_from_slice(cell.as_bytes());
                copied = end;
            }
        }
        next.extend_from_slice(&data[copied..]);
        *data = next;
    }
    Ok(())
}

fn calculate_on_load(workbook: &mut Vec<u8>) -> Result<()> {
    let mut reader = Reader::from_reader(workbook.as_slice());
    while !matches!(reader.read_event()?, Event::Start(_) | Event::Eof) {}
    // Without a calcPr, it goes after the last of the elements that come before it.
    let mut place = None;
    loop {
        let start = reader.buffer_position() as usize;
        let node = match reader.read_event()? {
            Event::Start(node) => {
                reader.read_to_end(node.name())?;
                node
            }
            Event::Empty(node) => node,
            Event::End(_) | Event::Eof => break,
            _ => continue,
        };
        let end = reader.buffer_position() as usize;
        match node.local_name().as_ref() {
            b"calcPr" => {
                place = Some((start..end, node));
                break;
            }
            b"sheets" | b"functionGroups" | b"externalReferences" | b"definedNames" => {
                let name = std::str::from_utf8(node.name().into_inner())?;
                let prefix = name.rfind(':').map_or("", |i| &name[..=i]);
                place = Some((end..end, BytesStart::new(format!("{prefix}calcPr"))));
            }
            _ => {}
        }
    }
    let (range, node) = place.context("Missing sheets")?;
    let mut next = node.clone();
    next.clear_attributes();
    for attribute in node.attributes() {
        let attribute = attribute?;
        if attribute.key.as_ref() != b"fullCalcOnLoad" {
            next.push_attribute(attribute);
        }
    }
    next.push_attribute(("fullCalcOnLoad", "1"));
    let mut writer = quick_xml::Writer::new(Vec::new());
    writer.write_event(Event::Empty(next))?;
    workbook.splice(range, writer.into_inner());
    Ok(())
}

fn metadata(data: &[u8]) -> Result<Vec<u8>> {
    let mut reader = Reader::from_reader(data);
    let mut result = Vec::new();
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::Empty(node)
                if matches!(node.local_name().as_ref(), b"dimension" | b"sheetData") =>
            {
                continue;
            }
            Event::Start(node) if node.local_name().as_ref() == b"sheetData" => {
                reader.read_to_end(node.name())?;
                continue;
            }
            _ => result.extend_from_slice(&data[start..reader.buffer_position() as usize]),
        }
    }
    Ok(result)
}

// Keep all unedited XML and the shared string table. Updating a shared string
// in place would change every cell that uses the same index.
pub fn replace_text(
    source: &[u8],
    sheet: &str,
    texts: BTreeMap<(u32, u32), &str>,
) -> Result<Vec<u8>> {
    let mut parts = unpack(source)?;
    ensure!(parts.iter().all(|(key, _)| !key.starts_with("_xmlsignatures/")
        && !key.ends_with("vbaProject.bin")), SIGNED);
    let (_, data) = parts
        .iter_mut()
        .find(|(key, _)| key == sheet)
        .context("Missing worksheet")?;
    patch_sheet(data, texts)?;
    rezip_parts_preserving(&parts, source).map_err(|e| anyhow!(e))
}

fn patch_sheet(data: &mut Vec<u8>, mut targets: BTreeMap<(u32, u32), &str>) -> Result<()> {
    let mut reader = Reader::from_reader(data.as_slice());
    let mut patches = Vec::new();
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::End(node) if node.local_name().as_ref() == b"sheetData" => break,
            Event::Start(node) if node.local_name().as_ref() == b"c" => {
                let address = node
                    .try_get_attribute("r")?
                    .context("Missing cell reference")?;
                let address = CellRef::parse_a1(std::str::from_utf8(&address.value)?)
                    .ok()
                    .context("Invalid source address")?;
                let Some(text) = targets.remove(&(address.row, address.col)) else {
                    reader.read_to_end(node.name())?;
                    continue;
                };
                let kind = node.try_get_attribute("t")?.context("Missing text type")?;
                let text = quick_xml::escape::escape(text).replace('\r', "&#13;");
                let child = match kind.value.as_ref() {
                    b"s" | b"str" => b"v".as_slice(),
                    b"inlineStr" => b"is".as_slice(),
                    _ => anyhow::bail!("Unsupported text type"),
                };
                let name = std::str::from_utf8(node.name().into_inner())?;
                let prefix = name.strip_suffix('c').unwrap_or_default();
                let mut next = BytesStart::new(name);
                for attr in node.attributes() {
                    let attr = attr?;
                    if attr.key.as_ref() != b"t" {
                        next.push_attribute(attr);
                    }
                }
                next.push_attribute(("t", "inlineStr"));
                ensure!(
                    matches!(reader.read_event()?, Event::Start(node) if node.local_name().as_ref() == child),
                    "Unsupported text cell contents"
                );
                reader.read_to_end(quick_xml::name::QName(&[prefix.as_bytes(), child].concat()))?;
                ensure!(
                    matches!(reader.read_event()?, Event::End(end) if end.name() == node.name()),
                    "Unsupported text cell contents"
                );
                let mut writer = quick_xml::Writer::new(Vec::new());
                writer.write_event(Event::Start(next))?;
                writer.get_mut().extend_from_slice(
                    format!(
                        "<{prefix}is><{prefix}t xml:space=\"preserve\">{text}</{prefix}t></{prefix}is></{name}>"
                    )
                    .as_bytes(),
                );
                patches.push((
                    start..reader.buffer_position() as usize,
                    writer.into_inner(),
                ));
            }
            _ => {}
        }
    }
    ensure!(targets.is_empty(), "Missing source text cell");
    for (range, replacement) in patches.into_iter().rev() {
        data.splice(range, replacement);
    }
    Ok(())
}
