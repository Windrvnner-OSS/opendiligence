//! The pictures, text boxes, charts and other shapes of a sheet. They become a slide of its size.
use anyhow::{Context, Result, anyhow};
use docx_parse::relationships::{parse_relationships, resolve_relative_path};
use docx_parse::xml::{ParseBudget, ParseLimits, XmlElement, XmlNode, parse_xml};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, unzip_parts_where};
use vello::kurbo::{Point, Rect};

use super::LAST_CELL;
use crate::fonts::FontPacks;
use crate::pptx::{EMU_PER_PX, Pptx};
use crate::slides::{self, PACKAGE, Slide, emu};

#[derive(Default)]
pub struct Drawings {
    pub slide: Option<Pptx>,
    /// Where the last object ends.
    pub end: Point,
}

impl Drawings {
    /// The objects in `part`, a drawing of the workbook `file`. `cell` gives the area of a cell of its sheet.
    pub fn open(file: &[u8], part: &str, packs: &FontPacks, cell: impl Fn(u32, u32) -> Result<Rect>) -> Result<Drawings> {
        let parts = |wanted: &dyn Fn(&str) -> bool| unzip_parts_where(file, MAX_TOTAL_UNCOMPRESSED_BYTES, wanted).map_err(|e| anyhow!(e));
        let limits = ParseLimits::default();
        let mut budget = ParseBudget::new(&limits);
        let (folder, name) = part.rsplit_once('/').context("A drawing without a folder.")?;
        let links = parts(&|part| part == format!("{folder}/_rels/{name}.rels"))?.pop().map_or_else(|| format!("<Relationships xmlns=\"{PACKAGE}\"/>").into_bytes(), |(_, links)| links);
        let (_, data) = parts(&|name| name == part)?.pop().context("The drawing is missing.")?;
        let document = parse_xml(&data, part, &mut budget)?;
        let root = document.root().context("The drawing is empty.")?;

        let mut drawings = Drawings::default();
        let mut objects = String::new();
        // Excel wraps what older versions can't show. The parser of the slides takes the replacement for these too.
        let old = |wrapped: &XmlElement| wrapped.child_by_local_name("Fallback").map(|old| old.child_elements().cloned().collect()).unwrap_or_default();
        let anchors = root.child_elements().flat_map(|child| if child.local_name() == "AlternateContent" { old(child) } else { vec![child.clone()] });
        for anchor in anchors {
            let Some(area) = area(&anchor, &cell)? else { continue };
            let object = anchor.child_elements().find(|child| !["from", "to", "pos", "ext", "clientData"].contains(&child.local_name()));
            if let Some(object) = object.filter(|object| !hidden(object)) {
                drawings.end = Point::new(drawings.end.x.max(area.x1), drawings.end.y.max(area.y1));
                let mut object = object.clone();
                put(&mut object, area, &mut budget)?;
                objects.push_str(&object.to_xml());
            }
        }
        if objects.is_empty() {
            return Ok(drawings);
        }

        let targets = parse_relationships(&links, part, &mut budget)?;
        let targets: Vec<_> = targets.values().filter_map(|link| resolve_relative_path(part, &link.target).ok()).collect();
        // The pictures of a SmartArt diagram hang on its own parts.
        let diagram = targets.iter().any(|target| target.starts_with("xl/diagrams/"));
        let parts = parts(&|name| {
            let folder = |folders: &[&str]| folders.iter().any(|folder| name.starts_with(folder));
            targets.iter().any(|target| target == name) || folder(&["xl/theme/", "[Content_Types].xml"]) || diagram && folder(&["xl/diagrams/", "xl/media/"])
        })?;
        let namespaces = root.attributes.iter().filter(|(name, _)| name.starts_with("xmlns")).map(|(name, value)| format!(" {name}=\"{value}\"")).collect();
        let links = String::from_utf8(links)?.replace("\"/xl/", "\"/ppt/");
        drawings.slide = Some(slides::open(parts, vec![Slide { namespaces, objects, links }], drawings.end.to_vec2().to_size(), packs)?);
        Ok(drawings)
    }
}

