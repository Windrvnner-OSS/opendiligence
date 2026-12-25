//! The theme colours of charts. BetterOffice draws a shade of one as the colour itself in a workbook, and takes the
//! colours of Office's own theme in a document.
use std::borrow::Cow;

use anyhow::{Result, anyhow};
use docx_parse::drawingml::parse_color_element;
use docx_parse::theme::parse_theme;
use docx_parse::xml::{ParseBudget, ParseLimits, parse_xml};
use ooxml_drawingml::{Theme, resolve_color_value_alpha, resolve_color_value_to_hex_with_theme};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, unzip_parts_where};
use quick_xml::{Reader, events::Event};

use crate::xlsx::addresses::replaced;

/// The same workbook or document with those colours written out.
pub fn resolve(file: &[u8]) -> Result<Cow<'_, [u8]>> {
    let is_theme = |part: &str| matches!(part, "xl/theme/theme1.xml" | "word/theme/theme1.xml");
    let wanted = |part: &str| is_theme(part) || part.contains("/charts/chart") && part.ends_with(".xml");
    let parts = unzip_parts_where(file, MAX_TOTAL_UNCOMPRESSED_BYTES, wanted).map_err(|e| anyhow!(e))?;
    let (themes, charts): (Vec<_>, Vec<_>) = parts.into_iter().partition(|(part, _)| is_theme(part));
    let limits = ParseLimits::default();
    let theme = parse_theme(themes.first().map(|(_, data)| data.as_slice()), "theme", &mut ParseBudget::new(&limits))?;
    let mut changed = Vec::new();
    for (part, data) in charts {
        changed.extend(resolved(&data, &theme)?.map(|data| (part, data)));
    }
    replaced(file, changed)
}

// Nothing if there are none.
fn resolved(data: &[u8], theme: &Theme) -> Result<Option<Vec<u8>>> {
    // The reader skips a byte order mark without counting it in its position.
    let data = data.strip_prefix("\u{feff}".as_bytes()).unwrap_or(data);
    let limits = ParseLimits::default();
    let mut reader = Reader::from_reader(data);
    let (mut next, mut copied) = (Vec::new(), 0);
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::Start(node) if is_color(node.name().as_ref()) => {
                reader.read_to_end(node.name())?;
            }
            // One that is written out already.
            Event::Empty(node) if node.name().as_ref() == b"a:srgbClr" => continue,
            Event::Empty(node) if is_color(node.name().as_ref()) => {}
            _ => continue,
        }
        let end = reader.buffer_position() as usize;
        let fill = [b"<fill>", &data[start..end], b"</fill>"].concat();
        let fill = parse_xml(&fill, "color", &mut ParseBudget::new(&limits))?;
        let Some(color) = parse_color_element(fill.root()) else { continue };
        let Some(hex) = resolve_color_value_to_hex_with_theme(Some(&color), Some(theme)) else { continue };
        let alpha = (resolve_color_value_alpha(&color) * 100_000.0).round();
        next.extend_from_slice(&data[copied..start]);
        next.extend_from_slice(format!("<a:srgbClr val=\"{}\"><a:alpha val=\"{alpha}\"/></a:srgbClr>", &hex[1..]).as_bytes());
        copied = end;
    }
    if copied == 0 {
        return Ok(None);
    }
    next.extend_from_slice(&data[copied..]);
    Ok(Some(next))
}

fn is_color(name: &[u8]) -> bool {
    matches!(name, b"a:schemeClr" | b"a:sysClr" | b"a:prstClr" | b"a:srgbClr")
}
