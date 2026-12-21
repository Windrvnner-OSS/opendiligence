//! Grow the exact containing table/filter before calculation. BetterOffice writes
//! new cells outside the original range but leaves both references unchanged.
use crate::Batch;
use anyhow::{Context, Result, anyhow, bail, ensure};
use betteroffice_xlsx::{CellRange, CellRef, Workbook, WorkbookModel};
use ooxml_opc::{rezip_parts_preserving, unzip_parts_with_limits};
use quick_xml::{Reader, events::Event};
use std::collections::BTreeMap;

fn unpack(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>> {
    unzip_parts_with_limits(bytes, 64 << 20).map_err(|e| anyhow!(e))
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
    ensure!(
        sheet
            .iter_cells()
            .all(|(at, c)| at.row <= prior || c.value == Default::default()),
        "Clarify possible footer or hidden rows"
    );
    let extend = |range: CellRange| -> Result<CellRange> {
        ensure!(
            range.start.row + 1 == batch.header && range.end.row == prior,
            "Clarify filter or table boundary"
        );
        let mut next = range;
        next.end.row = last;
        for change in &batch.changes {
            let at = CellRef::parse_a1(&change.cell)
                .ok()
                .context("Invalid address")?;
            ensure!(next.contains(at), "Change outside log range");
        }
        Ok(next)
    };
    if sheet.auto_filter.is_none() && !expected.tables.iter().any(|t| t.sheet == id) {
        return Ok(None);
    }
    let mut parts = unpack(bytes)?;
    for table in expected.tables.iter_mut().filter(|t| t.sheet == id) {
        ensure!(
            table.totals_rows == 0 && table.header_rows == 1,
            "Clarify table footer"
        );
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
            ensure!(
                !found && !text.contains("calculatedColumnFormula"),
                "Unsupported table"
            );
            update_ref(data, table.range, next, true)?;
            found = true;
        }
        ensure!(found, "Missing table source");
        table.range = next;
    }
    if let Some(filter) = &mut expected.sheets[id.0 as usize].auto_filter {
        ensure!(
            !filter.has_sort_state && filter.source_count == 1,
            "Unsupported filter"
        );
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
            ensure!(name.formula.ends_with(&before), "Unclear filter name");
            let xml = parts
                .iter_mut()
                .find(|(key, _)| key == "xl/workbook.xml")
                .context("Missing workbook")?;
            let text = std::str::from_utf8(&xml.1)?;
            let old = format!(
                ">{}<",
                quick_xml::escape::escape(&name.formula).replace("&apos;", "'")
            );
            ensure!(text.matches(&old).count() == 1, "Unclear filter definition");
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
            "Signed or macro-enabled file"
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
        && !key.ends_with("vbaProject.bin")), "Signed or macro-enabled file");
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
                    ensure!(
                        matches!(reader.read_event()?, Event::Start(node) if node.name().as_ref() == b"f"),
                        "Missing source formula"
                    );
                    reader.read_to_end(quick_xml::name::QName(b"f"))?;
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

/// A cell that must take number format `pattern`, on top of style `base`.
pub struct Format {
    pub at: CellRef,
    pub base: Option<u32>,
    pub pattern: String,
}

