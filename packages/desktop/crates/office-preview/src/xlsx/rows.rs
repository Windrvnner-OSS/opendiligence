//! A sheet can hide its empty rows by default, which Excel does when all rows below a table are hidden. It then lists the
//! empty rows that show. BetterOffice hides these too, with most of a chart or a picture that lies over them.
use std::borrow::Cow;

use anyhow::{Result, anyhow};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, unzip_parts_where};
use quick_xml::{Reader, events::Event};

use super::addresses::replaced;

/// The same workbook with a height for each of these rows, which BetterOffice shows.
pub fn show(file: &[u8]) -> Result<Cow<'_, [u8]>> {
    let sheet = |part: &str| part.starts_with("xl/worksheets/") && part.ends_with(".xml");
    let sheets = unzip_parts_where(file, MAX_TOTAL_UNCOMPRESSED_BYTES, sheet).map_err(|e| anyhow!(e))?;
    let mut changed = Vec::new();
    for (part, data) in sheets {
        changed.extend(shown(&data)?.map(|data| (part, data)));
    }
    replaced(file, changed)
}

// Nothing if the sheet has no such row.
fn shown(data: &[u8]) -> Result<Option<Vec<u8>>> {
    // The reader skips a byte order mark without counting it in its position.
    let data = data.strip_prefix("\u{feff}".as_bytes()).unwrap_or(data);
    let mut reader = Reader::from_reader(data);
    let on = |value: &[u8]| matches!(value, b"1" | b"true");
    let (mut next, mut copied, mut height) = (Vec::new(), 0, None);
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::End(node) if node.local_name().as_ref() == b"sheetData" => break,
            Event::Start(node) | Event::Empty(node) if node.local_name().as_ref() == b"sheetFormatPr" => {
                if node.try_get_attribute("zeroHeight")?.is_some_and(|zero| on(&zero.value)) {
                    let own = node.try_get_attribute("defaultRowHeight")?;
                    height = own.and_then(|own| std::str::from_utf8(&own.value).ok()?.parse::<f64>().ok());
                }
            }
            // It comes after the default height.
            Event::Start(node) if node.local_name().as_ref() == b"sheetData" && height.is_none() => break,
            Event::Empty(node) if node.local_name().as_ref() == b"row" => {
                let Some(height) = &height else { continue };
                let hidden = node.try_get_attribute("hidden")?.is_some_and(|hidden| on(&hidden.value));
                if hidden || node.try_get_attribute("ht")?.is_some() {
                    continue;
                }
                let place = start + 1 + node.name().as_ref().len();
                next.extend_from_slice(&data[copied..place]);
                next.extend_from_slice(format!(" ht=\"{height}\"").as_bytes());
                copied = place;
            }
            _ => {}
        }
    }
    if copied == 0 {
        return Ok(None);
    }
    next.extend_from_slice(&data[copied..]);
    Ok(Some(next))
}
