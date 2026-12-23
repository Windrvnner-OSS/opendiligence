//! One-shot text export for Core. No paths, rendering, link resolution or save operations.
use std::collections::HashSet;
use std::io::Write;

use anyhow::Result;
use betteroffice_pptx::{ExportRunKind, ExportShape, ExportStory, PptxExportOptions, export_pptx_structured};
use betteroffice_xlsx::{CellAddress, CellRange, CellRef, CellValue, MAX_EXPORT_BYTES, MAX_EXPORT_CELLS, SheetId, Workbook, XlsxAnchor, XlsxExportCell, XlsxExportDiagnosticCode, XlsxExportOptions, XlsxExportScope, XlsxExportValue, XlsxFormulaResult, XlsxSheetVisibility, XlsxStructuredContent};
use docx_edit::structured::{Block, BlockKind, ExportOptions, Inline, InlineKind, RevisionView, StoryKind, StorySelection, export_docx_structured};

use crate::{Kind, xlsx};

/// Rows and coverage notes for Core, up to what Core reads.
#[derive(Default)]
pub struct Text {
    rows: Vec<(String, String)>,
    /// Sheets that were not read, or only in part.
    incomplete: Vec<String>,
    coverage: Vec<String>,
    warnings: std::collections::BTreeSet<String>,
    bytes: usize,
    stopped: Option<String>,
    /// A formula or defined name uses the current date, or not all of them were read, so the text can be different on
    /// another day.
    dated: bool,
}

// Core reads at most 16 MiB of output. Leave room for the coverage notes.
const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024 - 256 * 1024;
const UNRESOLVED: &str = "[result unresolved]";

#[derive(Clone, Copy)]
pub enum Numbers {
    Display,
    FullPrecision,
}