/// Add one style per `(base style, number format)`, copied from the base with only its number
/// format changed, and give each cell its style in worksheet `part`. Only the style table and
/// that worksheet's cell markup change; the cells stay empty until the edit writes them.
pub fn format_cells(source: &[u8], part: &str, formats: &[Format]) -> Result<Vec<u8>> {
    let mut parts = unpack(source)?;
    ensure!(
        parts.iter().all(|(key, _)| !key.starts_with("_xmlsignatures/")
            && !key.ends_with("vbaProject.bin")),
        "Signed or macro-enabled file"
    );
    let (_, data) = parts
        .iter_mut()
        .find(|(key, _)| key == "xl/styles.xml")
        .context("Missing style table")?;
    let text = std::str::from_utf8(data)?.to_owned();
    let table = read_styles(&text)?;
    let mut codes = table.codes.clone();
    let mut next_id = codes
        .iter()
        .map(|(id, _)| id + 1)
        .max()
        .unwrap_or(164)
        .max(164);
    let mut styles = Vec::<(Option<u32>, &str)>::new();
    let mut xfs = String::new();
    let mut cells = Vec::new();
    for format in formats {
        let key = (format.base, format.pattern.as_str());
        let index = match styles.iter().position(|k| *k == key) {
            Some(index) => index,
            None => {
                let id = match codes.iter().find(|(_, code)| *code == format.pattern) {
                    Some((id, _)) => *id,
                    None => {
                        codes.push((next_id, format.pattern.clone()));
                        next_id += 1;
                        next_id - 1
                    }
                };
                xfs.push_str(&match format.base {
                    Some(base) => {
                        retarget(table.xfs.get(base as usize).context("Unknown style")?, id)?
                    }
                    None => format!(
                        "<xf numFmtId=\"{id}\" fontId=\"0\" fillId=\"0\" borderId=\"0\" applyNumberFormat=\"1\"/>"
                    ),
                });
                styles.push(key);
                styles.len() - 1
            }
        };
        cells.push((format.at, table.xfs.len() + index));
    }
    let new_codes = codes[table.codes.len()..]
        .iter()
        .map(|(id, code)| {
            format!(
                "<numFmt numFmtId=\"{id}\" formatCode=\"{}\"/>",
                escape(code)
            )
        })
        .collect::<String>();
    let count = |n: usize| format!("count=\"{n}\"");
    let mut edits = vec![
        (table.xfs_end, table.xfs_end, xfs),
        (
            table.xfs_count.0,
            table.xfs_count.1,
            count(table.xfs.len() + styles.len()),
        ),
    ];
    match (table.numfmts, new_codes.is_empty()) {
        (_, true) => {}
        (Some((end, span)), false) => {
            edits.push((end, end, new_codes));
            edits.push((span.0, span.1, count(codes.len())));
        }
        (None, false) => {
            let at = table.fonts_start.context("Missing fonts")?;
            let list = format!("<numFmts {}>{new_codes}</numFmts>", count(codes.len()));
            edits.push((at, at, list));
        }
    }
    *data = apply(text, edits).into_bytes();
    let (_, sheet) = parts
        .iter_mut()
        .find(|(key, _)| key == part)
        .context("Missing worksheet")?;
    *sheet = style_sheet_cells(std::str::from_utf8(sheet)?, &cells)?.into_bytes();
    rezip_parts_preserving(&parts, source).map_err(|e| anyhow!(e))
}

/// Apply `(start, end, replacement)` edits that do not overlap, last position first. Insertions
/// at one position keep the order they are listed in.
fn apply(mut text: String, mut edits: Vec<(usize, usize, String)>) -> String {
    let mut order = (0..edits.len()).collect::<Vec<_>>();
    order.sort_by_key(|&i| std::cmp::Reverse((edits[i].0, i)));
    for i in order {
        let (start, end, replacement) = std::mem::take(&mut edits[i]);
        text.replace_range(start..end, &replacement);
    }
    text
}

struct SheetRow {
    number: u32,
    start: usize,
    close: usize,
    cells: Vec<(u32, usize, usize)>,
}

