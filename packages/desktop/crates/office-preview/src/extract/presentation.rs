//! The text of a presentation, with the tables, charts and SmartArt of its slides.
use std::collections::BTreeMap;

use anyhow::Result;
use betteroffice_pptx::{ExportDiagnosticCode, ExportObject, ExportObjectKind, ExportRunKind, ExportShape, ExportStory, ExportTable, PptxAnchor, PptxExportOptions, export_pptx_structured};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, unzip_parts_where};

use super::{HIDDEN_MERGED, MERGED_ABOVE, MERGED_LEFT, Text, chart};

impl Text<'_> {
    pub(super) fn presentation(&mut self, bytes: &[u8]) -> Result<()> {
        let options = PptxExportOptions {
            include_hidden_slides: Some(false),
            include_hidden_shapes: Some(false),
            include_notes: Some(true),
            include_comments: Some(true),
            // BetterOffice does not expose scoped slide exports yet. Its largest supported
            // snapshot covers more slides while still reporting truncation beyond that limit.
            max_blocks: self.stream.as_ref().map(|_| 1_000_000),
            max_bytes: self.stream.as_ref().map(|_| 67_108_864),
            ..Default::default()
        };
        let content = export_pptx_structured(bytes, &options)?;
        if content.truncated {
            self.note("The presentation is too large to read whole, so its text is incomplete".into());
        }
        let mut slides = BTreeMap::new();
        let mut objects = Vec::new();
        for slide in content.slides {
            let label = format!("Slide {}", slide.index + 1);
            let mut deck = Deck { file: bytes, label: label.clone(), tables: 0, charts: 0, diagrams: 0, objects };
            self.shapes(&slide.shapes, &mut deck);
            objects = deck.objects;
            if let Some(notes) = slide.notes {
                self.push(format!("{label} notes"), notes.text);
            }
            for comment in slide.comments {
                self.push(format!("{label} comment"), comment.text);
            }
            slides.insert(slide.id, label);
        }
        for diagnostic in content.diagnostics {
            use ExportDiagnosticCode::*;
            let slide = match &diagnostic.anchor {
                Some(PptxAnchor::Slide { slide_id } | PptxAnchor::Shape { slide_id, .. } | PptxAnchor::Notes { slide_id, .. } | PptxAnchor::Comment { slide_id, .. }) => slides.get(slide_id),
                Some(PptxAnchor::Range(range)) => slides.get(&range.slide_id),
                _ => None,
            };
            match diagnostic.code {
                // Named with its slide already, or read.
                UnsupportedContent if diagnostic.anchor.as_ref().is_some_and(|anchor| objects.contains(anchor)) => {}
                UnsupportedContent => match slide {
                    Some(slide) => self.omit("Unsupported content not read", slide.clone()),
                    None => self.note("Some content could not be read".into()),
                },
                MergeContinuationContentOmitted => self.note(HIDDEN_MERGED.into()),
                InheritedContentOmitted => self.note("What the slide layouts add to every slide, such as a footer, is not read".into()),
                VisibilityUnknown => self.note("Slide visibility could not be verified".into()),
                _ => {}
            }
        }
        Ok(())
    }

    fn shapes(&mut self, shapes: &[ExportShape], deck: &mut Deck) {
        for shape in shapes {
            let label = deck.label.clone();
            for text in shape.stories.iter().flat_map(paragraphs) {
                self.push(label.clone(), text);
            }
            if let Some(table) = &shape.table {
                deck.tables += 1;
                self.slide_table(table, &format!("{label} (table {}", deck.tables));
            }
            if let Some(object) = &shape.object {
                self.object(object, &label, deck);
                deck.objects.push(shape.anchor.clone());
            }
            self.shapes(&shape.children, deck);
        }
    }

    fn slide_table(&mut self, table: &ExportTable, name: &str) {
        for (index, row) in table.rows.iter().enumerate() {
            let text = |story: &ExportStory| paragraphs(story).filter(|text| !text.trim().is_empty()).collect::<Vec<_>>().join(" / ");
            let cells: Vec<_> = row.cells.iter().map(|cell| match &cell.merge_origin {
                Some(origin) if cell.merged && origin.row < cell.row => MERGED_ABOVE.into(),
                _ if cell.merged => MERGED_LEFT.into(),
                _ => cell.story.as_ref().map(text).unwrap_or_default(),
            }).collect();
            if row.cells.iter().zip(&cells).any(|(cell, text)| !cell.merged && !text.is_empty()) {
                self.push(format!("{name}, row {})", index + 1), cells.join(" | "));
            }
        }
    }

    // What a slide shows from another part of the file. Anything that is not read is named with its slide.
    fn object(&mut self, object: &ExportObject, label: &str, deck: &mut Deck) {
        let mut parts = object.parts.iter().filter_map(|name| {
            unzip_parts_where(deck.file, MAX_TOTAL_UNCOMPRESSED_BYTES, |part| part == name).ok()?.pop().map(|(_, data)| data)
        });
        let missing = match object.kind {
            ExportObjectKind::Chart => {
                deck.charts += 1;
                if let Some(chart) = parts.find_map(|part| chart::read(&part)) {
                    let name = format!("{label} (chart {}", deck.charts);
                    self.push(format!("{name})"), chart.title);
                    for axis in chart.axes {
                        self.push(format!("{name}, axis)"), axis);
                    }
                    if chart.incomplete {
                        self.omit("Chart content incomplete", label.to_owned());
                    }
                    let rows = chart.tables.into_iter().flat_map(|rows| rows.into_iter().enumerate());
                    for (index, (at, row)) in rows.enumerate() {
                        self.push(format!("{name}, row {}{})", index + 1, if at == 0 { ", header" } else { "" }), row.join(" | "));
                    }
                    return;
                }
                "Charts not read"
            }
            ExportObjectKind::SmartArt => {
                deck.diagrams += 1;
                let texts = parts.find_map(|part| chart::diagram(&part)).unwrap_or_default();
                if !texts.is_empty() {
                    for text in texts {
                        self.push(format!("{label} (SmartArt {})", deck.diagrams), text);
                    }
                    return;
                }
                "SmartArt not read"
            }
            ExportObjectKind::Picture => "Images not read",
            ExportObjectKind::Video | ExportObjectKind::Audio => "Video or sound not read",
            ExportObjectKind::EmbeddedObject => "Embedded objects not read",
            ExportObjectKind::Unknown => "Unsupported content not read",
        };
        self.omit(missing, deck.label.clone());
    }
}

/// A slide being read, and the objects so far.
struct Deck<'a> {
    file: &'a [u8],
    label: String,
    tables: usize,
    charts: usize,
    diagrams: usize,
    objects: Vec<PptxAnchor>,
}

fn paragraphs(story: &ExportStory) -> impl Iterator<Item = String> {
    story.paragraphs.iter().map(|paragraph| paragraph.runs.iter().map(|run| match &run.content {
        ExportRunKind::Text { text, display_text } => display_text.as_ref().unwrap_or(text).clone(),
        ExportRunKind::Equation { latex, text, .. } => latex.as_ref().unwrap_or(text).clone(),
        ExportRunKind::LineBreak => " ".into(),
        ExportRunKind::Field { text, display_text, .. } => format!("[cached field: {}]", display_text.as_ref().unwrap_or(text)),
        ExportRunKind::Unsupported { .. } => " [omitted] ".into(),
    }).collect())
}