fn hidden(object: &XmlElement) -> bool {
    let properties = object.child_elements().find_map(|child| child.child_by_local_name("cNvPr"));
    properties.is_some_and(|properties| properties.parse_boolean_attribute(None, "hidden") == Some(true))
}

/// The area of the sheet that an anchor covers.
fn area(anchor: &XmlElement, cell: &impl Fn(u32, u32) -> Result<Rect>) -> Result<Option<Rect>> {
    let number = |element: &XmlElement, name: &str| element.child_by_local_name(name).and_then(|child| child.text_content().trim().parse::<f64>().ok());
    let corner = |name: &str| -> Result<Option<Point>> {
        let Some(at) = anchor.child_by_local_name(name) else { return Ok(None) };
        let (Some(row), Some(col)) = (number(at, "row"), number(at, "col")) else { return Ok(None) };
        let cell = cell((row as u32).min(LAST_CELL[0]), (col as u32).min(LAST_CELL[1]))?;
        let within = |offset: &str, size: f64| (number(at, offset).unwrap_or_default() / EMU_PER_PX).clamp(0.0, size);
        Ok(Some(Point::new(cell.x0 + within("colOff", cell.width()), cell.y0 + within("rowOff", cell.height()))))
    };
    let pair = |name: &str, x: &str, y: &str| {
        let element = anchor.child_by_local_name(name)?;
        let number = |name: &str| Some(element.attribute(None, name)?.parse::<f64>().ok()? / EMU_PER_PX);
        Some((number(x)?, number(y)?))
    };
    let start = corner("from")?.or(pair("pos", "x", "y").map(Point::from));
    let Some(start) = start else { return Ok(None) };
    let end = corner("to")?.or(pair("ext", "cx", "cy").map(|size| start + size));
    Ok(end.map(|end| Rect::new(start.x, start.y, end.x.max(start.x), end.y.max(start.y))))
}

/// Gives an object the place of its anchor, which Excel goes by. Its own is a copy, which some apps leave out.
fn put(object: &mut XmlElement, area: Rect, budget: &mut ParseBudget) -> Result<()> {
    if ["AlternateContent", "Choice", "Fallback"].contains(&object.local_name()) {
        return object.children.iter_mut().try_for_each(|node| if let XmlNode::Element(child) = node { put(child, area, budget) } else { Ok(()) });
    }
    let named = |node: &XmlNode, names: &[&str]| matches!(node, XmlNode::Element(child) if names.contains(&child.local_name()));
    let properties = object.children.iter_mut().find_map(|node| match node {
        XmlNode::Element(child) if ["spPr", "grpSpPr"].contains(&child.local_name()) => Some(child),
        _ => None,
    });
    let own = match properties {
        Some(properties) => &mut properties.children,
        None => &mut object.children,
    };
    let old = own.iter().position(|node| named(node, &["xfrm"])).map(|at| own.remove(at));
    let (attributes, inner) = match old {
        Some(XmlNode::Element(old)) => (old.attributes, old.children),
        _ => Default::default(),
    };
    // The anchor of an object that lies on its side is its area as it lies.
    let turn = attributes.get("rot").and_then(|turn| turn.parse::<f64>().ok()).unwrap_or_default() / 60_000.0;
    let on_side = (45.0..135.0).contains(&turn.rem_euclid(180.0));
    let (width, height) = if on_side { (area.height(), area.width()) } else { (area.width(), area.height()) };
    let start = area.center() - (width / 2.0, height / 2.0);
    let place = format!("<a:xfrm><a:off x=\"{}\" y=\"{}\"/><a:ext cx=\"{}\" cy=\"{}\"/></a:xfrm>", emu(start.x), emu(start.y), emu(width), emu(height));
    let mut place = parse_xml(place.as_bytes(), "", budget)?.roots.pop().context("no place")?;
    place.attributes = attributes;
    // Of a group: where its objects lie within it.
    place.children.extend(inner.into_iter().filter(|node| named(node, &["chOff", "chExt"])));
    own.insert(0, XmlNode::Element(place));
    Ok(())
}
