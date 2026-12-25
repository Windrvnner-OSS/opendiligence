//! Bounded image decoding and decoded-RGBA LRU shared by Word and PowerPoint previews.
//!
//! Keeps embedded OOXML media compact as encoded bytes until a page or slide actually renders,
//! caps individual decoded bitmaps to [`MAX_DECODED_PIXELS`] (downscaling oversized photos
//! proportionally while preserving normalized crop coordinates), and bounds resident decoded RGBA8
//! buffers per open document to [`DECODED_IMAGE_CACHE_BYTES`]. BetterOffice draws the drawings among
//! them: EMF, WMF and SVG.

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::Cursor;
use std::sync::Arc;

use betteroffice_fonts::LastResortOffice;
use docx_raster::{MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS};
use image::ImageDecoder as _;
use image::imageops::FilterType;
use image::{DynamicImage, RgbaImage};
use ooxml_raster::downscale::{decode_reduced, reduced_cost};
use ooxml_raster::svg::{self, usvg::{fontdb, roxmltree}};
use sha2::{Digest as _, Sha256};
use vello::peniko::{Blob, ImageAlphaType, ImageData, ImageFormat};

use crate::fonts::FontPacks;

/// Keys longer than this (such as multi-megabyte inline `data:` URLs) are hashed before storing
/// in the LRU map so encoded payloads are never retained as map keys.
const MAX_RAW_KEY_BYTES: usize = 256;

/// Maximum decoded RGBA8 bytes kept resident in a single document's lazy media cache (`16 MiB`).
pub const DECODED_IMAGE_CACHE_BYTES: usize = 16 * 1024 * 1024;

/// Safe decoded pixel ceiling per embedded image (`4 Mi` pixels = `16 MiB` RGBA8 max, e.g.
/// `2048 x 2048`). Oversized photos are downscaled proportionally so a single high-resolution
/// camera image cannot blow up preview RAM.
pub const MAX_DECODED_PIXELS: u64 = 4_194_304;

/// The most work for the text of a drawing: about a second.
const MAX_TEXT_WORK: usize = 16 << 20;

/// Maximum decoded side length (matches the compositor's `4096 px` surface ceiling).
pub const MAX_DECODED_DIM: u32 = 4096;

/// Cap on cached negative decode error entries per document.
const MAX_ERROR_ENTRIES: usize = 128;

/// Decodes an embedded image with decompression-bomb guards, EXIF orientation, and proportional
/// downscaling to [`MAX_DECODED_PIXELS`] / [`MAX_DECODED_DIM`]. `packs` has the fonts of a drawing.
pub fn decode_image(bytes: &[u8], label: &str, packs: &FontPacks) -> Result<ImageData, String> {
    let mut image = match drawing(bytes, packs) {
        Some(image) => image.map_err(|e| format!("drawing {label} can't be drawn: {e}"))?,
        None => photo(bytes, label)?,
    };
    let (w, h) = (image.width(), image.height());
    if u64::from(w) * u64::from(h) > MAX_DECODED_PIXELS || w > MAX_DECODED_DIM || h > MAX_DECODED_DIM
    {
        let scale_area = (MAX_DECODED_PIXELS as f64 / (f64::from(w) * f64::from(h))).sqrt();
        let scale_dim = f64::from(MAX_DECODED_DIM) / f64::from(w.max(h));
        let scale = scale_area.min(scale_dim).min(1.0);
        let nw = (f64::from(w) * scale).floor().max(1.0) as u32;
        let nh = (f64::from(h) * scale).floor().max(1.0) as u32;
        image = image.resize(nw, nh, FilterType::Triangle);
    }
    let rgba = image.into_rgba8();
    let (width, height) = rgba.dimensions();
    Ok(ImageData {
        data: Blob::from(rgba.into_raw()),
        format: ImageFormat::Rgba8,
        alpha_type: ImageAlphaType::Alpha,
        width,
        height,
    })
}

/// An EMF, WMF or SVG drawing.
fn drawing(bytes: &[u8], packs: &FontPacks) -> Option<Result<DynamicImage, String>> {
    let drawn = if ooxml_metafile::is_metafile(bytes) {
        match ooxml_metafile::to_svg(bytes) {
            Ok(drawing) => read(&drawing.markup).and_then(|document| whole(&document, drawing.width, drawing.height, packs)),
            Err(refusal) => return Some(Err(refusal.0)),
        }
    } else if svg::looks_like_svg(bytes) {
        svg::parse_within(bytes, MAX_DECODED_PIXELS).and_then(|checked| {
            // `parse_within` leaves the text and the photos of an SVG out. It has checked all of
            // it by now, so it can be drawn whole.
            let document = read(std::str::from_utf8(bytes).unwrap_or_default())?;
            if !document.descendants().any(|node| matches!(node.tag_name().name(), "text" | "image")) {
                return Ok(checked);
            }
            let (width, height) = checked.intrinsic();
            whole(&document, width.into(), height.into(), packs)
        })
    } else {
        return None;
    };
    let image = drawn.and_then(|drawn| {
        if drawn.pixels() > MAX_IMAGE_PIXELS {
            return Err(svg::SvgRefusal::RasterTooLarge);
        }
        let (pixels, size) = drawn.render()?;
        RgbaImage::from_raw(size.width(), size.height(), pixels).map(DynamicImage::from).ok_or(svg::SvgRefusal::RasterTooLarge)
    });
    Some(image.map_err(|refusal| format!("{refusal:?}")))
}