pub fn write(kind: Kind, bytes: &[u8], now: Option<f64>, numbers: Numbers, out: &mut dyn Write) -> Result<()> {
    let mut text = Text::default();
    match kind {
        Kind::Spreadsheet => {
            let calculated = xlsx::open_workbook(bytes, now)?;
            let Some(unsettled) = Unsettled::of(&calculated) else {
                text.dated |= !each_export(&calculated, |content| text.workbook(content, numbers, None))?;
                return text.finish(out);
            };
            text.note("Circular reference or calculation limit: every formula shows the result Excel last saved, not a recalculated one, and TODAY() and NOW() are as of that save".into());
            text.dated |= !each_export(&Workbook::open_for_read(bytes)?, |content| text.workbook(content, numbers, Some(&unsettled)))?;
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
    text.finish(out)
}

/// A calculation that did not settle. BetterOffice puts a circular cell at 0 and calculates everything that reads it
/// from that 0, so none of its figures can be shown beside Excel's saved ones. The whole workbook then comes from a copy
/// that is not recalculated, and this only tells which of its results the calculation does not confirm.
struct Unsettled<'a> {
    calculated: &'a Workbook,
    cells: HashSet<CellAddress>,
}

impl<'a> Unsettled<'a> {
    fn of(calculated: &'a Workbook) -> Option<Self> {
        let result = calculated.last_calculation();
        let cells = || result.cycle_cells.iter().chain(&result.limited_cells).copied().collect();
        (!xlsx::settled(calculated)).then(|| Self { calculated, cells: cells() })
    }

    // Whether the calculation gives the saved result too, apart from rounding.
    fn confirms(&self, sheet: u32, a1: &str, saved: &XlsxExportValue) -> bool {
        let Ok(cell) = CellRef::parse_a1(a1) else { return false };
        let sheet = SheetId(sheet);
        if self.cells.contains(&CellAddress { sheet, cell }) {
            return false;
        }
        let calculated = self.calculated.sheet(sheet).ok().and_then(|sheet| sheet.cell(cell)).map(|cell| &cell.value);
        match (saved, calculated) {
            (XlsxExportValue::Number { value: a }, Some(CellValue::Number { value: b })) => {
                (a - b).abs() <= 1e-9 * a.abs().max(b.abs())
            }
            (XlsxExportValue::Text { value: a }, Some(CellValue::Text { value: b })) => a == b,
            (XlsxExportValue::Bool { value: a }, Some(CellValue::Bool { value: b })) => a == b,
            (XlsxExportValue::Error { value: a }, Some(CellValue::Error { value: b })) => a == b,
            (XlsxExportValue::Empty, Some(CellValue::Empty) | None) => true,
            _ => false,
        }
    }
}

// BetterOffice stops one export at 1,000,000 cells or 16 MiB of its JSON, which a large model passes. Export one sheet
// at a time and, where an export stops inside a sheet, drop the row it stopped in and continue from that row, so the
// text keeps sheet and row order. An export that cannot take one whole row, or passes another limit, stays marked
// truncated and the walk goes on with the next sheet. `chunk` returning false ends it. True if nothing was left out.
fn each_export(workbook: &Workbook, mut chunk: impl FnMut(XlsxStructuredContent) -> bool) -> Result<bool> {
    // Every export first lists the workbook's defined names, which this text does not use. Leave them out once they alone
    // pass a limit.
    let mut names = true;
    let mut complete = true;
    for sheet in 0..workbook.sheet_count() as u32 {
        let mut range = None;
        loop {
            // A selected workbook includes its hidden assumptions and instructions.
            let options = XlsxExportOptions {
                scope: Some(vec![XlsxExportScope { sheet, range: range.clone() }]),
                include_hidden_sheets: Some(true),
                include_hidden_rows: Some(true),
                include_hidden_columns: Some(true),
                include_defined_names: Some(names),
                max_cells: Some(MAX_EXPORT_CELLS),
                max_bytes: Some(MAX_EXPORT_BYTES),
                ..Default::default()
            };
            let mut content = workbook.export_structured(&options)?.map_err(|e| anyhow::anyhow!("{e:?}"))?.content;
            if names && content.truncated && content.sheets.is_empty() {
                names = false;
                continue;
            }
            range = content.truncated.then(|| rest(&mut content)).flatten();
            if range.is_some() {
                content.diagnostics.retain(|diagnostic| diagnostic.code != XlsxExportDiagnosticCode::Truncated);
            } else {
                complete &= !content.truncated;
            }
            if !chunk(content) {
                return Ok(false);
            }
            if range.is_none() {
                break;
            }
        }
    }
    Ok(complete && names)
}

// The range an export of one sheet left, from the row it stopped in, whose cells are dropped. None when the export
// took no whole row.
fn rest(content: &mut XlsxStructuredContent) -> Option<String> {
    let sheet = content.sheets.first_mut()?;
    let row = |cell: &XlsxExportCell| match &cell.anchor {
        XlsxAnchor::Cell { a1, .. } => CellRef::parse_a1(a1).ok().map(|at| at.row),
        _ => None,
    };
    let last = row(sheet.cells.last()?)?;
    if row(sheet.cells.first()?)? == last {
        return None;
    }
    let selected = CellRange::parse_a1(sheet.selected_range.as_deref()?).ok()?;
    sheet.cells.retain(|cell| row(cell) != Some(last));
    Some(CellRange::new(CellRef::new(last, selected.start.col), selected.end).to_a1())
}

// The length of `text` as a JSON string, quotes included: serde_json escapes quotes, backslashes and control
// characters, with a short form for the common ones.
fn json_len(text: &str) -> usize {
    text.len()
        + 2
        + text.bytes().map(|byte| match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 1,
            0..=0x1f => 5,
            _ => 0,
        }).sum::<usize>()
}

