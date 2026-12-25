//! The objects of a workbook or a document as slides. BetterOffice's packages for these draw only charts, without turned
//! text, their backgrounds and the colours of the theme. Its PowerPoint packages draw all kinds of objects.
use anyhow::{Result, anyhow};
use docx_parse::xml::{ParseBudget, ParseLimits, parse_xml};
use ooxml_opc::rezip_parts;
use quick_xml::{Reader, events::Event};
use vello::kurbo::Size;

use crate::fonts::FontPacks;
use crate::pptx::{EMU_PER_PX, Pptx};

pub struct Slide {
    /// Those that the objects use, as attributes.
    pub namespaces: String,
    pub objects: String,
    /// The part with the relationships of the objects, seen from a folder next to those of their targets.
    pub links: String,
}

/// `parts`: what the objects need of their own file, with the content types. `size`: of the largest slide.
pub fn open(mut parts: Vec<(String, Vec<u8>)>, slides: Vec<Slide>, size: Size, packs: &FontPacks) -> Result<Pptx> {
    // All in the folder that a presentation has them in, so that they lead to the same parts.
    for (name, data) in &mut parts {
        *name = name.replacen("xl/", "ppt/", 1).replacen("word/", "ppt/", 1);
        if name.starts_with("ppt/charts/") && let Ok(Some(chart)) = on_paper(data) {
            *data = chart;
        }
    }
    let (mut list, mut links) = (String::new(), String::new());
    for (index, slide) in slides.into_iter().enumerate() {
        let Slide { namespaces, objects, links: own } = slide;
        let slide = format!("<p:sld xmlns:p=\"{PRESENTATION}\"{namespaces}><p:cSld><p:spTree>{objects}</p:spTree></p:cSld></p:sld>");
        parts.push((format!("ppt/objects/slide{index}.xml"), slide.into_bytes()));
        parts.push((format!("ppt/objects/_rels/slide{index}.xml.rels"), own.into_bytes()));
        list.push_str(&format!("<p:sldId id=\"{}\" r:id=\"slide{index}\"/>", 256 + index));
        links.push_str(&format!("<Relationship Id=\"slide{index}\" Type=\"{RELATIONSHIPS}/slide\" Target=\"objects/slide{index}.xml\"/>"));
    }
    let (width, height) = (emu(size.width).max(1), emu(size.height).max(1));
    // Text without a size has 11 points in Excel.
    let deck = format!("<p:presentation xmlns:p=\"{PRESENTATION}\" xmlns:a=\"{DRAWING}\" xmlns:r=\"{RELATIONSHIPS}\"><p:sldIdLst>{list}</p:sldIdLst><p:sldSz cx=\"{width}\" cy=\"{height}\"/><p:defaultTextStyle><a:defPPr><a:defRPr sz=\"1100\"/></a:defPPr></p:defaultTextStyle></p:presentation>");
    parts.push(("ppt/presentation.xml".into(), deck.into_bytes()));
    parts.push(("ppt/_rels/presentation.xml.rels".into(), format!("<Relationships xmlns=\"{PACKAGE}\">{links}</Relationships>").into_bytes()));
    Pptx::open(&rezip_parts(&parts).map_err(|e| anyhow!(e))?, packs)
}

/// A chart on white paper with a border, unless it has its own. Excel and Word show it so, and PowerPoint doesn't.
fn on_paper(chart: &[u8]) -> Result<Option<Vec<u8>>> {
    // The reader skips a byte order mark without counting it in its position.
    let chart = chart.strip_prefix("\u{feff}".as_bytes()).unwrap_or(chart);
    let mut reader = Reader::from_reader(chart);
    let (mut place, mut prefix) = (None, String::new());
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::End(node) if node.local_name().as_ref() == b"chart" => {
                prefix = String::from_utf8(node.name().prefix().map_or_else(Vec::new, |prefix| [prefix.as_ref(), b":"].concat()))?;
                let end = reader.buffer_position() as usize;
                place = Some(end..end);
            }
            Event::Empty(node) if place.is_some() && node.local_name().as_ref() == b"spPr" => place = Some(start..reader.buffer_position() as usize),
            Event::Start(node) if place.is_some() && node.local_name().as_ref() == b"spPr" => {
                reader.read_to_end(node.name())?;
                place = Some(start..reader.buffer_position() as usize);
            }
            _ => {}
        }
    }
    let Some(place) = place else { return Ok(None) };
    let limits = ParseLimits::default();
    let document = parse_xml(&chart[place.clone()], "chart", &mut ParseBudget::new(&limits))?;
    let own: Vec<_> = document.root().into_iter().flat_map(|root| root.child_elements()).collect();
    let has = |suffix: &str| own.iter().any(|child| child.local_name().ends_with(suffix));
    let missing: String = [("Fill", PAPER), ("ln", BORDER)].iter().filter(|(suffix, _)| !has(suffix)).map(|(_, text)| *text).collect();
    if missing.is_empty() {
        return Ok(None);
    }
    let own: String = own.iter().map(|child| child.to_xml()).collect();
    let properties = format!("<{prefix}spPr xmlns:a=\"{DRAWING}\">{own}{missing}</{prefix}spPr>");
    Ok(Some([&chart[..place.start], properties.as_bytes(), &chart[place.end..]].concat()))
}

const PAPER: &str = "<a:solidFill><a:srgbClr val=\"FFFFFF\"/></a:solidFill>";
const BORDER: &str = "<a:ln w=\"9525\"><a:solidFill><a:srgbClr val=\"868686\"/></a:solidFill></a:ln>";

pub fn emu(px: f64) -> i64 {
    (px * EMU_PER_PX).round() as i64
}

const PRESENTATION: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
pub const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
pub const RELATIONSHIPS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
pub const PACKAGE: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
