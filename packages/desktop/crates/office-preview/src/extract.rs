//! One-shot text export for Core. No paths, rendering, link resolution or save operations.
use std::io::Write;

use anyhow::Result;
use betteroffice_pptx::{ExportRunKind, ExportShape, ExportStory, PptxExportOptions, export_pptx_structured};
use betteroffice_xlsx::{XlsxAnchor, XlsxExportOptions, XlsxFormulaResult};
use docx_edit::structured::{Block, BlockKind, ExportOptions, Inline, InlineKind, RevisionView, StoryKind, StorySelection, export_docx_structured};

use crate::{Kind, xlsx};

#[derive(Default)]
struct Text {
    rows: Vec<(String, String)>,
    warnings: std::collections::BTreeSet<String>,
}

pub fn write(kind: Kind, bytes: &[u8], now: Option<f64>, out: &mut dyn Write) -> Result<()> {
    let mut text = Text::default();
    match kind {
        Kind::Spreadsheet => {
            let workbook = xlsx::open_workbook(bytes, now)?;
            let export = workbook.export_structured(&XlsxExportOptions::default())?.map_err(|e| anyhow::anyhow!("{e:?}"))?;
            let content = export.content;
            text.diagnostics(content.truncated, content.diagnostics.iter().map(|d| format!("{:?}", d.code)));
            for sheet in content.sheets {
                for cell in sheet.cells {
                    let XlsxAnchor::Cell { sheet, a1 } = cell.anchor else { continue };
                    let mut value = cell.display_text;
                    if let Some(formula) = cell.formula {
                        // The export reports cache provenance, not a guarantee of formula freshness.
                        if value.is_empty() || matches!(cell.formula_result, Some(XlsxFormulaResult::Cycle | XlsxFormulaResult::Limited | XlsxFormulaResult::Missing)) {
                            value = "[result unresolved]".into();
                        }
                        value.push_str(&format!(" [formula ={formula}; verify result]"));
                    }
                    text.push(format!("{}!{a1}", sheet.name), value);
                }
            }
        }
        Kind::Document => {
            let mut options = ExportOptions::new(RevisionView::Markup);
            use StorySelection::{Body, Comments, Endnotes, Footers, Footnotes, Headers};
            options.stories = Some(vec![Body, Headers, Footers, Footnotes, Endnotes, Comments]);
            let content = export_docx_structured(bytes, &options)?;
            text.diagnostics(content.truncated, content.diagnostics.iter().map(|d| format!("{:?}", d.code)));
            for story in content.stories {
                let prefix = match story.kind {
                    StoryKind::Body => String::new(),
                    other => format!("{other:?} {} ", story.story),
                };
                text.blocks(&story.blocks, &prefix, &mut 0);
            }
        }
        Kind::Presentation => {
            let options = PptxExportOptions { include_notes: Some(true), include_comments: Some(true), ..Default::default() };
            let content = export_pptx_structured(bytes, &options)?;
            text.diagnostics(content.truncated, content.diagnostics.iter().map(|d| format!("{:?}", d.code)));
            for slide in content.slides {
                let label = format!("Slide {}", slide.index + 1);
                text.shapes(&slide.shapes, &label);
                if let Some(notes) = slide.notes {
                    text.push(format!("{label} notes"), notes.text);
                }
                for comment in slide.comments {
                    text.push(format!("{label} comment"), comment.text);
                }
            }
        }
    }
    serde_json::to_writer(out, &(&text.rows, &text.warnings))?;
    Ok(())
}

impl Text {
    fn diagnostics(&mut self, truncated: bool, codes: impl Iterator<Item = String>) {
        if truncated {
            self.warnings.insert("Truncated".into());
        }
        self.warnings.extend(codes);
    }

    fn push(&mut self, label: String, value: String) {
        if !value.trim().is_empty() {
            self.rows.push((label, value));
        }
    }

    fn blocks(&mut self, blocks: &[Block], prefix: &str, number: &mut usize) {
        for block in blocks {
            match &block.content {
                BlockKind::Paragraph { paragraph } | BlockKind::Heading { paragraph, .. } | BlockKind::ListItem { paragraph, .. } => {
                    *number += 1;
                    let mut value = String::new();
                    self.inlines(&paragraph.inlines, &mut value);
                    self.push(format!("{prefix}Paragraph {number}"), value);
                }
                BlockKind::Table { table } => {
                    for cell in table.rows.iter().flat_map(|row| &row.cells) {
                        self.blocks(&cell.blocks, prefix, number);
                    }
                }
                BlockKind::ContentControl { blocks, .. } => self.blocks(blocks, prefix, number),
                BlockKind::Unsupported { .. } => { self.warnings.insert("Unsupported Word content".into()); }
                _ => {}
            }
        }
    }

    fn inlines(&mut self, inlines: &[Inline], value: &mut String) {
        for inline in inlines {
            for revision in &inline.revisions {
                self.warnings.insert("Tracked changes unresolved".into());
                value.push_str(&format!("[{:?}: ", revision.kind));
            }
            match &inline.content {
                InlineKind::Text { text } => value.push_str(text),
                InlineKind::Tab | InlineKind::Break { .. } => value.push(' '),
                InlineKind::ContentControl { inlines, .. } => self.inlines(inlines, value),
                InlineKind::CommentReference { comment_id, .. } => value.push_str(&format!(" [comment {comment_id}]")),
                InlineKind::NoteReference { note_id, .. } => value.push_str(&format!(" [note {note_id}]")),
                _ => {
                    self.warnings.insert("Word field or object omitted".into());
                    value.push_str(" [omitted] ");
                }
            }
            for _ in &inline.revisions {
                value.push(']');
            }
        }
    }

    fn shapes(&mut self, shapes: &[ExportShape], label: &str) {
        for shape in shapes {
            for story in &shape.stories {
                self.story(story, label);
            }
            if let Some(table) = &shape.table {
                for story in table.rows.iter().flat_map(|row| &row.cells).filter_map(|cell| cell.story.as_ref()) {
                    self.story(story, label);
                }
            }
            self.shapes(&shape.children, label);
        }
    }

    fn story(&mut self, story: &ExportStory, label: &str) {
        for paragraph in &story.paragraphs {
            let mut value = String::new();
            for run in &paragraph.runs {
                match &run.content {
                    ExportRunKind::Text { text } => value.push_str(text),
                    ExportRunKind::LineBreak => value.push(' '),
                    ExportRunKind::Field { text, .. } => value.push_str(&format!("[cached field: {text}]")),
                    ExportRunKind::Unsupported { .. } => value.push_str(" [omitted] "),
                }
            }
            self.push(label.into(), value);
        }
    }
}
