//! Tab stops.

use std::collections::BTreeMap;

use anyhow::{Error, Result};
use docx_edit::{EditCtx, EditingDoc, ParaAttrDelta, ParaSelector, Patch, TabStop};
use serde_json::Value;

/// How far apart BetterOffice puts the default tab stops, in twips.
const DISTANCE: f64 = 720.0;
/// How far past the indent it puts them.
const REACH: f64 = 14_400.0;

/// Gives the paragraphs with tabs the same tab stops as in Word where BetterOffice has others:
/// - A paragraph with stops of its own also has the ones of its style. BetterOffice takes one or the other.
/// - A removed stop is one of a style. BetterOffice also removes the default stop at that place.
/// - The document says how far apart default stops are.
pub(crate) fn set_stops(doc: &EditingDoc, package: &Value) -> Result<()> {
    let distance = package["settings"]["defaultTabStop"].as_f64().filter(|distance| *distance > 0.0).unwrap_or(DISTANCE);
    let styles: BTreeMap<&str, &Value> = package["styles"]["styles"].as_array().into_iter().flatten().filter_map(|style| Some((style["styleId"].as_str()?, style))).collect();
    // Each change looks through the whole document, so paragraphs with the same tab stops share one.
    let mut changes: BTreeMap<String, (Vec<TabStop>, Vec<String>)> = BTreeMap::new();
    for story in doc.list_stories().stories {
        for paragraph in doc.paragraphs(&story.story).map_err(Error::msg)? {
            if !paragraph.text.contains('\t') {
                continue;
            }
            let property = |name: &str| serde_json::to_value(paragraph.properties.get(name));
            let own = property("tabs")?;
            let mut stops = BTreeMap::new();
            add_style_stops(&mut stops, &styles, property("pStyle")?.as_str(), 0);
            add_stops(&mut stops, &own);
            if distance != DISTANCE {
                let indent = property("indentLeft")?.as_f64().unwrap_or_default();
                let last = stops.last_key_value().map_or(indent, |(position, _)| indent.max(*position as f64));
                let mut position = ((last / distance).floor() + 1.0) * distance;
                while position <= indent + REACH {
                    stops.insert(position as i64, TabStop { pos: position, alignment: "left".into(), leader: None });
                    position += distance;
                }
            }
            let own = own.as_array().map_or(&[][..], Vec::as_slice);
            if stops.len() != own.len() || own.iter().any(|stop| stop["alignment"] == "clear") {
                let stops: Vec<TabStop> = stops.into_values().collect();
                changes.entry(format!("{stops:?}")).or_insert_with(|| (stops, Vec::new())).1.push(paragraph.para_id);
            }
        }
    }
    for (stops, paragraphs) in changes.into_values() {
        let tabs = ParaAttrDelta { tabs: Patch::Set(stops), ..ParaAttrDelta::default() };
        doc.set_paragraph_attrs(&EditCtx::local("", ""), &ParaSelector::Many(paragraphs), &tabs).map_err(Error::msg)?;
    }
    Ok(())
}

/// Adds the stops of a style and of the ones that it is based on.
fn add_style_stops(stops: &mut BTreeMap<i64, TabStop>, styles: &BTreeMap<&str, &Value>, style: Option<&str>, depth: usize) {
    if let Some(style) = style.and_then(|style| styles.get(style)).filter(|_| depth < styles.len()) {
        add_style_stops(stops, styles, style["basedOn"].as_str(), depth + 1);
        add_stops(stops, &style["pPr"]["tabs"]);
    }
}

fn add_stops(stops: &mut BTreeMap<i64, TabStop>, added: &Value) {
    for stop in added.as_array().into_iter().flatten() {
        let (Some(pos), Some(alignment)) = (stop["position"].as_f64(), stop["alignment"].as_str()) else {
            continue;
        };
        if alignment == "clear" {
            stops.remove(&(pos as i64));
        } else {
            stops.insert(pos as i64, TabStop { pos, alignment: alignment.into(), leader: stop["leader"].as_str().map(str::to_owned) });
        }
    }
}
