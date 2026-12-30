//! One-shot text export for Core. No paths, rendering, link resolution or save operations.
use std::collections::{BTreeMap, VecDeque};
use std::io::Write;

use anyhow::Result;
use betteroffice_xlsx::{CellRange, CellRef, CellValue, DateSystem, MAX_EXPORT_BYTES, MAX_EXPORT_CELLS, Workbook, XlsxAnchor, XlsxExportCell, XlsxExportDiagnosticCode, XlsxExportOptions, XlsxExportScope, XlsxExportValue, XlsxFormulaResult, XlsxSheetVisibility, XlsxStructuredContent};
use docx_edit::structured::{Block, BlockKind, CachedResult, DiagnosticCode, ExportOptions, Inline, InlineKind, ListInfo, MAX_BLOCKS_LIMIT, MAX_BYTES_LIMIT, RevisionView, StoryKind, StorySelection, TableData, VerticalMerge, export_docx_structured};
use docx_parse::{S9ParseOptions, parse_docx_s9_wire};
use office_protocol::Results;
use quick_xml::{Reader, Writer, events::{BytesEnd, Event}};
use serde_json::Value;
use xlsx_model::numfmt::format_value;

use crate::{Kind, docx, xlsx};
use comments::Comments;

mod chart;
mod comments;
mod presentation;
mod word;

/// Rows and coverage notes for Core, up to what Core reads.
#[derive(Default)]
pub struct Text {
    rows: Vec<(String, String)>,
    /// Sheets that were not read, or only in part.
    incomplete: Vec<String>,
    coverage: Vec<String>,
    warnings: std::collections::BTreeSet<String>,
    /// What a document has that its text does not show, and where.
    omitted: BTreeMap<String, Vec<String>>,
    /// What a workbook has that its text does not show, and the sheets by their exact names.
    unread: BTreeMap<String, Vec<String>>,
    /// The drawings of the Word story being read that no paragraph has shown yet. None if they are not known.
    drawings: Option<VecDeque<Drawing>>,
    hidden_merges: std::collections::BTreeSet<(String, u32)>,
    /// The comments of the workbook's sheets, by part, that no cell has shown yet. None if they could not be read.
    comments: Option<BTreeMap<String, Comments>>,
    bytes: usize,
    stopped: Option<String>,
    /// The formulas to show in place of the ones the engine calculated.
    originals: xlsx::Originals,
    /// A formula or defined name uses the current date, or not all of them were read, so the text can be different on
    /// another day.
    dated: bool,
}

// Core reads at most 16 MiB of output. Leave room for the coverage notes.
const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024 - 256 * 1024;
const UNRESOLVED: &str = "[result unresolved]";
// A longer table row has text rather than figures in its cells.
const MAX_ROW_BYTES: usize = 1000;
// Word's own limit for a table.
const MAX_COLUMNS: u32 = 63;
const MERGED_ABOVE: &str = "[merged with the cell above]";
const MERGED_LEFT: &str = "[merged with the cell to the left]";
const HIDDEN_MERGED: &str = "Text that is hidden in merged table cells is left out";
const MISPLACED: &str = "Text boxes may be shown at the wrong paragraph";
const CACHED: &str = "Cached formula results are unverified";

/// How far a Word story has been read.
#[derive(Default)]
struct Count {
    paragraphs: usize,
    tables: usize,
}

/// A line of a Word document: a paragraph, or a table row under the number of its first paragraph.
struct Line {
    number: usize,
    /// Where in a table it is. Empty outside one.
    table: String,
    text: String,
}

/// A drawing in a Word document, which the structured export only counts.
enum Drawing {
    /// With the text of its text boxes.
    TextBox(String),
    /// A text box whose text is not available.
    Unread,
    Other,
}

