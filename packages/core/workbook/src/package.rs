//! Grow the exact containing table/filter before the edit. BetterOffice writes
//! new cells outside the original range but leaves both references unchanged.
use crate::{Batch, serial, shows_dates};
use anyhow::{Context, Result, anyhow, bail, ensure};
use betteroffice_xlsx::{
    Cell, CellRange, CellRef, CellValue, Workbook, WorkbookModel, translate_formula,
};
use ooxml_opc::{rezip_parts_preserving, unzip_parts_with_limits};
use quick_xml::{
    Reader,
    events::{BytesStart, Event},
};
use std::collections::BTreeMap;
use xlsx_calc::{parse_formula, references};

const SIGNED: &str = "Refused: This workbook has a digital signature or macros, which the app can't keep. \
    Save a copy without them in Excel";

fn unpack(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>> {
    unzip_parts_with_limits(bytes, 64 << 20).map_err(|e| anyhow!(e))
}

// Also returns where the formulas of the new rows and the totals row go. put_back writes them.
pub fn grow(
    file: &[u8],
    batch: &Batch,
    book: &Workbook,
    expected: &mut WorkbookModel,
    taken: &mut Cells,
) -> Result<(Vec<u8>, Vec<CellRef>)> {
    let (id, sheet) = book
        .model()
        .sheet_by_name(&batch.sheet)
        .context("Missing sheet")?;
    let changes = (batch.changes.iter())
        .map(|change| Ok((change.at()?, change.value["formulaRow"].as_u64())))
        .collect::<Result<Vec<_>>>()?;
    let last = (changes.iter().map(|(at, _)| at.row).max()).context("Missing append row")?;
    let prior = last
        .checked_sub(batch.append)
        .context("Missing prior row")?;
    let totals = (book.model().tables.iter())
        .filter(|table| table.sheet == id && table.totals_rows > 0 && table.range.end.row > prior)
        .map(|table| table.range);
    if let Some((at, _)) = sheet.iter_cells().find(|&(at, cell)| {
        let blank = match &cell.value {
            CellValue::Empty => true,
            CellValue::Text { value } => value.trim().is_empty(),
            _ => false,
        };
        // A formula filled down from the last question, or prepared in an empty log, waits for a question in its row.
        let above = sheet.cell(CellRef::new(prior.max(batch.header), at.col));
        let waits = cell.formula.is_some()
            && above.is_some_and(|above| above.formula.is_some())
            && !totals.clone().any(|table| table.end.row < at.row);
        at.row > prior
            && !blank
            && !waits
            && !(totals.clone()).any(|table| table.contains(at) && table.end.row == at.row)
    }) {
        refuse!(
            "{}!{} has content below the last question. Unhide it if it is hidden, then move or delete it in Excel",
            batch.sheet,
            at.to_a1()
        );
    }
    // How many rows a table or filter lacks for the new questions. One that ends elsewhere stays as it is.
    let missing = |range: CellRange, end: u32| {
        let next = CellRange::new(range.start, CellRef::new(last, range.end.col));
        let new = |&(at, _): &(CellRef, _)| at.row > prior && next.contains(at);
        if (prior..last).contains(&end) && changes.iter().any(new) {
            last - end
        } else {
            0
        }
    };
    let mut parts = unpack(file)?;
    let part = crate::part(book, id.0)?;
    let taken = taken.entry(part.clone()).or_default();
    let cells = &mut expected.sheets[id.0 as usize];
    let mut added = Vec::new();
    // Each formula to copy to a new row, with its style there.
    let mut copies: Vec<_> = (changes.iter())
        .filter_map(|&(to, row)| {
            let from = CellRef::new(row? as u32 - 1, to.col);
            Some((from, to, cells.effective_style(to)))
        })
        .collect();
    for table in expected.tables.iter_mut().filter(|t| t.sheet == id) {
        let end = table.range.end.row - table.totals_rows;
        let by = missing(table.range, end);
        if by == 0 {
            continue;
        }
        let below = CellRef::new(end + 1, table.range.start.col);
        let totals = CellRange::new(below, table.range.end);
        let path = CellRange::new(below, CellRef::new(totals.end.row + by, totals.end.col));
        let links = sheet.hyperlinks.iter().map(|link| &link.range);
        if let Some(range) = sheet.merges.iter().chain(links).find(|r| r.overlaps(&path)) {
            refuse!(
                "{}!{} is hidden, merged or linked",
                batch.sheet,
                range.to_a1()
            );
        }
        if table.totals_rows > 0 {
            // Excel follows the names of the table's columns, but an address would still mean the old cell.
            let formulas = book.model().sheets.iter().flat_map(|owner| {
                (owner.iter_cells())
                    .filter_map(|(at, cell)| Some((&owner.name, Some(at), cell.formula.as_ref()?)))
            });
            let names = (book.model().defined_names.iter())
                .filter(|name| !name.name.starts_with("_xlnm."))
                .map(|name| (&name.name, None, &name.formula));
            for (owner, at, formula) in formulas.chain(names) {
                let own = *owner == batch.sheet && at.is_some_and(|at| totals.contains(at));
                let stale = |(name, range): &(Option<String>, CellRange)| {
                    (name.as_ref().unwrap_or(owner)).eq_ignore_ascii_case(&batch.sheet)
                        && if own {
                            range.overlaps(&table.range)
                        } else {
                            range.overlaps(&totals) && range.end.row < path.end.row
                        }
                };
                if parse_formula(formula).is_ok_and(|f| references(&f).iter().any(stale)) {
                    refuse!(
                        "{owner}{} uses an address in {}!{}, a table whose totals row has to move down. \
                         Use the names of the table's columns instead, or turn off its totals row in Excel, under Table Design",
                        at.map(|at| format!("!{}", at.to_a1())).unwrap_or_default(),
                        batch.sheet,
                        table.range.to_a1()
                    );
                }
            }
            replace_cells(&mut parts, |key, a1, cell| {
                let at = CellRef::parse_a1(a1).ok()?;
                if key != part || !totals.contains(at) {
                    return None;
                }
                let to = CellRef::new(at.row + by, at.col);
                let cell = taken.remove(a1).unwrap_or(cell.into());
                let quoted = [at, to].map(|at| format!("\"{}\"", at.to_a1()));
                taken.insert(to.to_a1(), cell.replace(&quoted[0], &quoted[1]));
                cells.set_cell(to, cells.cell(at).cloned().unwrap_or_default());
                cells.set_cell(at, Cell::default());
                if cells.array_formula(at).is_some() {
                    cells.clear_array_formula(at);
                    cells.set_array_formula(to, CellRange::new(to, to));
                }
                added.push(to);
                Some(String::new())
            })?;
        }
        let (_, xml) = (parts.iter_mut())
            .find(|(key, data)| {
                let name = format!("displayName=\"{}\"", table.name);
                key.starts_with("xl/tables/") && String::from_utf8_lossy(data).contains(&name)
            })
            .context("Missing table source")?;
        let text = std::str::from_utf8(xml)?;
        for (column, col) in text
            .split("tableColumn ")
            .skip(1)
            .zip(table.range.start.col..)
        {
            let from = CellRef::new(prior, col);
            let source = (cells.cell(from)).filter(|cell| cell.formula.is_some());
            if let Some(source) = source
                && column.contains("calculatedColumnFormula")
            {
                copies.extend(
                    (end + 1..=last)
                        .map(|row| CellRef::new(row, col))
                        .filter(|&to| !changes.contains(&(to, None)))
                        .map(|to| (from, to, source.style)),
                );
            }
        }
        *xml = lengthen(text, by)?.into_bytes();
        table.range.end.row += by;
    }
    for (from, to, style) in copies {
        if cells.cell(to).is_some_and(|cell| cell.formula.is_some())
            || cells.array_formulas().any(|(_, range)| range.contains(to))
        {
            continue;
        }
        let formula =
            (cells.cell(from).and_then(|cell| cell.formula.as_ref())).context("Missing formula")?;
        let formula = translate_formula(formula, from, to)?;
        let a1 = to.to_a1();
        let style_mark = style
            .map(|style| format!(" s=\"{style}\""))
            .unwrap_or_default();
        let (mut mark, mut array) = (String::new(), String::new());
        if cells.array_formula(from).is_some() {
            // Excel's mark for an array formula that it entered itself.
            let raw = taken.get(&from.to_a1()).context("Missing formula")?;
            mark = (raw.split('>').next().unwrap_or_default().split(' '))
                .filter(|mark| mark.starts_with("cm="))
                .flat_map(|mark| [" ", mark])
                .collect();
            array = format!(" t=\"array\" ref=\"{a1}\"");
            cells.set_array_formula(to, CellRange::new(to, to));
        }
        let text = quick_xml::escape::partial_escape(&*formula);
        taken.insert(
            a1.clone(),
            format!("<c r=\"{a1}\"{mark}{style_mark}><f{array}>{text}</f></c>"),
        );
        let formula = Some(formula);
        cells.set_cell(
            to,
            Cell {
                formula,
                style,
                ..Default::default()
            },
        );
        added.push(to);
    }
    // A new date takes the number format of the last question, and only that: colours and borders often mark answered
    // questions.
    let mut formats = BTreeMap::new();
    for change in &batch.changes {
        let (at, days) = (change.at()?, change.value["days"].as_i64());
        let above = CellRef::new(prior, at.col);
        let Some(days) = days.filter(|_| {
            at.row > prior
                && !shows_dates(&expected.styles, cells, at)
                && shows_dates(&expected.styles, cells, above)
        }) else {
            continue;
        };
        let styles = &mut expected.styles.cell_xfs;
        let [own, dated] = [at, above].map(|at| cells.effective_style(at).unwrap_or(0));
        let style = match formats.get(&(own, dated)) {
            Some(&style) => style,
            None => {
                let mut format = styles[own as usize].clone();
                format.num_fmt_id = styles[dated as usize].num_fmt_id;
                let (_, xml) = (parts.iter_mut())
                    .find(|(key, _)| key.ends_with("/styles.xml"))
                    .context("Missing styles")?;
                let number = format.num_fmt_id.context("Missing number format")?;
                *xml = add_format(std::str::from_utf8(xml)?, own, number)?.into_bytes();
                styles.push(format);
                formats.insert((own, dated), styles.len() as u32 - 1);
                styles.len() as u32 - 1
            }
        };
        let mut cell = cells.cell(at).cloned().unwrap_or_default();
        cell.style = Some(style);
        cells.set_cell(at, cell);
        let (a1, value) = (at.to_a1(), serial(expected.date_system, days)?);
        let xml = format!("<c r=\"{a1}\" s=\"{style}\"><v>{value}</v></c>");
        taken.insert(a1, xml);
    }
    if let Some(filter) = &mut cells.auto_filter
        && let by @ 1.. = missing(filter.range, filter.range.end.row)
    {
        let (_, xml) = (parts.iter_mut())
            .find(|(key, _)| *key == part)
            .context("Missing worksheet")?;
        *xml = lengthen(std::str::from_utf8(xml)?, by)?.into_bytes();
        let absolute = |mut r: CellRange| {
            for c in [&mut r.start, &mut r.end] {
                c.abs_col = true;
                c.abs_row = true
            }
            r.to_a1()
        };
        let before = absolute(filter.range);
        filter.range.end.row += by;
        if let Some(raw) = &mut filter.raw_xml {
            *raw = lengthen(raw, by)?;
        }
        let (_, xml) = (parts.iter_mut())
            .find(|(key, _)| key == "xl/workbook.xml")
            .context("Missing workbook")?;
        let text = std::str::from_utf8(xml)?;
        // Another app can have left out this name, or saved an older range.
        if let Some(name) = (expected.defined_names.iter_mut())
            .find(|n| n.local_sheet == Some(id) && n.name == "_xlnm._FilterDatabase")
            && let old = format!(
                ">{}<",
                quick_xml::escape::escape(&name.formula).replace("&apos;", "'")
            )
            && name.formula.ends_with(&before)
            && text.matches(&old).count() == 1
        {
            let after = absolute(filter.range);
            *xml = text
                .replace(&old, &old.replace(&before, &after))
                .into_bytes();
            name.formula = name.formula.replace(&before, &after);
        }
    }
    Ok((
        rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))?,
        added,
    ))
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

// Lengthens the table or filter in this XML, and the filter inside a table.
fn lengthen(xml: &str, by: u32) -> Result<String> {
    let mut reader = Reader::from_str(xml);
    let mut next = String::new();
    let mut copied = 0;
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::Start(node) | Event::Empty(node)
                if matches!(node.local_name().as_ref(), b"table" | b"autoFilter") =>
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
