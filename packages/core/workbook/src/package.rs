//! Grow the exact containing table/filter before calculation. BetterOffice writes
//! new cells outside the original range but leaves both references unchanged.
use crate::Batch;
use anyhow::{Context, Error, Result, anyhow, ensure};
use betteroffice_xlsx::{CellRange, CellRef, CellValue, Workbook, WorkbookModel};
use ooxml_opc::{rezip_parts_preserving, unzip_parts_with_limits};
use quick_xml::{
    Reader,
    escape::unescape,
    events::{BytesStart, Event},
};
use std::collections::{BTreeMap, HashSet};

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
        let mut next = updates.remove(key).context("Lost worksheet")?;
        if *data == next {
            continue;
        }
        // The library drops the mark of an array formula that gets a new result. Put back the original one.
        let rewritten = worksheet_arrays(&next)?;
        for [at, mark, range, text] in worksheet_arrays(data)? {
            let cell = format!("<c r=\"{at}\"");
            if !mark.is_empty() && rewritten.contains(&[at, String::new(), range, text]) {
                next = std::str::from_utf8(&next)?
                    .replacen(&cell, &format!("{cell} cm=\"{mark}\""), 1)
                    .into_bytes();
            }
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

// Leaves only the results of these formulas. Also returns the cells as they were.
pub fn take_out(
    file: &[u8],
    volatile: &BTreeMap<String, HashSet<String>>,
) -> Result<(Vec<u8>, Cells)> {
    let mut taken = Cells::new();
    let file = replace_cells(file, |part, at, cell| {
        if !volatile.get(part).is_some_and(|cells| cells.contains(at)) {
            return None;
        }
        (taken.entry(part.into()).or_default()).insert(at.into(), cell.into());
        let start = cell.find("<f")?;
        let tag = start + cell[start..].find('>')? + 1;
        let end = match cell[..tag].ends_with("/>") {
            true => tag,
            false => tag + cell[tag..].find("</f>")? + 4,
        };
        Some(cell[..start].to_owned() + &cell[end..])
    })?;
    Ok((file, taken))
}

pub fn put_back(file: &[u8], taken: &Cells) -> Result<Vec<u8>> {
    replace_cells(file, |part, at, _| taken.get(part)?.get(at).cloned())
}

fn replace_cells(
    file: &[u8],
    mut replace: impl FnMut(&str, &str, &str) -> Option<String>,
) -> Result<Vec<u8>> {
    let mut parts = unpack(file)?;
    for (part, data) in &mut parts {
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
                    let at = attribute(&node, "r")?;
                    reader.read_to_end(node.name())?;
                    let end = reader.buffer_position() as usize;
                    if let Some(cell) = replace(part, &at, std::str::from_utf8(&data[start..end])?)
                    {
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
    rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))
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

pub fn array_formulas(file: &[u8], part: &str) -> Result<Vec<[String; 4]>> {
    let parts = unpack(file)?;
    let (_, data) = parts
        .iter()
        .find(|(key, _)| key == part)
        .context("Missing worksheet")?;
    worksheet_arrays(data)
}

// The cell, `cm` mark, range and text of each array formula in a worksheet. Without the mark, Excel no longer resizes a
// formula that spills by itself.
fn worksheet_arrays(data: &[u8]) -> Result<Vec<[String; 4]>> {
    let mut reader = Reader::from_reader(data);
    let mut formulas = Vec::new();
    let mut cell = Default::default();
    loop {
        match reader.read_event()? {
            Event::Eof => return Ok(formulas),
            Event::Start(node) if node.local_name().as_ref() == b"c" => {
                cell = (attribute(&node, "r")?, attribute(&node, "cm")?);
            }
            Event::Start(node)
                if node.local_name().as_ref() == b"f" && attribute(&node, "t")? == "array" =>
            {
                let (at, mark) = std::mem::take(&mut cell);
                let text = reader.read_text(node.name())?.decode()?.into_owned();
                formulas.push([at, mark, attribute(&node, "ref")?, unescape(&text)?.into()]);
            }
            _ => {}
        }
    }
}

fn attribute(node: &BytesStart, name: &str) -> Result<String> {
    let found = node.try_get_attribute(name)?;
    Ok(found.map_or(String::new(), |a| String::from_utf8_lossy(&a.value).into()))
}

pub struct TextPatch {
    pub address: CellRef,
    pub text: String,
    pub formula_cache: bool,
}

// Keep all unedited XML and the shared string table. Updating a shared string
// in place would change every cell that uses the same index.
pub fn replace_text(source: &[u8], sheets: BTreeMap<String, Vec<TextPatch>>) -> Result<Vec<u8>> {
    let mut parts = unpack(source)?;
    ensure!(parts.iter().all(|(key, _)| !key.starts_with("_xmlsignatures/")
        && !key.ends_with("vbaProject.bin")), SIGNED);
    for (part, changes) in sheets {
        let (_, data) = parts
            .iter_mut()
            .find(|(key, _)| key == &part)
            .context("Missing worksheet")?;
        patch_sheet(data, changes)?;
    }
    rezip_parts_preserving(&parts, source).map_err(|e| anyhow!(e))
}

fn patch_sheet(data: &mut Vec<u8>, changes: Vec<TextPatch>) -> Result<()> {
    let mut targets = BTreeMap::new();
    for change in changes {
        let address = change.address;
        ensure!(
            targets.insert((address.row, address.col), change).is_none(),
            "Duplicate target"
        );
    }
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
                let Some(change) = targets.remove(&(address.row, address.col)) else {
                    reader.read_to_end(node.name())?;
                    continue;
                };
                let kind = node.try_get_attribute("t")?.context("Missing text type")?;
                let text = quick_xml::escape::escape(&change.text).replace('\r', "&#13;");
                if change.formula_cache {
                    ensure!(
                        kind.value.as_ref() == b"str",
                        "Unsupported formula cache type"
                    );
                    match reader.read_event()? {
                        // A formula filled down from another cell.
                        Event::Empty(node) if node.name().as_ref() == b"f" => {}
                        Event::Start(node) if node.name().as_ref() == b"f" => {
                            reader.read_to_end(node.name())?;
                        }
                        _ => anyhow::bail!("Missing source formula"),
                    }
                    ensure!(
                        matches!(reader.read_event()?, Event::Start(node) if node.name().as_ref() == b"v"),
                        "Missing source cache"
                    );
                    let cache_start = reader.buffer_position() as usize;
                    let cache = reader.read_to_end(quick_xml::name::QName(b"v"))?;
                    ensure!(
                        matches!(reader.read_event()?, Event::End(node) if node.name().as_ref() == b"c"),
                        "Unsupported formula cache contents"
                    );
                    ensure!(cache_start as u64 == cache.start, "Unexpected cache offset");
                    patches.push((cache_start..cache.end as usize, text.into_bytes()));
                    continue;
                }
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
