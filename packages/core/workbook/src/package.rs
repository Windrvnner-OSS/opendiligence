//! Grow the exact containing table/filter before the edit. BetterOffice writes
//! new cells outside the original range but leaves both references unchanged.
use crate::Batch;
use anyhow::{Context, Error, Result, anyhow, ensure};
use betteroffice_xlsx::{CellRange, CellRef, CellValue, Workbook, WorkbookModel};
use ooxml_opc::{rezip_parts_preserving, unzip_parts_with_limits};
use quick_xml::{
    Reader,
    events::{BytesStart, Event},
};
use std::collections::BTreeMap;

const SIGNED: &str = "Refused: This workbook has a digital signature or macros, which the app can't keep. \
    Save a copy without them in Excel";

fn unpack(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>> {
    unzip_parts_with_limits(bytes, 64 << 20).map_err(|e| anyhow!(e))
}

// Excel names a table's new column itself, so extending the table alone doesn't make room for a heading.
pub fn outside(batch: &Batch, at: CellRef) -> Error {
    let fix = if at.row + 1 == batch.header {
        "Add this heading in Excel, inside the table or filter, then check the columns in Project Settings"
    } else {
        "Extend it in Excel first"
    };
    anyhow!(
        "Refused: {}!{} is outside the log's table or filter. {fix}",
        batch.sheet,
        at.to_a1()
    )
}

pub fn grow(
    bytes: &[u8],
    batch: &Batch,
    book: &Workbook,
    expected: &mut WorkbookModel,
) -> Result<Option<Vec<u8>>> {
    let (id, sheet) = book
        .model()
        .sheet_by_name(&batch.sheet)
        .context("Missing sheet")?;
    let last = batch
        .changes
        .iter()
        .map(|c| CellRef::parse_a1(&c.cell))
        .collect::<Result<Vec<_>, _>>()
        .ok()
        .context("Invalid address")?
        .into_iter()
        .map(|at| at.row)
        .max()
        .context("Missing append row")?;
    let prior = last
        .checked_sub(batch.append)
        .context("Missing prior row")?;
    // A formula filled down below the list shows nothing until its row has a question.
    let nothing = CellValue::Text {
        value: String::new(),
    };
    if let Some((at, _)) = sheet.iter_cells().find(|(at, cell)| {
        at.row > prior
            && cell.value != CellValue::Empty
            && (cell.formula.is_none() || cell.value != nothing)
    }) {
        refuse!(
            "{}!{} has content below the last question. Unhide it if it is hidden, then move or delete it in Excel",
            batch.sheet,
            at.to_a1()
        );
    }
    let extend = |range: CellRange| -> Result<CellRange> {
        if range.start.row + 1 != batch.header || range.end.row != prior {
            refuse!(
                "The table or filter in {}!{} must run from the headings in row {} to the last question in row {}. \
                 Change its range or remove it in Excel, or move it to another sheet if it isn't part of the log",
                batch.sheet,
                range.to_a1(),
                batch.header,
                prior + 1
            );
        }
        let mut next = range;
        next.end.row = last;
        for change in &batch.changes {
            let at = CellRef::parse_a1(&change.cell)
                .ok()
                .context("Invalid address")?;
            if !next.contains(at) {
                return Err(outside(batch, at));
            }
        }
        Ok(next)
    };
    if sheet.auto_filter.is_none() && !expected.tables.iter().any(|t| t.sheet == id) {
        return Ok(None);
    }
    let mut parts = unpack(bytes)?;
    for table in expected.tables.iter_mut().filter(|t| t.sheet == id) {
        let place = format!("{}!{}", batch.sheet, table.range.to_a1());
        if table.totals_rows > 0 || table.header_rows != 1 {
            refuse!(
                "The table in {place} has a totals row or no header row. Change that in Excel, under Table Design"
            );
        }
        let next = extend(table.range)?;
        let mut found = false;
        for (key, data) in &mut parts {
            if !key.starts_with("xl/tables/") || !key.ends_with(".xml") {
                continue;
            }
            let text = std::str::from_utf8(data)?;
            if !text.contains(&format!("displayName=\"{}\"", table.name)) {
                continue;
            }
            ensure!(!found, "Unsupported table");
            if text.contains("calculatedColumnFormula") {
                refuse!(
                    "The table in {place} has a column that Excel fills with a formula, which the app can't extend. \
                     Convert the table to a range in Excel, under Table Design"
                );
            }
            update_ref(data, table.range, next, true)?;
            found = true;
        }
        ensure!(found, "Missing table source");
        table.range = next;
    }
    if let Some(filter) = &mut expected.sheets[id.0 as usize].auto_filter {
        let unclear = format!(
            "Refused: The filter in {}!{} is sorted, or another app saved it. Turn the filter off and on again in Excel",
            batch.sheet,
            filter.range.to_a1()
        );
        ensure!(!filter.has_sort_state && filter.source_count == 1, unclear);
        let next = extend(filter.range)?;
        let view = book
            .export_structured(&Default::default())?
            .ok()
            .context("Missing sheet source")?
            .content;
        let part = view
            .sheets
            .iter()
            .find_map(|s| match &s.anchor {
                betteroffice_xlsx::XlsxAnchor::Sheet { sheet } if sheet.index == id.0 => {
                    s.source.as_ref()
                }
                _ => None,
            })
            .context("Missing filter source")?;
        let source = parts
            .iter_mut()
            .find(|(key, _)| key == part.part.trim_start_matches('/'))
            .context("Missing worksheet")?;
        update_ref(&mut source.1, filter.range, next, false)?;
        for name in expected
            .defined_names
            .iter_mut()
            .filter(|n| n.local_sheet == Some(id) && n.name == "_xlnm._FilterDatabase")
        {
            let absolute = |mut r: CellRange| {
                for c in [&mut r.start, &mut r.end] {
                    c.abs_col = true;
                    c.abs_row = true
                }
                r.to_a1()
            };
            let before = absolute(filter.range);
            ensure!(name.formula.ends_with(&before), unclear.clone());
            let xml = parts
                .iter_mut()
                .find(|(key, _)| key == "xl/workbook.xml")
                .context("Missing workbook")?;
            let text = std::str::from_utf8(&xml.1)?;
            let old = format!(
                ">{}<",
                quick_xml::escape::escape(&name.formula).replace("&apos;", "'")
            );
            ensure!(text.matches(&old).count() == 1, unclear.clone());
            xml.1 = text
                .replace(&old, &old.replace(&before, &absolute(next)))
                .into_bytes();
            name.formula = name.formula.replace(&before, &absolute(next));
        }
        if let Some(raw) = &mut filter.raw_xml {
            *raw = raw.replacen(
                &format!("ref=\"{}\"", filter.range.to_a1()),
                &format!("ref=\"{}\"", next.to_a1()),
                1,
            );
        }
        filter.range = next;
    }
    Ok(Some(
        rezip_parts_preserving(&parts, bytes).map_err(|e| anyhow!(e))?,
    ))
}

fn update_ref(data: &mut Vec<u8>, before: CellRange, after: CellRange, table: bool) -> Result<()> {
    let mut reader = Reader::from_reader(data.as_slice());
    let old = format!("ref=\"{}\"", before.to_a1());
    let new = format!("ref=\"{}\"", after.to_a1());
    let mut ranges = Vec::new();
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::Start(node) | Event::Empty(node)
                if matches!(node.local_name().as_ref(), b"table" | b"autoFilter") =>
            {
                let tag = std::str::from_utf8(&data[start..reader.buffer_position() as usize])?;
                let offset = start + tag.find(&old).context("Unclear table or filter")?;
                ranges.push(offset..offset + old.len());
            }
            _ => {}
        }
    }
    ensure!(
        !ranges.is_empty() && ranges.len() <= if table { 2 } else { 1 },
        "Unsupported filters"
    );
    for range in ranges.into_iter().rev() {
        data.splice(range, new.bytes());
    }
    Ok(())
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
        let next = updates.remove(key).context("Lost worksheet")?;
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