// A Word file with its tracked changes written into the text, such as "[Insertion: five days]", or None if it has none.
// The export leaves out paragraphs and tables with some of the marks, and words with others: in a link, a field or
// another change.
fn with_written_changes(bytes: &[u8]) -> Option<Vec<u8>> {
    fn rewrite(part: &[u8]) -> Option<Vec<u8>> {
        let mut reader = Reader::from_reader(part);
        // As in the export.
        reader.config_mut().allow_dangling_amp = true;
        let mut writer = Writer::new(Vec::with_capacity(part.len()));
        let (mut next, mut changed) = (None, false);
        loop {
            let event = match next.take() {
                Some(event) => event,
                None => reader.read_event().ok()?,
            };
            match event {
                Event::Eof => return changed.then(|| writer.into_inner()),
                Event::Empty(tag) if change(tag.name().as_ref()).is_some() => changed = true,
                Event::Start(tag) if tag.name().as_ref().ends_with(b"Change") => {
                    changed = true;
                    reader.read_to_end(tag.name()).ok()?;
                }
                Event::Start(tag) if let Some(kind) = change(tag.name().as_ref()) => {
                    changed = true;
                    let inside = reader.read_event().ok()?;
                    // Around words. Otherwise it is about the end of a paragraph, a table row or a cell.
                    if !matches!(inside, Event::End(_)) {
                        write!(writer.get_mut(), "<w:r><w:t xml:space=\"preserve\">[{kind}: </w:t></w:r>").ok()?;
                        next = Some(inside);
                    }
                }
                Event::End(tag) if change(tag.name().as_ref()).is_some() => writer.get_mut().extend(b"<w:r><w:t>]</w:t></w:r>"),
                Event::Start(mut tag) if let Some(name) = kept(tag.name().as_ref()) => {
                    tag.set_name(name.as_bytes());
                    writer.write_event(Event::Start(tag)).ok()?;
                }
                Event::End(tag) if let Some(name) = kept(tag.name().as_ref()) => writer.write_event(Event::End(BytesEnd::new(name))).ok()?,
                event => writer.write_event(event).ok()?,
            }
        }
    }
    fn change(name: &[u8]) -> Option<&'static str> {
        match name {
            b"w:ins" => Some("Insertion"),
            b"w:del" => Some("Deletion"),
            b"w:moveFrom" => Some("MoveFrom"),
            b"w:moveTo" => Some("MoveTo"),
            b"w:cellIns" | b"w:cellDel" | b"w:cellMerge" => Some("Change"),
            name => name.ends_with(b"Change").then_some("Change"),
        }
    }
    // The export reads deleted words only inside a deletion.
    fn kept(name: &[u8]) -> Option<&'static str> {
        match name {
            b"w:delText" => Some("w:t"),
            b"w:delInstrText" => Some("w:instrText"),
            _ => None,
        }
    }
    docx::rewritten(bytes, |_, part| rewrite(part))
}

