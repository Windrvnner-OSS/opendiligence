//! Word (`document.worker.ts`): the editing engine seeds from the file, lays it out with measured
//! bundled faces, and builds its display list; each page then becomes a scene on request. After
//! BetterOffice's native viewer (`document.rs` `load_docx`, Apache-2.0).

mod charts;
mod fonts;
mod images;
mod paint;
mod scene;

use std::borrow::Cow;
use std::collections::BTreeMap;

use anyhow::{Context, Result};
use docx_edit::{EngineSession, seed_from_docx};
use docx_layout::display_list::{DisplayList, Primitive};
use docx_parse::{S9PackageWire, S9ParseOptions, parse_docx_s9_wire};
use quick_xml::{Reader, Writer, events::Event};
use serde_json::{Value, json};

use crate::fonts::FontPacks;
use crate::shared::PageScene;
use crate::{PageInfo, cjk_requested};

pub struct Docx {
    display_list: DisplayList,
    fonts: fonts::FontRegistry,
    images: images::ImageRegistry,
    charts: Option<charts::Charts>,
    /// A requirement named a Chinese, Japanese or Korean script.
    pub wants_cjk: bool,
}

impl Docx {
    pub fn open(bytes: &[u8], packs: &FontPacks) -> Result<Docx> {
        let bytes = undirected(bytes);
        let pictures = charts::as_pictures(&bytes).unwrap_or_default();
        let file = &bytes;
        let bytes = pictures.as_deref().unwrap_or(file);
        let package = parse_docx_s9_wire(bytes, S9ParseOptions::default())?.document.package;
        let engine = EngineSession::new(0x0056_454c_4c4f);
        seed_from_docx(engine.doc(), bytes).map_err(anyhow::Error::msg)?;
        let probe = region_request(&package, None)?;
        let requirements: Value = serde_json::from_str(&engine.layout_font_requirements_json(&probe.to_string()).map_err(anyhow::Error::msg)?)?;
        let wants_cjk = requirements.as_array().into_iter().flatten().flat_map(|r| r["scripts"].as_array().into_iter().flatten()).any(|s| s.as_str().is_some_and(cjk_requested));
        struct MeasureFontsGuard;
        impl Drop for MeasureFontsGuard {
            fn drop(&mut self) {
                // Release thread-local measurement font copies & extent cache as soon as layout ends.
                docx_layout::clear_measure_fonts();
            }
        }
        let _clear_measure_fonts = MeasureFontsGuard;
        let fonts = fonts::FontRegistry::load(&requirements, packs)?;
        let request = region_request(&package, Some(&fonts.chain_ids))?;
        engine.layout_document_with_regions_retained_json(&request.to_string()).map_err(anyhow::Error::msg)?;
        engine.build_display_list_frame(&json!({ "fontChains": fonts.chain_ids }).to_string(), 0).map_err(anyhow::Error::msg)?;
        engine.apply_and_layout("body", 0).map_err(anyhow::Error::msg)?;
        let display_list = engine.with_display_list(Clone::clone).context("the document produced no display list")?;
        drop(_clear_measure_fonts);
        let images = images::ImageRegistry::load(bytes, packs)?;
        // Without the slides, the page counts the charts as pictures that it can't draw.
        let charts = pictures.as_ref().and_then(|_| charts::Charts::open(file, &display_list, packs).ok());
        let wants_cjk = wants_cjk || charts.as_ref().is_some_and(charts::Charts::wants_cjk);
        Ok(Docx { display_list, fonts, images, charts, wants_cjk })
    }

    pub fn pages(&self) -> Vec<PageInfo> {
        let px = |n: &serde_json::Number| n.as_f64().unwrap_or(0.0);
        self.display_list.pages.iter().map(|p| {
            // Keep the same baseline bounds as scene::draw_text. Do not
            // create a hit area for a transformed or invisible run.
            let links = p.primitives.iter().filter_map(|primitive| {
                let attrs = paint::primitive_attrs(primitive);
                let url = office_protocol::link_url_parts(attrs.href.as_deref(), None)?;
                if attrs.hidden_object == Some(true) || paint::primitive_opacity(primitive).ok()? <= 0.0 {
                    return None;
                }
                let rect = match primitive {
                    Primitive::GlyphRun(run) if !run.hidden && run.rotation_deg.is_none() => {
                        let r = paint::glyph_bounds(run).ok()?;
                        [r.x0, r.y0, r.width(), r.height()]
                    }
                    Primitive::Text(run) if !run.hidden && !run.text.trim().is_empty() && run.rotation_deg.is_none() => {
                        let size = fonts::font_size(&run.font)?;
                        [px(&run.x), px(&run.baseline_y) - size * 0.8, px(&run.width), size * 1.2]
                    }
                    _ => return None,
                };
                Some((rect, url))
            }).collect();
            PageInfo { width: px(&p.width), height: px(&p.height), links, ..PageInfo::default() }
        }).collect()
    }