// The XML of a worksheet's cells, by worksheet and address.
type Cells = BTreeMap<String, BTreeMap<String, String>>;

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
            match reader.read_event()? {
                Event::Eof => break,
                Event::Start(node) if node.local_name().as_ref() == b"c" => {
                    let at = node.try_get_attribute("r")?.map(|at| at.value);
                    let at = std::str::from_utf8(at.as_deref().unwrap_or_default())?;
                    reader.read_to_end(node.name())?;
                    let end = reader.buffer_position() as usize;
                    if let Some(cell) = replace(part, at, std::str::from_utf8(&data[start..end])?) {
                        next.extend_from_slice(&data[copied..start]);
                        next.extend_from_slice(cell.as_bytes());
                        copied = end;
                    }
                }
                _ => {}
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
    let mut path: Vec<Vec<u8>> = Vec::new();
    let mut patches = Vec::new();
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::Start(node)
                if path == [b"worksheet".as_slice(), b"sheetData", b"row"]
                    && node.name().as_ref() == b"c" =>
            {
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
                let mut next = quick_xml::events::BytesStart::new("c");
                for attr in node.attributes() {
                    let attr = attr?;
                    if attr.key.as_ref() != b"t" {
                        next.push_attribute(attr);
                    }
                }
                next.push_attribute(("t", "inlineStr"));
                ensure!(
                    matches!(reader.read_event()?, Event::Start(node) if node.name().as_ref() == child),
                    "Unsupported text cell contents"
                );
                reader.read_to_end(quick_xml::name::QName(child))?;
                ensure!(
                    matches!(reader.read_event()?, Event::End(node) if node.name().as_ref() == b"c"),
                    "Unsupported text cell contents"
                );
                let mut writer = quick_xml::Writer::new(Vec::new());
                writer.write_event(Event::Start(next))?;
                writer.get_mut().extend_from_slice(
                    format!("<is><t xml:space=\"preserve\">{text}</t></is></c>",).as_bytes(),
                );
                patches.push((
                    start..reader.buffer_position() as usize,
                    writer.into_inner(),
                ));
            }
            Event::Start(node) => path.push(node.name().as_ref().to_vec()),
            Event::End(_) => {
                path.pop();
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