fn read(markup: &str) -> Result<roxmltree::Document<'_>, svg::SvgRefusal> {
    roxmltree::Document::parse(markup).map_err(|_| svg::SvgRefusal::Unparsable)
}

/// All of an SVG, with up to four times its own size so that it stays sharp.
fn whole(document: &roxmltree::Document<'_>, width: f64, height: f64, packs: &FontPacks) -> Result<svg::SvgImage, svg::SvgRefusal> {
    let texts: Vec<_> = document.descendants().filter(|node| node.tag_name().name() == "text").collect();
    let letters = |text: &roxmltree::Node<'_, '_>| text.descendants().filter(|node| node.is_text()).filter_map(|node| node.text()).map(str::len).sum::<usize>();
    // The time for a text grows with the square of its length, and more so with that of its parts.
    let work = texts.iter().map(|text| letters(text) * (letters(text) / 64 + text.descendants().count() * 4)).sum::<usize>();
    if work > MAX_TEXT_WORK {
        return Err(svg::SvgRefusal::RenderTooCostly);
    }
    let markup = &document.input_text()[document.root_element().range()];
    let scale = (MAX_DECODED_PIXELS as f64 / (width * height)).sqrt().min(f64::from(MAX_DECODED_DIM) / width.max(height)).min(4.0);
    let (w, h) = (width * scale, height * scale);
    let sized = format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {width} {height}" preserveAspectRatio="none">{markup}</svg>"#);
    let text: String = texts.iter().flat_map(|text| text.descendants()).filter(|node| node.is_text()).filter_map(|node| node.text()).collect();
    let fonts = (!texts.is_empty()).then(|| fonts(markup, &text, packs));
    svg::parse_metafile_within(sized.as_bytes(), MAX_IMAGE_PIXELS, svg::MAX_SVG_RENDER_WORK, fonts)
}

/// The fonts of an SVG with `text`, under the names that it has for them.
fn fonts(markup: &str, text: &str, packs: &FontPacks) -> Arc<fontdb::Database> {
    let mut fonts = fontdb::Database::new();
    let scripts = if text.is_ascii() { Vec::new() } else { ooxml_text::paragraph_scripts_with_han_fallback([text], true) };
    let mut seen = Vec::new();
    // `font-family="…"` or, in a style, `font-family: …;`. Text without a font has Times New Roman.
    let lists = markup.split("font-family").skip(1).filter_map(|rest| match rest.trim_start().split_at_checked(1)? {
        ("=", value) => {
            let value = value.trim_start();
            value.split(value.chars().next()?).nth(1)
        }
        (":", value) => value.split([';', '}', '<', '>']).next(),
        _ => None,
    });
    for list in lists.chain(["serif"]) {
        let names = || {
            list.split(',').map(|name| match name.replace("&quot;", "'").split(['\'', '"']).map(str::trim).find(|name| !name.is_empty()).unwrap_or_default() {
                "serif" => fonts.family_name(&fontdb::Family::Serif).to_owned(),
                "sans-serif" => fonts.family_name(&fontdb::Family::SansSerif).to_owned(),
                "monospace" => fonts.family_name(&fontdb::Family::Monospace).to_owned(),
                name => name.to_owned(),
            })
        };
        let Some(family) = names().find(|name| packs.has(name)).or_else(|| names().next()).filter(|name| !seen.contains(name)) else { continue };
        for (bold, italic) in [(false, false), (true, false), (false, true), (true, true)] {
            if bold && !markup.contains("font-weight") || italic && !markup.contains("font-style") {
                continue;
            }
            for (at, handle) in packs.resolve(&family, bold, italic, &scripts, LastResortOffice::Word).iter().enumerate() {
                let Some(font) = packs.load_blob(handle) else { continue };
                for id in fonts.load_font_source(fontdb::Source::Binary(Arc::new(font))) {
                    // The font itself. The others are for characters that it doesn't have.
                    let Some(mut face) = fonts.face(id).filter(|_| at == 0).cloned() else { continue };
                    face.families = vec![(family.clone(), fontdb::Language::English_UnitedStates)];
                    face.weight = if bold { fontdb::Weight::BOLD } else { fontdb::Weight::NORMAL };
                    face.style = if italic { fontdb::Style::Italic } else { fontdb::Style::Normal };
                    fonts.remove_face(id);
                    fonts.push_face_info(face);
                }
            }
        }
        seen.push(family);
    }
    Arc::new(fonts)
}