// The drawings of a Word document by story, in the order of the text. Second is the text of text boxes that the
// structured export reports as an image.
fn drawings(bytes: &[u8]) -> (BTreeMap<String, VecDeque<Drawing>>, Vec<String>) {
    fn text(node: &Value, out: &mut String) {
        match node {
            Value::Array(nodes) => nodes.iter().for_each(|node| text(node, out)),
            Value::Object(fields) => match fields.get("type").and_then(Value::as_str) {
                Some("text") => out.push_str(fields.get("text").and_then(Value::as_str).unwrap_or_default()),
                Some("tab" | "break") => out.push(' '),
                Some("noBreakHyphen") => out.push('\u{2011}'),
                Some(change @ ("insertion" | "deletion" | "moveFrom" | "moveTo")) => {
                    out.push_str(&format!("[{change}: "));
                    fields.values().for_each(|node| text(node, out));
                    out.push(']');
                }
                kind => {
                    if kind == Some("paragraph") && !out.is_empty() && !out.ends_with(" / ") {
                        out.push_str(" / ");
                    }
                    // A group repeats its shapes in a scene.
                    fields.iter().filter(|(key, _)| *key != "scene").for_each(|(_, node)| text(node, out));
                }
            },
            _ => {}
        }
    }
    fn find(node: &Value, drawings: &mut VecDeque<Drawing>, others: &mut Vec<String>) {
        let fields = match node {
            Value::Array(nodes) => return nodes.iter().for_each(|node| find(node, drawings, others)),
            Value::Object(fields) => fields,
            _ => return,
        };
        let content = match fields.get("type").and_then(Value::as_str) {
            Some("shape") => fields.get("shape"),
            Some("opaqueDrawing") => fields.get("textBox"),
            _ => return fields.values().for_each(|node| find(node, drawings, others)),
        };
        let mut out = String::new();
        content.into_iter().for_each(|content| text(content, &mut out));
        if fields.contains_key("preview") || fields.contains_key("previews") {
            others.push(out);
            return;
        }
        drawings.push_back(match node.pointer("/drawing/type").and_then(Value::as_str) {
            _ if !out.trim().is_empty() => Drawing::TextBox(out),
            Some("textBox") if content.is_none() => Drawing::Unread,
            Some("textBox") => Drawing::TextBox(out),
            _ => Drawing::Other,
        });
    }
    let (mut stories, mut others) = (BTreeMap::new(), Vec::new());
    let Ok(parsed) = parse_docx_s9_wire(bytes, S9ParseOptions::default()) else {
        return Default::default();
    };
    let package = parsed.document.package;
    let regions = package.header_entries.iter().flatten().chain(package.footer_entries.iter().flatten());
    let regions = regions.filter_map(|(id, region)| Some((format!("hf:{id}"), serde_json::to_value(&region.content).ok()?)));
    for (story, content) in serde_json::to_value(&package.document.content).ok().map(|body| ("body".to_owned(), body)).into_iter().chain(regions) {
        let mut drawings = VecDeque::new();
        find(&content, &mut drawings, &mut others);
        stories.insert(story, drawings);
    }
    (stories, others)
}

#[derive(Clone, Copy)]
pub enum Numbers {
    Display,
    FullPrecision,
}

pub fn write(kind: Kind, bytes: &[u8], now: Option<f64>, numbers: Numbers, out: &mut dyn Write) -> Result<()> {
    let mut text = Text::default();
    match kind {
        Kind::Spreadsheet => {
            let bytes = &xlsx::addressed(bytes);
            let (workbook, results, originals) = xlsx::open_workbook(bytes, now)?;
            text.originals = originals;
            match results {
                Results::Saved => {}
                Results::Calculated => text.note("Formulas show the app's own calculation, not Excel's saved results: the file has none for some of them, or asks to be calculated when it opens".into()),
                Results::Unsettled => text.note("The app could not calculate this workbook, so formulas show what the file holds, which can be missing or out of date. Calculate and save it in Excel".into()),
            }
            if xlsx::has_cell_images(bytes) {
                text.note("In-cell pictures were not read. A #VALUE! error may represent a picture. Check the original workbook in Excel.".into());
            }
            text.comments = comments::read(bytes).ok();
            let complete = each_export(&workbook, |content, more| text.workbook(content, more, numbers, results))?;
            // Saved results are the same on every day.
            let dated = std::mem::take(&mut text.dated);
            if results == Results::Calculated {
                text.dated = dated || !complete;
                text.warnings.remove(CACHED);
            } else if dated {
                text.note("TODAY() and NOW() are as of the last save".into());
            }
        }
        Kind::Document => {
            let mut options = ExportOptions::new(RevisionView::Markup);
            use StorySelection::{Body, Comments, Endnotes, Footers, Footnotes, Headers};
            options.stories = Some(vec![Body, Headers, Footers, Footnotes, Endnotes, Comments]);
            options.include_formatting = Some(false);
            options.max_blocks = Some(MAX_BLOCKS_LIMIT);
            options.max_bytes = Some(MAX_BYTES_LIMIT);
            let normalized = docx::rewritten(bytes, |name, part| text.word_part(name, part));
            let bytes = &docx::undirected(normalized.as_deref().unwrap_or(bytes));
            let written = with_written_changes(bytes);
            if written.is_some() {
                text.note("Tracked changes unresolved".into());
            }
            let bytes = written.as_deref().unwrap_or(bytes);
            let content = export_docx_structured(bytes, &options)?;
            if content.truncated {
                text.note("The document is too large to read whole, so its text is incomplete".into());
            }
            for diagnostic in &content.diagnostics {
                // The text itself shows where an object or a block is missing.
                let shown = diagnostic.message.starts_with("An inline ") || diagnostic.message.ends_with(" block is not represented in the export.");
                match diagnostic.code {
                    DiagnosticCode::MergeContinuationContentOmitted => text.hidden_merge(diagnostic.anchor.as_ref()),
                    DiagnosticCode::ParseWarning => text.note("Some content could not be read".into()),
                    DiagnosticCode::UnsupportedContent if !shown => text.note("Some content could not be read".into()),
                    _ => {}
                }
            }
            let (mut drawings, others) = match content.diagnostics.iter().any(|d| d.code == DiagnosticCode::UnsupportedContent) {
                true => drawings(bytes),
                false => Default::default(),
            };
            for story in content.stories {
                let prefix = match story.kind {
                    StoryKind::Body => String::new(),
                    other => format!("{other:?} {} ", story.story),
                };
                text.drawings = drawings.remove(&story.story);
                text.story_blocks(&story.blocks, &prefix);
            }
            if !text.hidden_merges.is_empty() {
                text.note(HIDDEN_MERGED.into());
            }
            for other in others {
                text.push("Text box".into(), other);
            }
        }
        Kind::Presentation => text.presentation(bytes)?,
    }
    text.finish(out)
}

