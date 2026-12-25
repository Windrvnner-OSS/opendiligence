//! The charts of a document. BetterOffice's Word packages place them on the page, and its PowerPoint packages draw them.
use anyhow::{Result, anyhow};
use docx_layout::display_list::{DisplayList, ImagePrimitive, Primitive};
use docx_parse::{RelationshipTarget, parse_docx_relationship_parts, resolve_relationship_target};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, rezip_parts, unzip_parts, unzip_parts_where};
use quick_xml::events::{BytesText, Event};
use quick_xml::{Reader, Writer};
use vello::Scene;
use vello::kurbo::{Affine, Rect, Size};

use super::images::relationship_owner;
use super::paint::image_frame;
use crate::fonts::FontPacks;
use crate::pptx::Pptx;
use crate::shared::Skipped;
use crate::slides::{self, DRAWING, PACKAGE, RELATIONSHIPS, Slide, emu};

const CHART: &str = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const DRAWING_PICTURE: &str = "http://schemas.openxmlformats.org/drawingml/2006/picture";

pub struct Charts {
    slides: Pptx,
    /// The chart of each slide, with its size.
    charts: Vec<(String, Size)>,
}

/// The document with pictures in place of its charts, or None if it has no charts. The name of the chart's part stands
/// for the picture. BetterOffice places a picture where the text says, also beside the text and in a header, but a chart
/// always in a paragraph of its own.
pub fn as_pictures(docx: &[u8]) -> Result<Option<Vec<u8>>> {
    let mut parts = unzip_parts(docx).map_err(|e| anyhow!(e))?;
    let mut changed = false;
    for links in parse_docx_relationship_parts(docx)?.relationship_parts {
        let chart = |id: &[u8]| {
            let (_, link) = links.relationships.iter().find(|(own, _)| own.as_bytes() == id)?;
            match resolve_relationship_target(&links.path, link).ok()? {
                RelationshipTarget::Internal(part) if link.relationship_type.ends_with("/chart") => Some(part),
                _ => None,
            }
        };
        let owner = relationship_owner(&links.path);
        let Some((_, part)) = parts.iter_mut().find(|(name, _)| owner.as_ref() == Some(name)) else { continue };
        if links.relationships.iter().any(|(id, _)| chart(id.as_bytes()).is_some()) {
            *part = with_pictures(part, chart)?;
            changed = true;
        }
    }
    changed.then(|| rezip_parts(&parts).map_err(|e| anyhow!(e))).transpose()
}

fn with_pictures(part: &[u8], chart: impl Fn(&[u8]) -> Option<String>) -> Result<Vec<u8>> {
    let mut reader = Reader::from_reader(part);
    reader.config_mut().allow_dangling_amp = true;
    let mut writer = Writer::new(Vec::with_capacity(part.len()));
    loop {
        match reader.read_event()? {
            Event::Eof => return Ok(writer.into_inner()),
            Event::Empty(tag) if tag.local_name().as_ref() == b"chart" => {
                let id = tag.attributes().flatten().find(|attribute| attribute.key.local_name().as_ref() == b"id");
                let Some(name) = id.and_then(|id| chart(&id.value)) else {
                    writer.write_event(Event::Empty(tag))?;
                    continue;
                };
                let name = quick_xml::escape::escape(&name);
                let picture = format!("<pic:pic xmlns:pic=\"{DRAWING_PICTURE}\" xmlns:a=\"{DRAWING}\" xmlns:r=\"{RELATIONSHIPS}\"><pic:blipFill><a:blip r:embed=\"{name}\"/></pic:blipFill></pic:pic>");
                writer.write_event(Event::Text(BytesText::from_escaped(picture)))?;
            }
            event => writer.write_event(event)?,
        }
    }
}

impl Charts {
    pub fn open(docx: &[u8], layout: &DisplayList, packs: &FontPacks) -> Result<Charts> {
        let mut charts: Vec<(String, Size)> = Vec::new();
        for page in &layout.pages {
            let regions = [&page.header, &page.footer].into_iter().flatten().flat_map(|region| &region.primitives);
            let notes = page.note_areas.iter().flat_map(|area| &area.primitives);
            for primitive in page.primitives.iter().chain(regions).chain(notes) {
                let Primitive::Image(picture) = primitive else { continue };
                let (Some(name), Ok(frame)) = (part(picture), image_frame(picture)) else { continue };
                if !charts.iter().any(|(other, size)| other == name && *size == frame.size()) {
                    charts.push((name.to_owned(), frame.size()));
                }
            }
        }
        let wanted = |part: &str| ["word/charts/", "word/drawings/", "word/media/", "word/theme/", "[Content_Types].xml"].iter().any(|folder| part.starts_with(folder));
        let parts = unzip_parts_where(docx, MAX_TOTAL_UNCOMPRESSED_BYTES, wanted).map_err(|e| anyhow!(e))?;
        let slide = |(name, size): &(String, Size)| {
            let (width, height) = (emu(size.width), emu(size.height));
            Slide {
                namespaces: format!(" xmlns:a=\"{DRAWING}\" xmlns:c=\"{CHART}\" xmlns:r=\"{RELATIONSHIPS}\""),
                objects: format!("<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"2\" name=\"\"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"{width}\" cy=\"{height}\"/></p:xfrm><a:graphic><a:graphicData uri=\"{CHART}\"><c:chart r:id=\"chart\"/></a:graphicData></a:graphic></p:graphicFrame>"),
                links: format!("<Relationships xmlns=\"{PACKAGE}\"><Relationship Id=\"chart\" Type=\"{RELATIONSHIPS}/chart\" Target=\"{}\"/></Relationships>", quick_xml::escape::escape(&name.replacen("word/", "../", 1))),
            }
        };
        let largest = |a: Size, (_, b): &(String, Size)| Size::new(a.width.max(b.width), a.height.max(b.height));
        let size = charts.iter().fold(Size::ZERO, largest);
        let slides = slides::open(parts, charts.iter().map(slide).collect(), size, packs)?;
        Ok(Charts { slides, charts })
    }

    pub fn wants_cjk(&self) -> bool {
        self.slides.wants_cjk
    }

    /// Draws the chart that a picture stands for. False if it's a real picture.
    pub fn draw(&self, scene: &mut Scene, picture: &ImagePrimitive, skipped: &mut Skipped) -> Result<bool, String> {
        let Some(name) = part(picture) else { return Ok(false) };
        let frame = image_frame(picture)?;
        let slide = self.charts.iter().position(|(other, size)| other == name && *size == frame.size());
        let slide = slide.ok_or_else(|| format!("no slide for {name}"))?;
        let (chart, own) = self.slides.objects(slide, Rect::from_origin_size((0.0, 0.0), frame.size())).map_err(|e| format!("{e:#}"))?;
        scene.append(&chart, Some(Affine::translate(frame.origin().to_vec2())));
        skipped.add(own);
        Ok(true)
    }
}

/// The name of the chart that a picture stands for.
fn part(picture: &ImagePrimitive) -> Option<&str> {
    picture.relationship_id.as_deref().filter(|name| name.starts_with("word/"))
}