fn style_sheet_cells(text: &str, cells: &[(CellRef, usize)]) -> Result<String> {
    let mut reader = Reader::from_str(text);
    let mut rows = Vec::<SheetRow>::new();
    let mut data_close = None;
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event()?;
        let end = reader.buffer_position() as usize;
        match &event {
            Event::Eof => break,
            Event::Empty(node) if node.local_name().as_ref() == b"sheetData" => {
                bail!("Unsupported empty worksheet")
            }
            Event::Empty(node) | Event::Start(node) if node.local_name().as_ref() == b"row" => {
                let number = row_number(node)?;
                let empty = matches!(event, Event::Empty(_));
                ensure!(!empty, "Unsupported empty row");
                rows.push(SheetRow {
                    number,
                    start,
                    close: 0,
                    cells: Vec::new(),
                });
            }
            Event::Empty(node) | Event::Start(node) if node.local_name().as_ref() == b"c" => {
                let at = cell_ref(node)?;
                rows.last_mut()
                    .context("Cell outside a row")?
                    .cells
                    .push((at.col, start, end));
            }
            Event::End(node) if node.local_name().as_ref() == b"row" => {
                rows.last_mut().context("Unbalanced rows")?.close = start;
            }
            Event::End(node) if node.local_name().as_ref() == b"sheetData" => {
                data_close = Some(start)
            }
            _ => {}
        }
    }
    let data_close = data_close.context("Missing sheet data")?;
    let mut edits = Vec::new();
    let mut fresh = std::collections::BTreeMap::<u32, Vec<(u32, usize)>>::new();
    for &(at, xf) in cells {
        let row = rows.iter().find(|r| r.number == at.row + 1);
        match row {
            None => fresh.entry(at.row + 1).or_default().push((at.col, xf)),
            Some(row) => match row.cells.iter().find(|c| c.0 == at.col) {
                Some(&(_, start, end)) => {
                    edits.push((start, end, restyle(&text[start..end], xf)?));
                }
                None => {
                    let before = row
                        .cells
                        .iter()
                        .find(|c| c.0 > at.col)
                        .map_or(row.close, |c| c.1);
                    edits.push((before, before, new_cell(at, xf)));
                }
            },
        }
    }
    for (number, mut new) in fresh {
        new.sort();
        let at = rows
            .iter()
            .find(|r| r.number > number)
            .map_or(data_close, |r| r.start);
        let body = new
            .iter()
            .map(|&(col, xf)| new_cell(CellRef::new(number - 1, col), xf))
            .collect::<String>();
        edits.push((at, at, format!("<row r=\"{number}\">{body}</row>")));
    }
    Ok(apply(text.to_owned(), edits))
}

fn new_cell(at: CellRef, xf: usize) -> String {
    format!("<c r=\"{}\" s=\"{xf}\"/>", at.to_a1())
}

fn row_number(node: &quick_xml::events::BytesStart) -> Result<u32> {
    let r = node.try_get_attribute("r")?.context("Missing row number")?;
    std::str::from_utf8(&r.value)?
        .parse()
        .ok()
        .context("Bad row number")
}

fn cell_ref(node: &quick_xml::events::BytesStart) -> Result<CellRef> {
    let r = node
        .try_get_attribute("r")?
        .context("Missing cell reference")?;
    CellRef::parse_a1(std::str::from_utf8(&r.value)?)
        .ok()
        .context("Bad cell reference")
}

/// An opening `<c …>` or `<c …/>` tag with style `xf`.
fn restyle(tag: &str, xf: usize) -> Result<String> {
    let mut reader = Reader::from_str(tag);
    let (Event::Start(node) | Event::Empty(node)) = reader.read_event()? else {
        bail!("Bad cell")
    };
    let mut out = String::from("<c");
    for a in node.attributes() {
        let a = a?;
        if a.key.as_ref() != b"s" {
            out.push_str(&format!(
                " {}=\"{}\"",
                String::from_utf8_lossy(a.key.as_ref()),
                String::from_utf8_lossy(&a.value)
            ));
        }
    }
    out.push_str(&format!(" s=\"{xf}\""));
    out.push_str(if tag.ends_with("/>") { "/>" } else { ">" });
    Ok(out)
}

struct StyleTable {
    codes: Vec<(u32, String)>,
    xfs: Vec<String>,
    xfs_end: usize,
    xfs_count: (usize, usize),
    /// Where `numFmts` ends and its `count="…"` attribute lies.
    numfmts: Option<(usize, (usize, usize))>,
    fonts_start: Option<usize>,
}