// BetterOffice stops one export at 1,000,000 cells or 16 MiB of its JSON, which a large model passes. Export one sheet
// at a time and, where an export stops inside a sheet, drop the row it stopped in and continue from that row, so the
// text keeps sheet and row order. An export that cannot take one whole row, or passes another limit, stays marked
// truncated and the walk goes on with the next sheet. `chunk` is told if more of the sheet follows, and
// returning false ends it. True if nothing was left out.
fn each_export(workbook: &Workbook, mut chunk: impl FnMut(XlsxStructuredContent, bool) -> bool) -> Result<bool> {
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
            if !chunk(content, range.is_some()) {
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

/// A formatted number, with the precise one beside it if the text has other digits or no sign: the format rounds, scales
/// or hides it, or only shows it in red.
fn unrounded(value: f64, display_text: String, format: &str, source: Results) -> String {
    let same = |number: f64| number.abs() == value.abs();
    let exact = display_text.parse().is_ok_and(same) || display_text.split(|c: char| !c.is_ascii_digit() && c != ',' && c != '.').any(|digits| {
        digits.replace(',', "").parse().is_ok_and(|number: f64| same(number) || display_text.contains('%') && same(number / 100.0))
    });
    let text = |format, dates| format_value(&CellValue::Number { value }, format, dates).text;
    // Only a date depends on the year that a workbook counts from.
    let date = || text(format, DateSystem::V1900) != text(format, DateSystem::V1904);
    if exact && (value >= 0.0 || display_text.contains(['-', '('])) || date() {
        return display_text;
    }
    let label = if source == Results::Calculated { "calculated" } else { "stored" };
    format!("{display_text} [{label}: {value}]").trim_start().to_owned()
}

// A cell's text: the formatted value, or with full precision the raw number beside it.
fn shown(numbers: Numbers, value: XlsxExportValue, display_text: String, format: &str, source: Results) -> String {
    match (numbers, value) {
        (Numbers::Display, XlsxExportValue::Number { value }) => unrounded(value, display_text, format, source),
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
    /// What is missing comes first.
    pub fn finish(self, out: &mut dyn Write) -> Result<()> {
        let stopped = self.stopped.map(|label| {
            format!("Export stopped at the 16 MiB text limit before {label}; nothing from there on is covered.")
        });
        let incomplete = (!self.incomplete.is_empty())
            .then(|| format!("Sheets that could not be read, or only in part: {}", self.incomplete.join(", ")));
        let omitted = self.omitted.into_iter().map(|(what, places)| format!("{what}: {}", ranges(&places)));
        let unread = self.unread.into_iter().map(|(what, sheets)| format!("{what}: {}", sheets.join(", ")));
        let coverage: Vec<_> = stopped.into_iter().chain(incomplete).chain(self.coverage).chain(unread).chain(omitted).chain(self.warnings).collect();
        serde_json::to_writer(out, &(&self.rows, &coverage, self.dated))?;
        Ok(())
    }

    // One export's cells, labelled Sheet!A1 with visibility markers and formula notes. False once the output is full.
    // `more` of the sheet follows in the next export.
    fn workbook(&mut self, content: XlsxStructuredContent, more: bool, numbers: Numbers, results: Results) -> bool {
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
                        Some(XlsxAnchor::Sheet { sheet }) => Some(sheet.name.clone()),
                        Some(XlsxAnchor::Cell { sheet, a1 } | XlsxAnchor::Range { sheet, a1 }) => Some(format!("{}!{a1}", sheet.name)),
                        _ => None,
                    };
                    match location {
                        Some(place) if diagnostic.code == Truncated => self.coverage.insert(0, format!("{place}: {}", diagnostic.message)),
                        Some(place) => self.unread.entry(diagnostic.message.trim_end_matches('.').into()).or_default().push(place),
                        None if diagnostic.code == Truncated => self.coverage.insert(0, diagnostic.message),
                        None => self.note(diagnostic.message),
                    }
                }
                CommentsOmitted if self.comments.is_some() => {}
                // The diagnostic names only the sheet. Its object records have the actual anchors.
                ObjectPlaceholder if content.sheets.iter().any(|sheet| {
                    Some(&sheet.anchor) == diagnostic.anchor.as_ref() && !sheet.objects.is_empty()
                }) => {}
                code => {
                    let message = match code {
                        CalculationFailure | FormulaResultMissing => "Some formula results could not be read",
                        CommentsOmitted => "Comments are omitted",
                        FormattingApproximate => "Some formats are approximate",
                        FormulaCacheUnverified => CACHED,
                        ObjectPlaceholder | UnreadableObject => "Some embedded objects are omitted",
                        ProvenanceUnavailable => "Some source details are unavailable",
                        RichTextOmitted => "Some rich text formatting is omitted",
                        UnsupportedContent => "Some workbook content is unsupported",
                        ValueUnavailable => "Some cell values are unavailable",
                        MarkdownLossy => "Some formatting is omitted",
                        _ => unreachable!(),
                    };
                    match &diagnostic.anchor {
                        Some(XlsxAnchor::Cell { sheet, a1 } | XlsxAnchor::Range { sheet, a1 }) if message != CACHED => {
                            self.omit(message, format!("{}!{a1}", sheet.name));
                        }
                        Some(XlsxAnchor::Sheet { sheet }) if message != CACHED => self.omit(message, sheet.name.clone()),
                        _ => { self.warnings.insert(message.into()); }
                    }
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
            let hidden_rows = xlsx::spans(&sheet.hidden_rows, false);
            let hidden_columns = xlsx::spans(&sheet.hidden_columns, true);
            let (index, name) = match sheet.anchor {
                XlsxAnchor::Sheet { sheet } => (sheet.index, sheet.name),
                _ => continue,
            };
            for object in sheet.objects {
                let place = match object.anchor {
                    Some(XlsxAnchor::Cell { a1, .. } | XlsxAnchor::Range { a1, .. }) => format!("{name}!{a1}"),
                    _ => name.clone(),
                };
                self.omit("Drawing objects not read (anchors in the original)", place);
            }
            let label = |at: (u32, u32)| {
                let within = |spans: &[[u32; 2]], at| spans.iter().any(|&[first, last]| (first..=last).contains(&at));
                let hidden_row = if within(&hidden_rows, at.0) { "[Hidden row] " } else { "" };
                let hidden_column = if within(&hidden_columns, at.1) { "[Hidden column] " } else { "" };
                format!("{visibility}{hidden_row}{hidden_column}{name}!{}", CellRef::new(at.0, at.1).to_a1())
            };
            let part = sheet.source.map(|source| source.part).unwrap_or_default();
            let mut comments = self.comments.as_mut().and_then(|all| all.remove(&part)).unwrap_or_default();
            for cell in sheet.cells {
                let XlsxAnchor::Cell { a1, .. } = cell.anchor else { continue };
                let Ok(at) = CellRef::parse_a1(&a1).map(|at| (at.row, at.col)) else { continue };
                // A comment on an empty cell has a line of its own.
                while let Some(comment) = comments.first_entry().filter(|comment| *comment.key() < at) {
                    let (at, comment) = comment.remove_entry();
                    self.push(label(at), format!("[comment: {comment}]"));
                }
                let missing = cell.formula_result == Some(XlsxFormulaResult::Missing) || matches!(cell.value, XlsxExportValue::Empty);
                let source = if cell.formula.is_some() { results } else { Results::Saved };
                let mut value = shown(numbers, cell.value, cell.display_text, &cell.number_format, source);
                if let Some(formula) = cell.formula {
                    let formula = self.originals.remove(&(index, a1)).unwrap_or(formula);
                    self.dated |= uses_date(&formula);
                    if missing {
                        self.note("Some formulas have no saved result and show [result unresolved]; calculate and save the workbook in Excel to fill them".into());
                        value = UNRESOLVED.into();
                    } else if value.is_empty() {
                        value = "[empty]".into();
                    }
                    value.push_str(&format!(" [formula ={formula}; verify result]"));
                }
                if let Some(comment) = comments.remove(&at) {
                    value.push_str(&format!(" [comment: {comment}]"));
                }
                if !self.push(label(at), value) {
                    return false;
                }
            }
            if more {
                self.comments.iter_mut().for_each(|all| {
                    all.insert(part.clone(), std::mem::take(&mut comments));
                });
            }
            for (at, comment) in comments {
                self.push(label(at), format!("[comment: {comment}]"));
            }
        }
        true
    }

    fn story_blocks(&mut self, blocks: &[Block], prefix: &str) {
        let mut lines = Vec::new();
        self.blocks(blocks, prefix, &mut Count::default(), &mut lines);
        for line in lines {
            let table = if line.table.is_empty() { String::new() } else { format!(" ({})", line.table) };
            self.push(format!("{prefix}Paragraph {}{table}", line.number), line.text);
        }
        for drawing in self.drawings.take().into_iter().flatten() {
            self.note(MISPLACED.into());
            if let Drawing::TextBox(text) = drawing {
                self.push(format!("{prefix}Text box"), text);
            }
        }
    }

    // Every paragraph counts, also an empty one and those in a table, so that a number names the same paragraph
    // whatever is shown on its line.
    fn blocks(&mut self, blocks: &[Block], prefix: &str, count: &mut Count, lines: &mut Vec<Line>) {
        for block in blocks {
            match &block.content {
                BlockKind::Paragraph { paragraph } | BlockKind::Heading { paragraph, .. } | BlockKind::ListItem { paragraph, .. } => {
                    count.paragraphs += 1;
                    let place = format!("{prefix}Paragraph {}", count.paragraphs);
                    let mut text = String::new();
                    self.inlines(&paragraph.inlines, &place, &mut text);
                    if let BlockKind::ListItem { list, .. } = &block.content
                        && !text.trim().is_empty()
                    {
                        text.insert_str(0, &self.marker(list, &place));
                    }
                    lines.push(Line { number: count.paragraphs, table: String::new(), text });
                }
                BlockKind::Table { table } => self.table(table, &block.anchor, prefix, count, lines),
                BlockKind::ContentControl { blocks, .. } => self.blocks(blocks, prefix, count, lines),
                BlockKind::Unsupported { element } => {
                    let what = match element.as_str() {
                        "w:p" | "w:tbl" => "Paragraphs or tables with tracked changes not read",
                        _ => "Unsupported content not read",
                    };
                    self.omit(what, format!("after {prefix}Paragraph {}", count.paragraphs));
                }
                _ => {}
            }
        }
    }

    // A table row is one line, so that its cells stay together and an empty one keeps its place. Contracts are also laid
    // out as tables, with whole clauses in a cell. Those keep a line for each paragraph.
    fn table(&mut self, table: &TableData, anchor: &docx_edit::structured::Anchor, prefix: &str, count: &mut Count, lines: &mut Vec<Line>) {
        count.tables += 1;
        let name = format!("table {}", count.tables);
        self.locate_hidden_merge(anchor, prefix, &name);
        for (index, row) in table.rows.iter().enumerate() {
            let place = format!("{name}, row {}{}", index + 1, if row.header { ", header" } else { "" });
            let first = count.paragraphs + 1;
            let mut cells: Vec<Vec<Line>> = Vec::new();
            for cell in &row.cells {
                let mut content = Vec::new();
                // A short row shows only its first paragraph number, even for later cells.
                let location = format!("{prefix}{place}, column {}, ", cell.column + 1);
                self.blocks(&cell.blocks, &location, count, &mut content);
                cells.push(content);
            }
            let size: usize = cells.iter().flatten().map(|line| line.text.len()).sum();
            if size > MAX_ROW_BYTES || cells.iter().flatten().any(|line| !line.table.is_empty()) {
                for (cell, content) in row.cells.iter().zip(cells) {
                    lines.extend(content.into_iter().map(|line| match line.table.is_empty() {
                        true => Line { table: format!("{place}, column {}", cell.column + 1), ..line },
                        false => line,
                    }));
                }
                continue;
            }
            if size == 0 {
                continue;
            }
            let mut columns = vec![String::new(); row.grid_before.min(MAX_COLUMNS) as usize];
            for (cell, content) in row.cells.iter().zip(cells) {
                columns.push(match cell.vertical_merge {
                    VerticalMerge::Continue => MERGED_ABOVE.into(),
                    _ => content.iter().map(|line| line.text.trim()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" / "),
                });
                columns.extend((1..cell.grid_span.min(MAX_COLUMNS)).map(|_| MERGED_LEFT.into()));
            }
            columns.extend(vec![String::new(); row.grid_after.min(MAX_COLUMNS) as usize]);
            lines.push(Line { number: first, table: place, text: columns.join(" | ") });
        }
    }

    // The number Word shows before a list paragraph, with a space after it.
    fn marker(&mut self, list: &ListInfo, place: &str) -> String {
        match list.marker.as_deref() {
            None => {
                self.omit("Clause or list numbers not read", place.into());
                "[number not read] ".into()
            }
            Some(_) if list.marker_hidden => String::new(),
            // Bullets are characters of symbol fonts, which mean nothing in another font.
            Some(marker) if list.format == "bullet" && !marker.is_empty() => "• ".into(),
            Some(marker) if marker.trim().is_empty() => String::new(),
            Some(marker) => format!("{} ", marker.trim()),
        }
    }

    /// Notes something that the text does not show. One note lists all its places.
    fn omit(&mut self, what: &str, place: String) {
        let places = self.omitted.entry(what.into()).or_default();
        if places.last() != Some(&place) {
            places.push(place);
        }
    }

    fn inlines(&mut self, inlines: &[Inline], place: &str, value: &mut String) {
        for inline in inlines {
            for revision in &inline.revisions {
                self.warnings.insert("Tracked changes unresolved".into());
                value.push_str(&format!("[{:?}: ", revision.kind));
            }
            match &inline.content {
                InlineKind::Text { text, display_text } => value.push_str(display_text.as_ref().unwrap_or(text)),
                InlineKind::Equation { latex, text, .. } => value.push_str(latex.as_ref().unwrap_or(text)),
                InlineKind::Tab | InlineKind::Break { .. } => value.push(' '),
                InlineKind::ContentControl { inlines, .. } => self.inlines(inlines, place, value),
                InlineKind::CommentReference { comment_id, .. } => value.push_str(&format!(" [comment {comment_id}]")),
                InlineKind::NoteReference { note_id, .. } => value.push_str(&format!(" [note {note_id}]")),
                InlineKind::Field { field_type, cached_result, .. } => self.field(field_type, cached_result, place, value),
                InlineKind::Image { alt_text, .. } => {
                    self.omit("Images not read", place.into());
                    match alt_text.as_deref().map(str::trim) {
                        Some(alt) if !alt.is_empty() => value.push_str(&format!(" [image: {alt}] ")),
                        _ => value.push_str(" [image] "),
                    }
                }
                InlineKind::Unsupported { element, alt_text, .. } => match (element.as_str(), alt_text) {
                    ("m:oMath" | "m:oMathPara", Some(text)) => value.push_str(text),
                    ("v:rect", _) => {}
                    ("m:oMath" | "m:oMathPara" | "c:chart", _) => self.drawing(Drawing::Other, place, value),
                    ("wps:txbx" | "wps:wsp" | "w:drawing" | "w:pict" | "w:object" | "mc:AlternateContent", _) => {
                        let drawing = match &mut self.drawings {
                            None => Drawing::Other,
                            Some(drawings) => drawings.pop_front().unwrap_or_else(|| {
                                self.warnings.insert(MISPLACED.into());
                                Drawing::Other
                            }),
                        };
                        self.drawing(drawing, place, value);
                    }
                    _ => {
                        self.omit("Unsupported content not read", place.into());
                        value.push_str(" [content not read] ");
                    }
                },
            }
            value.extend(std::iter::repeat_n(']', inline.revisions.len()));
        }
    }

    fn drawing(&mut self, drawing: Drawing, place: &str, value: &mut String) {
        match drawing {
            Drawing::TextBox(text) if text.trim().is_empty() => {}
            Drawing::TextBox(text) => value.push_str(&format!(" [text box: {}] ", text.trim())),
            Drawing::Unread => {
                self.omit("Text boxes not read", place.into());
                value.push_str(" [text box not read] ");
            }
            Drawing::Other => {
                self.omit("Drawings, charts or embedded objects not read", place.into());
                value.push_str(" [drawing not read] ");
            }
        }
    }

    // Word shows a field, such as a cross-reference, with the text that it saved last.
    fn field(&mut self, kind: &str, result: &CachedResult, place: &str, value: &mut String) {
        let kind = kind.to_ascii_uppercase();
        if ["DATE", "TIME"].contains(&kind.as_str()) {
            self.omit("Dates that Word updates, shown as saved last", place.into());
        }
        match result {
            CachedResult::Inline { inlines } => self.inlines(inlines, place, value),
            CachedResult::Blocks { blocks } => {
                let mut lines = Vec::new();
                self.blocks(blocks, "", &mut Count::default(), &mut lines);
                value.push_str(&lines.iter().map(|line| line.text.trim()).collect::<Vec<_>>().join(" "));
            }
            // Entries for an index or a table of contents, and stored values. Word doesn't show them where they are.
            CachedResult::Missing if ["XE", "TC", "TA", "RD", "SET", "PRIVATE"].contains(&kind.as_str()) => {}
            CachedResult::Missing => {
                self.omit("Cross-references or other fields without saved text", place.into());
                value.push_str(" [field without saved text] ");
            }
        }
    }
}

/// Lists places with neighbouring paragraphs or slides together, such as "Paragraph 4–9, 12, Header 1 Paragraph 2".
fn ranges(places: &[String]) -> String {
    let numbered: Vec<(&str, Option<usize>)> = places
        .iter()
        .map(|place| match ["Paragraph ", "Slide "].iter().find_map(|kind| Some(place.split_at(place.rfind(kind)? + kind.len()))) {
            Some((name, number)) if number.parse::<usize>().is_ok() => (name, number.parse().ok()),
            _ => (place.as_str(), None),
        })
        .collect();
    let mut previous = "";
    let runs = numbered.chunk_by(|(name, at), (next, after)| name == next && at.is_some() && at.map(|at| at + 1) == *after);
    runs.map(|run| {
        let (name, first) = run[0];
        let Some(first) = first else {
            previous = "";
            return name.to_string();
        };
        let last = first + run.len() - 1;
        // Only the first of several in a row needs the name.
        let name = if std::mem::replace(&mut previous, name) == name { "" } else { name };
        if first == last { format!("{name}{first}") } else { format!("{name}{first}–{last}") }
    })
    .collect::<Vec<_>>()
    .join(", ")
}