fn photo(bytes: &[u8], label: &str) -> Result<DynamicImage, String> {
    let reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("image {label} is undecodable: {e}"))?;
    if reader.format() == Some(image::ImageFormat::Tiff)
        && ooxml_drawingml::media::tiff_bounded_pixels(bytes).is_none()
    {
        return Err("unsupported TIFF encoding".to_owned());
    }
    let tiff = reader.format() == Some(image::ImageFormat::Tiff);
    let mut decoder = match reader.into_decoder() {
        Err(image::ImageError::Unsupported(_)) if tiff => return photo(&ooxml_drawingml::media::decode_tiff_png(bytes)?, label),
        decoder => decoder.map_err(|e| format!("image {label} is undecodable: {e}"))?,
    };
    let (declared_width, declared_height) = decoder.dimensions();
    let declared = u64::from(declared_width) * u64::from(declared_height);
    if declared == 0
        || declared > MAX_IMAGE_PIXELS
        || decoder
            .total_bytes()
            .saturating_add(declared.saturating_mul(4))
            > MAX_IMAGE_BYTES
    {
        // Never held in full: a photo of 100 million pixels takes no more memory than one within the limit.
        let reduced = reduced_cost(bytes, declared_width, declared_height, MAX_IMAGE_PIXELS * 2).filter(|(_, held)| *held <= MAX_IMAGE_BYTES);
        let image = reduced.and_then(|_| decode_reduced(bytes, MAX_IMAGE_PIXELS * 2)).and_then(|(pixels, width, height)| RgbaImage::from_raw(width, height, pixels));
        return image.map(DynamicImage::from).ok_or_else(|| format!("image {label} exceeds pixel or byte limit"));
    }
    let orientation = decoder
        .orientation()
        .map_err(|e| format!("image {label} orientation failed: {e}"))?;
    let mut image = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("image {label} is undecodable: {e}"))?;
    image.apply_orientation(orientation);
    Ok(image)
}

struct CacheEntry {
    result: Result<ImageData, String>,
    bytes: usize,
    last_used: u64,
}

/// Bounded decoded-RGBA8 LRU cache keyed by asset path or scoped image key.
pub struct DecodedImageCache {
    entries: HashMap<String, CacheEntry>,
    total_bytes: usize,
    error_count: usize,
    tick: u64,
    max_bytes: usize,
    packs: FontPacks,
}

impl DecodedImageCache {
    pub fn new(max_bytes: usize, packs: &FontPacks) -> Self {
        Self {
            packs: packs.clone(),
            entries: HashMap::new(),
            total_bytes: 0,
            error_count: 0,
            tick: 0,
            max_bytes,
        }
    }

    /// Returns a cached decoded image (cheap `Blob` `Arc` clone) or decodes lazily via `decode`,
    /// evicting the least-recently-used entries to stay within `max_bytes`.
    fn compact_key(key: &str) -> Cow<'_, str> {
        if key.len() <= MAX_RAW_KEY_BYTES {
            return Cow::Borrowed(key);
        }
        let digest: String = Sha256::digest(key.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        Cow::Owned(format!("sha256:{digest}"))
    }

    pub fn get_or_decode(
        &mut self,
        key: &str,
        decode: impl FnOnce(&FontPacks) -> Result<ImageData, String>,
    ) -> Result<ImageData, String> {
        let key = Self::compact_key(key);
        self.tick = self.tick.wrapping_add(1);
        let tick = self.tick;
        if let Some(entry) = self.entries.get_mut(key.as_ref()) {
            entry.last_used = tick;
            return entry.result.clone();
        }
        let result = decode(&self.packs);
        match &result {
            Ok(image) => {
                let bytes = image.data.data().len();
                if bytes <= self.max_bytes {
                    self.evict_for(bytes);
                    self.total_bytes = self.total_bytes.saturating_add(bytes);
                    self.entries.insert(
                        key.into_owned(),
                        CacheEntry { result: result.clone(), bytes, last_used: tick },
                    );
                }
            }
            Err(_) => {
                if self.error_count >= MAX_ERROR_ENTRIES {
                    self.evict_oldest_error();
                }
                self.error_count += 1;
                self.entries.insert(
                    key.into_owned(),
                    CacheEntry { result: result.clone(), bytes: 0, last_used: tick },
                );
            }
        }
        result
    }

    fn evict_for(&mut self, incoming: usize) {
        while self.total_bytes.saturating_add(incoming) > self.max_bytes {
            let Some(oldest) = self
                .entries
                .iter()
                .filter(|(_, e)| e.bytes > 0)
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
        }
    }

    fn evict_oldest_error(&mut self) {
        if let Some(oldest) = self
            .entries
            .iter()
            .filter(|(_, e)| e.result.is_err())
            .min_by_key(|(_, e)| e.last_used)
            .map(|(k, _)| k.clone())
        {
            if self.entries.remove(&oldest).is_some() {
                self.error_count = self.error_count.saturating_sub(1);
            }
        }
    }
}
