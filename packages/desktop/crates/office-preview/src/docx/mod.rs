//! Word (`document.worker.ts`): the editing engine seeds from the file, lays it out with measured
//! bundled faces, and builds its display list; each page then becomes a scene on request. After
//! BetterOffice's native viewer (`document.rs` `load_docx`, Apache-2.0).

mod charts;
mod fonts;
mod images;
mod paint;
mod scene;
mod tabs;

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::io::{Read, Write};

use anyhow::{Context, Result};
use docx_edit::layout_request::{measurement, region_layout_request};
use docx_edit::{EngineSession, seed_from_docx};
use docx_layout::display_list::{DisplayPage, Primitive};
use docx_parse::{S9ParseOptions, parse_docx_s9_wire};
use flate2::Compression;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, Writer};
use serde_json::{Value, json};

use crate::fonts::FontPacks;
use crate::shared::PageScene;
use crate::{PageInfo, cjk_requested};

/// More pages at once take less time, but more memory: about 10 MB for a page full of text.
const PAGES_AT_ONCE: usize = 48;

pub struct Docx {
    pages: Vec<Page>,
    fonts: fonts::FontRegistry,
    images: images::ImageRegistry,
    charts: Option<charts::Charts>,
    /// A requirement named a Chinese, Japanese or Korean script.
    pub wants_cjk: bool,
}

struct Page {
    info: PageInfo,
    /// Its display list, packed. Unpacked, the pages of a long document take more than a gigabyte.
    list: Vec<u8>,
}

impl Docx {
    pub fn open(bytes: &[u8], packs: &FontPacks) -> Result<Docx> {
        let bytes = corrected(bytes);
        let pictures = charts::as_pictures(&bytes).unwrap_or_default();
        let file = &bytes;
        let bytes = pictures.as_deref().unwrap_or(file);
        let engine = EngineSession::new(0x0056_454c_4c4f);
        seed_from_docx(engine.doc(), bytes).map_err(anyhow::Error::msg)?;
        let package = package(bytes)?;
        tabs::set_stops(engine.doc(), &package)?;
        let mut request = region_layout_request(&package, 24.0);
        request["measurement"] = measurement(&package);
        drop(package);
        let requirements: Value = serde_json::from_str(&engine.layout_font_requirements_json(&request.to_string()).map_err(anyhow::Error::msg)?)?;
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
        request["measurement"]["fontChains"] = json!(fonts.chain_ids);
        engine.layout_document_with_regions_retained(&request.to_string()).map_err(anyhow::Error::msg)?;
        let mut pages = Vec::new();
        let mut used = Vec::new();
        for_each_page(&engine, &fonts.chain_ids, |page| {
            if pictures.is_some() {
                charts::find(page, &mut used);
            }
            pages.push(Page { info: page_info(page), list: pack(page)? });
            Ok(())
        })?;
        drop(_clear_measure_fonts);
        drop(engine);
        let images = images::ImageRegistry::load(bytes, packs)?;
        // Without the slides, the page counts the charts as pictures that it can't draw.
        let charts = pictures.as_ref().and_then(|_| charts::Charts::open(file, used, packs).ok());
        let wants_cjk = wants_cjk || charts.as_ref().is_some_and(charts::Charts::wants_cjk);
        Ok(Docx { pages, fonts, images, charts, wants_cjk })
    }

    pub fn pages(&self) -> Vec<PageInfo> {
        self.pages.iter().map(|page| page.info.clone()).collect()
    }

    pub fn scene(&self, page: usize) -> Result<PageScene> {
        let page = unpack(&self.pages.get(page).context("page out of range")?.list)?;
        scene::translate_page(&page, &self.fonts, &self.images, self.charts.as_ref())
    }
}

