//! Some apps leave out the addresses of rows and cells that follow one another, as the format allows. BetterOffice misreads
//! such a file: every row lands on the first one. The Q&A log editor (`packages/core/workbook`) compiles this file too.
use std::borrow::Cow;

use anyhow::{Context, Result, anyhow};
use betteroffice_xlsx::CellRef;
use ooxml_opc::{
    MAX_TOTAL_UNCOMPRESSED_BYTES, rezip_parts_preserving, unzip_parts, unzip_parts_where,
};
use quick_xml::{Reader, events::Event};

// BetterOffice resolves part names without regard to ASCII case. Keep the spelling stored in the ZIP.
pub fn is_xml(part: &str) -> bool {
    part.rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("xml"))
}

pub fn is_worksheet(part: &str) -> bool {
    let prefix = "xl/worksheets/";
    part.get(..prefix.len())
        .is_some_and(|dir| dir.eq_ignore_ascii_case(prefix))
        && is_xml(part)
}

/// The same workbook with every address written out.
pub fn add(file: &[u8]) -> Result<Cow<'_, [u8]>> {
    let sheets = unzip_parts_where(file, MAX_TOTAL_UNCOMPRESSED_BYTES, is_worksheet)
        .map_err(|e| anyhow!(e))?;
    let mut changed = Vec::new();
    for (part, data) in sheets {
        changed.extend(addressed(&data)?.map(|data| (part, data)));
    }
    if changed.is_empty() {
        return Ok(Cow::Borrowed(file));
    }
    let mut parts = unzip_parts(file).map_err(|e| anyhow!(e))?;
    for (part, data) in changed {
        parts
            .iter_mut()
            .filter(|(name, _)| *name == part)
            .for_each(|(_, old)| old.clone_from(&data));
    }
    rezip_parts_preserving(&parts, file)
        .map(Cow::Owned)
        .map_err(|e| anyhow!(e))
}

// Nothing if no address is missing.
fn addressed(data: &[u8]) -> Result<Option<Vec<u8>>> {
    // The reader skips a byte order mark without counting it in its position.
    let data = data.strip_prefix("\u{feff}".as_bytes()).unwrap_or(data);
    let mut reader = Reader::from_reader(data);
    let (mut next, mut copied) = (Vec::new(), 0);
    let (mut row, mut col) = (0, 0);
    loop {
        let start = reader.buffer_position() as usize;
        let node = match reader.read_event()? {
            Event::Eof => break,
            // The places of buttons further down have rows too.
            Event::End(node) if node.local_name().as_ref() == b"sheetData" => break,
            Event::Start(node) | Event::Empty(node) => node,
            _ => continue,
        };
        let own = node.try_get_attribute("r")?;
        let own = own.as_ref().map(|own| std::str::from_utf8(&own.value));
        let at = match (node.local_name().as_ref(), own.transpose()?) {
            (b"row", Some(own)) => {
                (row, col) = (own.parse()?, 0);
                continue;
            }
            (b"c", Some(own)) => {
                let at = CellRef::parse_a1(own).ok().context("Invalid address")?;
                col = at.col + 1;
                continue;
            }
            (b"row", None) => {
                (row, col) = (row + 1, 0);
                row.to_string()
            }
            (b"c", None) => {
                col += 1;
                CellRef::new(u32::max(row, 1) - 1, col - 1).to_a1()
            }
            _ => continue,
        };
        let place = start + 1 + node.name().as_ref().len();
        next.extend_from_slice(&data[copied..place]);
        next.extend_from_slice(format!(" r=\"{at}\"").as_bytes());
        copied = place;
    }
    if copied == 0 {
        return Ok(None);
    }
    next.extend_from_slice(&data[copied..]);
    Ok(Some(next))
}
