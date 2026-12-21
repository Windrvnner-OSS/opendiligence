//! One-shot text export for Core. No paths, rendering, link resolution or save operations.
use std::collections::HashMap;
use std::io::Write;

use anyhow::Result;
use betteroffice_pptx::{ExportRunKind, ExportShape, ExportStory, PptxExportOptions, export_pptx_structured};
use betteroffice_xlsx::{Workbook, XlsxAnchor, XlsxExportDiagnosticCode, XlsxExportOptions, XlsxExportValue, XlsxFormulaResult, XlsxSheetVisibility};
use docx_edit::structured::{Block, BlockKind, ExportOptions, Inline, InlineKind, RevisionView, StoryKind, StorySelection, export_docx_structured};

use crate::{Kind, xlsx};

#[derive(Default)]
struct Text {
    rows: Vec<(String, String)>,
    warnings: std::collections::BTreeSet<String>,
}

#[derive(Clone, Copy)]
pub enum Numbers {
    Display,
    FullPrecision,
}

pub fn write(kind: Kind, bytes: &[u8], now: Option<f64>, numbers: Numbers, out: &mut dyn Write) -> Result<()> {
    let mut text = Text::default();
    let mut coverage = Vec::new();
    match kind {
        Kind::Spreadsheet => {
            let workbook = xlsx::open_workbook(bytes, now)?;
            // A selected workbook includes its hidden assumptions and instructions.
            // Keep visibility on each citation, even on later pages and grep hits.
            let options = XlsxExportOptions {
                include_hidden_sheets: Some(true),
                include_hidden_rows: Some(true),
                include_hidden_columns: Some(true),
                ..Default::default()
            };
            let export = workbook.export_structured(&options)?.map_err(|e| anyhow::anyhow!("{e:?}"))?;
            let content = export.content;
            // The calculation settles a circular cell at 0. Excel's own last result lets the agent check
            // its loop against Excel's answer, so read it from a copy that is not recalculated.
            let unsettled = |result: Option<XlsxFormulaResult>| matches!(result, Some(XlsxFormulaResult::Cycle | XlsxFormulaResult::Limited));
            let saved = if content.sheets.iter().flat_map(|sheet| &sheet.cells).any(|cell| unsettled(cell.formula_result)) {
                saved_results(bytes, &options, numbers)?
            } else {
                HashMap::new()
            };
            for diagnostic in content.diagnostics {
                use XlsxExportDiagnosticCode::*;
                match diagnostic.code {
                    Truncated | HiddenContentExcluded | UnsupportedSheet | VisibilityUnknown => {
                        let location = match &diagnostic.anchor {
                            Some(XlsxAnchor::Sheet { sheet }) => format!("{}: ", sheet.name),
                            Some(XlsxAnchor::Cell { sheet, a1 } | XlsxAnchor::Range { sheet, a1 }) => {
                                format!("{}!{a1}: ", sheet.name)
                            }
                            _ => String::new(),
                        };
                        let message = format!("{location}{}", diagnostic.message);
                        if diagnostic.code == Truncated {
                            coverage.insert(0, message);
                        } else {
                            coverage.push(message);
                        }
                    }
                    code => {
                        let message = match code {
                            CalculationFailure | FormulaResultMissing => "Some formula results could not be read",
                            CommentsOmitted => "Comments are omitted",
                            FormattingApproximate => "Some formats are approximate",
                            FormulaCacheUnverified => "Cached formula results are unverified",
                            ObjectPlaceholder | UnreadableObject => "Some embedded objects are omitted",
                            ProvenanceUnavailable => "Some source details are unavailable",
                            RichTextOmitted => "Some rich text formatting is omitted",
                            UnsupportedContent => "Some workbook content is unsupported",
                            ValueUnavailable => "Some cell values are unavailable",
                            MarkdownLossy => "Some formatting is omitted",
                            _ => unreachable!(),
                        };
                        text.warnings.insert(message.into());
                    }
                }
            }
            for sheet in content.sheets {
                let visibility = match sheet.visibility {
                    XlsxSheetVisibility::Visible => "",
                    XlsxSheetVisibility::Hidden => "[Hidden sheet] ",
                    XlsxSheetVisibility::VeryHidden => "[Very hidden sheet] ",
                    XlsxSheetVisibility::Unknown => "[Sheet visibility unknown] ",
                };
                let hidden_rows: Vec<_> = sheet.hidden_rows.iter().filter_map(|span| {
                    let (first, last) = span.split_once(':')?;
                    Some(first.parse::<u32>().ok()?..=last.parse::<u32>().ok()?)
                }).collect();
                let hidden_columns: Vec<_> = sheet.hidden_columns.iter().filter_map(|span| span.split_once(':')).collect();
                for cell in sheet.cells {
                    let XlsxAnchor::Cell { sheet, a1 } = cell.anchor else { continue };
                    let mut value = shown(numbers, cell.value, cell.display_text);
                    if let Some(formula) = cell.formula {
                        // The export reports cache provenance, not a guarantee of formula freshness.
                        if unsettled(cell.formula_result) && let Some(saved) = saved.get(&(sheet.name.clone(), a1.clone())) {
                            text.warnings.insert("Circular or limited cells show Excel's saved result, not recalculated".into());
                            value = format!("{saved} [Excel saved result, not recalculated]");
                        } else if value.is_empty() || unsettled(cell.formula_result) || cell.formula_result == Some(XlsxFormulaResult::Missing) {
                            value = "[result unresolved]".into();
                        }
                        value.push_str(&format!(" [formula ={formula}; verify result]"));
                    }
                    let (column, row) = a1.split_at(a1.find(|c: char| c.is_ascii_digit()).unwrap_or(a1.len()));
                    let row = row.parse::<u32>().unwrap_or_default();
                    let hidden_row = if hidden_rows.iter().any(|span| span.contains(&row)) { "[Hidden row] " } else { "" };
                    let column_key = (column.len(), column);
                    let hidden_column = if hidden_columns.iter().any(|&(first, last)| {
                        (first.len(), first) <= column_key && column_key <= (last.len(), last)
                    }) { "[Hidden column] " } else { "" };
                    text.push(format!("{visibility}{hidden_row}{hidden_column}{}!{a1}", sheet.name), value);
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
    coverage.extend(text.warnings);
    serde_json::to_writer(out, &(&text.rows, &coverage))?;
    Ok(())
}

// A cell's text: the formatted value, or with full precision the raw number beside it.
fn shown(numbers: Numbers, value: XlsxExportValue, display_text: String) -> String {
    match (numbers, value) {
        (Numbers::FullPrecision, XlsxExportValue::Number { value }) => {
            // A date is also a number. Keep the formatted date, units or scale alongside it.
            let mut raw = value.to_string();
            if !display_text.is_empty() && raw != display_text {
                raw.push_str(" [display: ");
                raw.push_str(&display_text);
                raw.push(']');
            }
            raw
        }
        (Numbers::FullPrecision, XlsxExportValue::Unavailable { .. }) => "[value unavailable]".into(),
        _ => display_text,
    }
}

// The result Excel last saved for each formula cell that has one, by sheet name and A1.
#[cold]
#[inline(never)]
fn saved_results(bytes: &[u8], options: &XlsxExportOptions, numbers: Numbers) -> Result<HashMap<(String, String), String>> {
    let export = Workbook::open(bytes)?.export_structured(options)?.map_err(|e| anyhow::anyhow!("{e:?}"))?;
    Ok(export
        .content
        .sheets
        .into_iter()
        .flat_map(|sheet| sheet.cells)
        .filter_map(|cell| {
            let XlsxAnchor::Cell { sheet, a1 } = cell.anchor else { return None };
            if cell.formula.is_none() || cell.formula_result == Some(XlsxFormulaResult::Missing) {
                return None;
            }
            let value = shown(numbers, cell.value, cell.display_text);
            (!value.is_empty()).then_some(((sheet.name, a1), value))
        })
        .collect())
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