fn uses_date(formula: &str) -> bool {
    let calls = |function: &[u8]| formula.as_bytes().windows(function.len()).any(|at| at.eq_ignore_ascii_case(function));
    calls(b"TODAY(") || calls(b"NOW(")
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

impl Text {
    /// Adds a row unless its value is blank. False once the output is full; later rows are dropped and noted.
    pub fn push(&mut self, label: String, value: String) -> bool {
        if value.trim().is_empty() {
            return self.stopped.is_none();
        }
        let cost = json_len(&label) + json_len(&value) + 8;
        if self.stopped.is_some() || self.bytes + cost > MAX_OUTPUT_BYTES {
            self.stopped.get_or_insert(label);
            return false;
        }
        self.bytes += cost;
        self.rows.push((label, value));
        true
    }

    /// Adds a coverage note once, in order.
    pub fn note(&mut self, message: String) {
        if !self.coverage.contains(&message) {
            self.coverage.push(message);
        }
    }

    /// Names a sheet that was not read, or only in part. One note lists them all.
    pub fn incomplete(&mut self, sheet: String) {
        self.incomplete.push(sheet);
    }

    /// Writes JSON `(rows, coverage, dated)`. Coverage has where the output stopped, incomplete sheets, then notes in order, then warnings.
    /// Core shows only the first few, so what is missing comes first.
    pub fn finish(self, out: &mut dyn Write) -> Result<()> {
        let stopped = self.stopped.map(|label| {
            format!("Export stopped at the 16 MiB text limit before {label}; nothing from there on is covered.")
        });
        let incomplete = (!self.incomplete.is_empty())
            .then(|| format!("Sheets that could not be read, or only in part: {}", self.incomplete.join(", ")));
        let coverage: Vec<_> = stopped.into_iter().chain(incomplete).chain(self.coverage).chain(self.warnings).collect();
        serde_json::to_writer(out, &(&self.rows, &coverage, self.dated))?;
        Ok(())
    }

    // One export's cells, labelled Sheet!A1 with visibility markers and formula notes. False once the output is full.
    // With `unsettled`, the export holds Excel's saved results.
    fn workbook(&mut self, content: XlsxStructuredContent, numbers: Numbers, unsettled: Option<&Unsettled>) -> bool {
        self.dated |= content.defined_names.iter().any(|name| uses_date(&name.formula));
        for diagnostic in content.diagnostics {
            use XlsxExportDiagnosticCode::*;
            match diagnostic.code {
                Truncated | HiddenContentExcluded | UnsupportedSheet | VisibilityUnknown => {
                    if diagnostic.code == Truncated
                        && let Some(XlsxAnchor::Sheet { sheet }) = diagnostic.anchor
                    {
                        self.incomplete(sheet.name);
                        continue;
                    }
                    let location = match &diagnostic.anchor {
                        Some(XlsxAnchor::Sheet { sheet }) => format!("{}: ", sheet.name),
                        Some(XlsxAnchor::Cell { sheet, a1 } | XlsxAnchor::Range { sheet, a1 }) => {
                            format!("{}!{a1}: ", sheet.name)
                        }
                        _ => String::new(),
                    };
                    let message = format!("{location}{}", diagnostic.message);
                    if diagnostic.code == Truncated {
                        self.coverage.insert(0, message);
                    } else {
                        self.note(message);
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
                    self.warnings.insert(message.into());
                }
            }
        }
        for sheet in content.sheets {
            // Keep visibility on each citation, even on later pages and grep hits.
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
                let unconfirmed = unsettled.is_some_and(|unsettled| cell.formula.is_some() && !unsettled.confirms(sheet.index, &a1, &cell.value));
                let mut value = shown(numbers, cell.value, cell.display_text);
                if let Some(formula) = &cell.formula {
                    self.dated |= uses_date(formula);
                    // The export reports cache provenance, not a guarantee of formula freshness.
                    let missing = cell.formula_result == Some(XlsxFormulaResult::Missing);
                    if missing && unsettled.is_some() {
                        self.note("Some formulas have no saved result and show [result unresolved]; calculate and save the workbook in Excel to fill them".into());
                    }
                    if missing || value.is_empty() {
                        value = UNRESOLVED.into();
                    } else if unconfirmed {
                        value.push_str(" [Excel saved result, not recalculated]");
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
                if !self.push(format!("{visibility}{hidden_row}{hidden_column}{}!{a1}", sheet.name), value) {
                    return false;
                }
            }
        }
        true
    }

    fn diagnostics(&mut self, truncated: bool, codes: impl Iterator<Item = String>) {
        if truncated {
            self.warnings.insert("Truncated".into());
        }
        self.warnings.extend(codes);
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