    pub fn scene(&self, page: usize) -> Result<PageScene> {
        let page = self.display_list.pages.get(page).context("page out of range")?;
        scene::translate_page(page, &self.fonts, &self.images, self.charts.as_ref())
    }
}

/// `bytes` without the marks that force the direction of characters (`w:bdo` and `w:dir`). BetterOffice skips the text
/// inside them. Hebrew and Arabic text is read and shown right without them.
pub(crate) fn undirected(bytes: &[u8]) -> Cow<'_, [u8]> {
    fn unmark(part: &[u8]) -> Option<Vec<u8>> {
        let mark = |name: &[u8]| matches!(name, b"w:bdo" | b"w:dir");
        let mut reader = Reader::from_reader(part);
        reader.config_mut().allow_dangling_amp = true;
        let mut writer = Writer::new(Vec::with_capacity(part.len()));
        let mut changed = false;
        loop {
            match reader.read_event().ok()? {
                Event::Eof => return changed.then(|| writer.into_inner()),
                Event::Start(tag) | Event::Empty(tag) if mark(tag.name().as_ref()) => changed = true,
                Event::End(tag) if mark(tag.name().as_ref()) => {}
                event => writer.write_event(event).ok()?,
            }
        }
    }
    rewritten(bytes, unmark).map_or(Cow::Borrowed(bytes), Cow::Owned)
}

/// The file with `rewrite` applied to the parts with its text, or None if that changes nothing.
pub(crate) fn rewritten(bytes: &[u8], rewrite: impl Fn(&[u8]) -> Option<Vec<u8>>) -> Option<Vec<u8>> {
    let mut parts = ooxml_opc::unzip_parts(bytes).ok()?;
    let mut changed = false;
    for (_, part) in parts.iter_mut().filter(|(name, _)| name.starts_with("word/") && name.ends_with(".xml")) {
        if let Some(rewritten) = rewrite(part) {
            changed = true;
            *part = rewritten;
        }
    }
    changed.then(|| ooxml_opc::rezip_parts(&parts).ok()).flatten()
}

/// The region layout's request (`buildResidentRegionLayoutRequest`): the document's sections and
/// the final one, its normal footnotes and endnotes, and with `font_chains` the measurement.
fn region_request(package: &S9PackageWire, font_chains: Option<&BTreeMap<String, Vec<u32>>>) -> Result<Value> {
    let body = &package.document;
    let mut sections = body
        .sections
        .as_deref()
        .unwrap_or_default()
        .iter()
        .map(|section| {
            let properties = serde_json::to_value(&section.properties)?;
            let id = section.id.clone().or_else(|| properties["sectionId"].as_str().map(str::to_owned));
            Ok(json!({ "sectionId": id, "properties": properties }))
        })
        .collect::<Result<Vec<_>>>()?;
    let last = body.final_section_properties.as_ref().map(serde_json::to_value).transpose()?.unwrap_or_else(|| json!({}));
    sections.push(json!({ "sectionId": last["sectionId"].as_str(), "properties": last }));
    let watermark = sections.last().and_then(|s| s["properties"].get("watermark")).cloned().unwrap_or(Value::Null);
    let mut notes = Vec::new();
    for (list, kind) in [(package.footnotes.as_deref(), "footnote"), (package.endnotes.as_deref(), "endnote")] {
        notes.extend(list.unwrap_or_default().iter().filter(|n| !n.is_separator()).map(|n| json!({ "id": n.id as i64, "noteKind": kind, "height": 0 })));
    }
    let compat = &package.settings.compatibility_flags;
    let mut request = json!({
        "bodyStory": "body",
        "options": { "pageGap": 24 },
        "regions": { "sections": sections, "settings": package.settings, "watermark": watermark },
        "notes": { "contents": notes },
        "renderEnv": {}
    });
    if let Some(chains) = font_chains {
        request["measurement"] = json!({
            "fontChains": chains,
            "defaults": { "fontSize": 11, "fontFamily": "Calibri" },
            "compat": { "noLeading": compat.no_leading, "doNotExpandShiftReturn": compat.do_not_expand_shift_return },
            "authoritativeShaping": true
        });
    }
    Ok(request)
}