/// The size of a page, and the links on it.
fn page_info(page: &DisplayPage) -> PageInfo {
    let px = |n: &serde_json::Number| n.as_f64().unwrap_or(0.0);
    // Keep the same baseline bounds as scene::draw_text. Do not
    // create a hit area for a transformed or invisible run.
    let links = page.primitives.iter().filter_map(|primitive| {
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
    PageInfo { width: px(&page.width), height: px(&page.height), links, ..PageInfo::default() }
}

fn pack(page: &DisplayPage) -> Result<Vec<u8>> {
    let mut packed = DeflateEncoder::new(Vec::new(), Compression::fast());
    packed.write_all(&serde_json::to_vec(page)?)?;
    Ok(packed.finish()?)
}

fn unpack(packed: &[u8]) -> Result<DisplayPage> {
    let mut page = Vec::new();
    DeflateDecoder::new(packed).read_to_end(&mut page)?;
    Ok(serde_json::from_slice(&page)?)
}

/// `bytes` without what BetterOffice reads wrong:
/// - The marks that force the direction of characters (`w:bdo` and `w:dir`). It skips the text inside them. Hebrew and
///   Arabic text is read and shown right without them.
/// - The tints and shades of theme colours. It mixes the colour with white or black, and Word changes its lightness. Word
///   stores the colour that it shows next to them.
/// - Automatic text colour. It keeps the colour of the style, unless the tag says that there is no theme colour.
pub(crate) fn corrected(bytes: &[u8]) -> Cow<'_, [u8]> {
    fn correct(part: &[u8]) -> Option<Vec<u8>> {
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
                Event::Empty(tag) if let Some(tag) = with_shown_colors(&tag) => {
                    changed = true;
                    writer.write_event(Event::Empty(tag)).ok()?;
                }
                event => writer.write_event(event).ok()?,
            }
        }
    }
    rewritten(bytes, correct).map_or(Cow::Borrowed(bytes), Cow::Owned)
}

/// The tag with the colours that Word shows, or None if BetterOffice reads them right.
fn with_shown_colors(tag: &BytesStart) -> Option<BytesStart<'static>> {
    let value = |name: &str| tag.try_get_attribute(name).ok().flatten().map(|attribute| attribute.value);
    let text = tag.name().as_ref() == b"w:color";
    if text && value("w:themeColor").is_none() && value("w:val").as_deref() == Some(b"auto") {
        let mut tag = tag.to_owned();
        tag.push_attribute(("w:themeColor", "none"));
        return Some(tag.into_owned());
    }
    if !tag.windows(5).any(|name| name == b"theme") {
        return None;
    }
    let shown = |name: &str| value(name).is_some_and(|color| color.len() == 6 && color.iter().all(u8::is_ascii_hexdigit));
    let tinted = [["w:themeColor", "w:themeTint", "w:themeShade"], ["w:themeFill", "w:themeFillTint", "w:themeFillShade"]];
    let color = if text { "w:val" } else { "w:color" };
    let dropped: Vec<&str> = tinted.into_iter().zip([color, "w:fill"]).filter(|([_, tint, shade], own)| (value(tint).is_some() || value(shade).is_some()) && shown(own)).flat_map(|(names, _)| names).collect();
    if dropped.is_empty() {
        return None;
    }
    let mut kept = tag.to_owned();
    kept.clear_attributes();
    kept.extend_attributes(tag.attributes().flatten().filter(|attribute| !dropped.iter().any(|name| name.as_bytes() == attribute.key.as_ref())));
    Some(kept.into_owned())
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

/// Calls `each` with every page as laid out. The pages are drawn up some at a time, because a long document takes several
/// gigabytes at once.
fn for_each_page(engine: &EngineSession, font_chains: &BTreeMap<String, Vec<u32>>, mut each: impl FnMut(&DisplayPage) -> Result<()>) -> Result<()> {
    let mut extras = json!({ "fontChains": font_chains });
    if let Some(regions) = engine.retained_headers_footers_json().map_err(anyhow::Error::msg)? {
        extras["headersFooters"] = serde_json::from_str(&regions)?;
    }
    engine.set_display_window(Some(0..0));
    engine.build_display_list_frame(&extras.to_string(), 0).map_err(anyhow::Error::msg)?;
    let count = engine.with_display_list(|list| list.pages.len()).context("the document produced no display list")?;
    let numbers: Vec<usize> = (0..count).collect();
    // The engine numbers its frames, and takes pages back only from a caller that has the last one. It keeps a table that
    // goes on over many pages for as long as one of them is there, so pages go back after the next ones are drawn up.
    let mut frame = 1;
    let mut last: &[usize] = &[];
    for some in numbers.chunks(PAGES_AT_ONCE) {
        engine.build_display_pages_frame(some, frame).map_err(anyhow::Error::msg)?;
        engine.release_display_pages_frame(last, frame + 1).map_err(anyhow::Error::msg)?;
        engine.with_display_list(|list| some.iter().try_for_each(|&page| each(&list.pages[page]))).transpose()?;
        frame += 2;
        last = some;
    }
    Ok(())
}

/// What BetterOffice needs to know to lay out the document: its sections, notes, styles, theme and settings.
fn package(bytes: &[u8]) -> Result<Value> {
    let mut package = parse_docx_s9_wire(bytes, S9ParseOptions::default())?.document.package;
    // These can be large, and the layout reads them from the document.
    package.document.content.clear();
    package.media_entries.clear();
    Ok(serde_json::to_value(package)?)
}