fn read_styles(text: &str) -> Result<StyleTable> {
    let mut reader = Reader::from_str(text);
    let mut table = StyleTable {
        codes: Vec::new(),
        xfs: Vec::new(),
        xfs_end: 0,
        xfs_count: (0, 0),
        numfmts: None,
        fonts_start: None,
    };
    let mut in_xfs = false;
    let mut xf_start = None;
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event()?;
        let end = reader.buffer_position() as usize;
        match &event {
            Event::Eof => break,
            Event::Start(node) | Event::Empty(node) => {
                let name = node.local_name();
                match name.as_ref() {
                    b"numFmts" => {
                        table.numfmts = Some((0, count_span(text, start, end)?));
                    }
                    b"numFmt" => {
                        let mut id = None;
                        let mut code = None;
                        for a in node.attributes() {
                            let a = a?;
                            let value = String::from_utf8_lossy(&a.value).into_owned();
                            match a.key.as_ref() {
                                b"numFmtId" => id = value.parse().ok(),
                                b"formatCode" => code = Some(value),
                                _ => {}
                            }
                        }
                        table.codes.push((
                            id.context("Bad number format")?,
                            code.context("Bad number format")?,
                        ));
                    }
                    b"fonts" => table.fonts_start = Some(start),
                    b"cellXfs" => {
                        in_xfs = true;
                        table.xfs_count = count_span(text, start, end)?;
                    }
                    b"xf" if in_xfs => {
                        if matches!(event, Event::Empty(_)) {
                            table.xfs.push(text[start..end].to_owned());
                        } else {
                            xf_start = Some(start);
                        }
                    }
                    _ => {}
                }
            }
            Event::End(node) => match node.local_name().as_ref() {
                b"numFmts" => {
                    if let Some(n) = &mut table.numfmts {
                        n.0 = start;
                    }
                }
                b"xf" if in_xfs => {
                    let first = xf_start.take().context("Unbalanced style table")?;
                    table.xfs.push(text[first..end].to_owned());
                }
                b"cellXfs" => {
                    in_xfs = false;
                    table.xfs_end = start;
                }
                _ => {}
            },
            _ => {}
        }
    }
    ensure!(table.xfs_end > 0, "Missing cell styles");
    Ok(table)
}

/// The byte span of ` count="…"`'s `count="…"` inside the tag at `start..end`.
fn count_span(text: &str, start: usize, end: usize) -> Result<(usize, usize)> {
    let tag = &text[start..end];
    let from = tag.find("count=\"").context("Missing style count")?;
    ensure!(
        from == 0 || tag.as_bytes()[from - 1] == b' ',
        "Missing style count"
    );
    let close = tag[from + 7..].find('"').context("Missing style count")?;
    Ok((start + from, start + from + 7 + close + 1))
}

/// A copy of an `xf` element that uses number format `id`.
fn retarget(xf: &str, id: u32) -> Result<String> {
    let open_end = xf.find('>').context("Bad style")?;
    let (open, rest) = xf.split_at(open_end);
    let close = if open.ends_with('/') { "/" } else { "" };
    let mut kept = String::new();
    let mut reader = Reader::from_str(xf);
    let (Event::Start(node) | Event::Empty(node)) = reader.read_event()? else {
        bail!("Bad style")
    };
    for a in node.attributes() {
        let a = a?;
        if !matches!(a.key.as_ref(), b"numFmtId" | b"applyNumberFormat") {
            kept.push_str(&format!(
                " {}=\"{}\"",
                String::from_utf8_lossy(a.key.as_ref()),
                String::from_utf8_lossy(&a.value)
            ));
        }
    }
    Ok(format!(
        "<xf numFmtId=\"{id}\"{kept} applyNumberFormat=\"1\"{close}{rest}"
    ))
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('"', "&quot;")
}
