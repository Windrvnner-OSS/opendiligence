//! Pictures, text boxes and other shapes on a sheet, for which BetterOffice's Excel packages have no code. Its PowerPoint
//! packages draw the same kinds of objects, so they become slides of the sheet's size.
use anyhow::{Context, Result, anyhow};
use docx_parse::relationships::{parse_relationships, resolve_relative_path};
use docx_parse::xml::{ParseBudget, ParseLimits, XmlElement, XmlNode, parse_xml};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, rezip_parts, unzip_parts_where};
use vello::kurbo::{Point, Rect};

use super::LAST_CELL;
use crate::fonts::FontPacks;
use crate::pptx::{EMU_PER_PX, Pptx};

#[derive(Default)]
pub struct Drawings {
    pub slides: Option<Pptx>,
    /// For each slide, the place of the first chart that can lie over its objects.
    pub places: Vec<usize>,
    /// The places of charts within a group, which the slides draw.
    pub grouped: Vec<usize>,
    /// Where the last object or chart ends.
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
        let (mut slides, mut covered) = (Vec::<String>::new(), true);
        // Counts objects and charts as BetterOffice does.
        let mut place = 0;
        for child in root.child_elements() {
            // Excel wraps what older versions can't show. The parser of the slides takes the replacement for these too.
            let wrapped = child.local_name() == "AlternateContent";
            place += usize::from(!wrapped && child.local_name().ends_with("Anchor"));
            let anchors = if wrapped { child.child_by_local_name("Fallback").map(|old| old.child_elements().collect()).unwrap_or_default() } else { vec![child] };
            for anchor in anchors {
                let Some(area) = area(anchor, &cell)? else { continue };
                let object = anchor.child_elements().find(|child| !["from", "to", "pos", "ext", "clientData"].contains(&child.local_name()));
                if let Some(object) = object.filter(|object| !hidden(object)) {
                    drawings.end = Point::new(drawings.end.x.max(area.x1), drawings.end.y.max(area.y1));
                    let chart = object.find_deep("c", "chart").is_some();
                    if chart && object.local_name() != "grpSp" {
                        covered = true;
                        continue;
                    }
                    if chart && !wrapped {
                        drawings.grouped.push(place - 1);
                    }
                    if std::mem::take(&mut covered) {
                        slides.push(String::new());
                        drawings.places.push(place);
                    }
                    let mut object = object.clone();
                    put(&mut object, area, &mut budget)?;
                    slides.last_mut().context("no slide")?.push_str(&object.to_xml());
                }
            }
        }
        if slides.is_empty() {
            return Ok(drawings);
        }

        let targets = parse_relationships(&links, part, &mut budget)?;
        let targets: Vec<_> = targets.values().filter_map(|link| resolve_relative_path(part, &link.target).ok()).collect();
        // The pictures of a SmartArt diagram hang on its own parts.
        let diagram = targets.iter().any(|target| target.starts_with("xl/diagrams/"));
        let mut deck = parts(&|name| {
            let folder = |folders: &[&str]| folders.iter().any(|folder| name.starts_with(folder));
            targets.iter().any(|target| target == name) || folder(&["xl/theme/", "[Content_Types].xml"]) || diagram && folder(&["xl/diagrams/", "xl/media/"])
        })?;
        // All in the folder that a presentation has them in, so that they lead to the same parts.
        deck.iter_mut().for_each(|(name, _)| *name = name.replacen("xl/", "ppt/", 1));
        let links = String::from_utf8(links)?.replace("\"/xl/", "\"/ppt/");
        let namespaces: String = root.attributes.iter().filter(|(name, _)| name.starts_with("xmlns")).map(|(name, value)| format!(" {name}=\"{value}\"")).collect();
        let (mut list, mut list_links) = (String::new(), String::new());
        for (i, objects) in slides.iter().enumerate() {
            list.push_str(&format!("<p:sldId id=\"{}\" r:id=\"slide{i}\"/>", 256 + i));
            list_links.push_str(&format!("<Relationship Id=\"slide{i}\" Type=\"{RELATIONSHIPS}/slide\" Target=\"drawings/slide{i}.xml\"/>"));
            let slide = format!("<p:sld xmlns:p=\"{PRESENTATION}\"{namespaces}><p:cSld><p:spTree>{objects}</p:spTree></p:cSld></p:sld>");
            deck.push((format!("ppt/drawings/slide{i}.xml"), slide.into_bytes()));
            deck.push((format!("ppt/drawings/_rels/slide{i}.xml.rels"), links.clone().into_bytes()));
        }
        let (width, height) = (emu(drawings.end.x).max(1), emu(drawings.end.y).max(1));
        // Text without a size has 11 points in Excel.
        let deck_list = format!("<p:presentation xmlns:p=\"{PRESENTATION}\" xmlns:a=\"{DRAWING}\" xmlns:r=\"{RELATIONSHIPS}\"><p:sldIdLst>{list}</p:sldIdLst><p:sldSz cx=\"{width}\" cy=\"{height}\"/><p:defaultTextStyle><a:defPPr><a:defRPr sz=\"1100\"/></a:defPPr></p:defaultTextStyle></p:presentation>");
        deck.push(("ppt/presentation.xml".into(), deck_list.into_bytes()));
        deck.push(("ppt/_rels/presentation.xml.rels".into(), format!("<Relationships xmlns=\"{PACKAGE}\">{list_links}</Relationships>").into_bytes()));
        let deck = rezip_parts(&deck).map_err(|e| anyhow!(e))?;
        drawings.slides = Some(Pptx::open(&deck, packs)?);
        Ok(drawings)
    }
}

const PRESENTATION: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const RELATIONSHIPS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE: &str = "http://schemas.openxmlformats.org/package/2006/relationships";

fn emu(px: f64) -> i64 {
    (px * EMU_PER_PX).round() as i64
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
