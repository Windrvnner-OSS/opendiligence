//! Excel (`spreadsheet.worker.ts`): the workbook opens for reading, and each scroll position of a
//! sheet is a frame, a display list of the cells in that viewport with the grid that places them,
//! drawn as a scene.

pub(crate) mod addresses;
mod charts;
pub mod copy;
mod drawings;
mod links;
mod rows;
mod scene;
mod text;

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;

use anyhow::{Context, Result, anyhow};
use betteroffice_xlsx::{CalculationOptions, CellRef, CellValue, SheetId, Viewport, Workbook};
use betteroffice_xlsx::{RangeAddress, RangeTarget, ReadRequest, XlsxAnchor, XlsxExportOptions, XlsxExportScope, XlsxExportSheet};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, unzip_parts_where};
use quick_xml::{Reader, events::Event};
use vello::kurbo::{Affine, Point, Rect, Vec2};
use vello::peniko::Fill;
use xlsx_model::Cell;

use crate::colors;
use crate::fonts::{FontPacks, cjk_text};
use crate::shared::PageScene;

use drawings::Drawings;

pub use betteroffice_xlsx::GridMeta;
pub use links::{HyperlinkRegion, link_location, link_url};

pub struct Xlsx {
    workbook: Workbook,
    fonts: text::SheetFonts,
    pub sheets: Vec<String>,
    /// The workbook holds Chinese, Japanese or Korean text.
    pub wants_cjk: bool,
    file: Vec<u8>,
    packs: FontPacks,
    shown: RefCell<Option<Rc<Shown>>>,
}

/// What the display list of a sheet doesn't tell.
struct Shown {
    sheet: usize,
    /// Its pictures, text boxes and other shapes, or why they can't show.
    drawings: Result<Drawings, String>,
    grid_lines: bool,
    /// The texts of turned cells that break into lines.
    broken: HashSet<String>,
}

/// A range of cells, zero-based and inclusive: top, left, bottom, right (`CellRange`).
pub type Range = [u32; 4];

/// A sheet's extent, frozen panes and what selecting on it needs (`spreadsheet.worker.ts`
/// `show`): its used range, merged cells and hidden rows and columns. CSS px.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SheetLayout {
    pub width: f64,
    pub height: f64,
    pub frozen_rows: u32,
    pub frozen_cols: u32,
    pub scroll_x: f64,
    pub scroll_y: f64,
    pub used: Option<Range>,
    pub merges: Vec<Range>,
    /// Runs of hidden rows and columns, zero-based and inclusive (`parseSpans`).
    pub hidden_rows: Vec<[u32; 2]>,
    pub hidden_cols: Vec<[u32; 2]>,
}

/// One cell as it shows, for a copy or a screen reader (`readCells`).
pub struct CellText {
    pub text: String,
    /// Pastes as it is: a number shown with a sign (`literal`), which a spreadsheet must not
    /// read as text.
    pub literal: bool,
}

/// One viewport of a sheet: its cells as a scene, the grid its headers follow, and its links.
pub struct SheetFrame {
    pub page: PageScene,
    pub grid: GridMeta,
    pub links: Vec<HyperlinkRegion>,
}

/// `bytes` with the addresses that some apps leave out. BetterOffice opens some odd files that `addresses::add` refuses, so
/// those stay as they are.
pub(crate) fn addressed(bytes: &[u8]) -> Cow<'_, [u8]> {
    addresses::add(bytes).unwrap_or(Cow::Borrowed(bytes))
}

/// `bytes` with Geneva, the default font of old Excel files from a Mac, named Verdana. A column is as wide as its number of
/// digits in the default font, and BetterOffice counts Geneva's as Calibri's, which are narrower: numbers turn into `####`.
/// The widths that Excel saved in such files make a digit 6 points at size 9 and 7 at size 10, and Verdana's comes closest.
fn geneva_as_verdana(bytes: &[u8]) -> Result<Cow<'_, [u8]>> {
    let mut styles = unzip_parts_where(bytes, MAX_TOTAL_UNCOMPRESSED_BYTES, |part| part == "xl/styles.xml").map_err(|e| anyhow!(e))?;
    for (_, data) in &mut styles {
        let text = std::str::from_utf8(data)?;
        // The default font comes first.
        if !text.split_once("<name val=\"").is_some_and(|(_, first)| first.starts_with("Geneva\"")) {
            return Ok(Cow::Borrowed(bytes));
        }
        *data = text.replace("<name val=\"Geneva\"", "<name val=\"Verdana\"").into_bytes();
    }
    addresses::replaced(bytes, styles)
}

/// Where the formula results that a workbook shows come from.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Results {
    /// Excel saved them.
    Saved,
    /// The file has none for some formula, or asks to be calculated when it opens, so the engine gave them.
    Calculated,
    /// The file needs that too, but the calculation did not settle, so they are what it holds.
    Unsettled,
}

/// Opens `bytes` with the results Excel saved. BetterOffice reads some formulas differently from Excel, and a figure that
/// follows from one is wrong without an error, so it only calculates a workbook that needs it. `now_serial` is the local
/// time as a 1900-system serial, for `NOW()` and `TODAY()`.
pub(crate) fn open_workbook(bytes: &[u8], now_serial: Option<f64>) -> Result<(Workbook, Results)> {
    let mut workbook = Workbook::open_for_read(bytes)?;
    let mut sheets = (0..workbook.sheet_count()).filter_map(|i| workbook.sheet(SheetId(i as u32)).ok());
    let has_results = sheets.all(|sheet| sheet.iter_cells().all(|(_, cell)| cell.formula.is_none() || cell.value != CellValue::Empty));
    if has_results && !asks_for_calculation(bytes)? {
        return Ok((workbook, Results::Saved));
    }
    let result = workbook.recalculate_all(CalculationOptions { now_serial });
    // One that did not settle puts a circular cell at 0, and everything that reads it follows.
    if result.budget_exhausted || !result.cycle_cells.is_empty() || !result.limited_cells.is_empty() {
        return Ok((Workbook::open_for_read(bytes)?, Results::Unsettled));
    }
    Ok((workbook, Results::Calculated))
}

// As files that openpyxl and XlsxWriter write do: they hold no results, or 0 for each.
fn asks_for_calculation(bytes: &[u8]) -> Result<bool> {
    let parts = unzip_parts_where(bytes, MAX_TOTAL_UNCOMPRESSED_BYTES, |part| part == "xl/workbook.xml").map_err(|e| anyhow!(e))?;
    let Some((_, data)) = parts.first() else { return Ok(false) };
    let mut reader = Reader::from_reader(data.as_slice());
    loop {
        match reader.read_event()? {
            Event::Eof => return Ok(false),
            Event::Start(node) | Event::Empty(node) if node.local_name().as_ref() == b"calcPr" => {
                let asks = node.try_get_attribute("fullCalcOnLoad")?;
                return Ok(asks.is_some_and(|asks| matches!(asks.value.as_ref(), b"1" | b"true")));
            }
            _ => {}
        }
    }
}

impl Xlsx {
    /// Opens `bytes` with the results that the extracted text shows too.
    pub fn open(bytes: &[u8], packs: &FontPacks, now_serial: Option<f64>) -> Result<Xlsx> {
        let bytes = addressed(bytes);
        let bytes = rows::show(&bytes).unwrap_or(Cow::Borrowed(&bytes));
        let bytes = geneva_as_verdana(&bytes).unwrap_or(Cow::Borrowed(&bytes));
        let bytes = colors::resolve(&bytes).unwrap_or(Cow::Borrowed(&bytes));
        let (mut workbook, _) = open_workbook(&bytes, now_serial)?;
        let bytes = charts::complete(&bytes, &workbook).unwrap_or(Cow::Borrowed(&bytes));
        if let Cow::Owned(bytes) = &bytes {
            (workbook, _) = open_workbook(bytes, now_serial)?;
        }
        let sheets = (0..workbook.sheet_count()).map(|i| workbook.sheet(SheetId(i as u32)).map(|s| s.name.clone()).unwrap_or_default()).collect();
        let drawings = unzip_parts_where(&bytes, MAX_TOTAL_UNCOMPRESSED_BYTES, |part| part.starts_with("xl/drawings/drawing")).unwrap_or_default();
        let wants_cjk = has_cjk_content(&workbook) || drawings.iter().any(|(_, data)| cjk_text(&String::from_utf8_lossy(data)));
        let fonts = text::SheetFonts::new(packs.clone());
        Ok(Xlsx { file: bytes.into_owned(), workbook, fonts, sheets, wants_cjk, packs: packs.clone(), shown: RefCell::default() })
    }

    pub fn layout(&mut self, sheet: usize) -> Result<SheetLayout> {
        self.workbook.set_active_sheet(SheetId(u32::try_from(sheet).context("sheet index")?))?;
        let info = self.workbook.sheet_info()?;
        let mut layout = SheetLayout {
            width: f64::from(info.content_width),
            height: f64::from(info.content_height),
            frozen_rows: info.frozen_rows,
            frozen_cols: info.frozen_cols,
            scroll_x: f64::from(info.initial_scroll_x),
            scroll_y: f64::from(info.initial_scroll_y),
            ..SheetLayout::default()
        };
        if let Ok(drawings) = &self.shown(sheet).drawings {
            // Room to scroll past the last one, as past the last cell.
            let end = drawings.end + (64.0, 20.0);
            (layout.width, layout.height) = (layout.width.max(end.x), layout.height.max(end.y));
        }
        if let Some(exported) = self.exported(sheet) {
            layout.used = exported.used_range.as_deref().and_then(parse_range);
            layout.merges = exported.merges.iter().filter_map(|m| anchor_range(&m.anchor)).collect();
            layout.hidden_rows = spans(&exported.hidden_rows, false);
            layout.hidden_cols = spans(&exported.hidden_columns, true);
        }
        Ok(layout)
    }

    /// What a sheet holds besides its cells.
    fn exported(&self, sheet: usize) -> Option<XlsxExportSheet> {
        // One cell is enough: the lists before the cells are complete however soon the export
        // stops (`spreadsheet.worker.ts` `layout`).
        let options = XlsxExportOptions {
            scope: Some(vec![XlsxExportScope { sheet: sheet as u32, range: Some("A1:XFD1048576".into()) }]),
            max_cells: Some(1),
            include_defined_names: Some(false),
            ..XlsxExportOptions::default()
        };
        self.workbook.export_structured(&options).ok()?.ok()?.content.sheets.into_iter().next()
    }

    fn shown(&self, sheet: usize) -> Rc<Shown> {
        if let Some(shown) = self.shown.borrow().as_ref().filter(|shown| shown.sheet == sheet) {
            return shown.clone();
        }
        let exported = self.exported(sheet);
        let drawing = exported.as_ref().and_then(|sheet| sheet.objects.iter().find_map(|object| object.source.as_ref()));
        let drawings = drawing.map_or(Ok(Drawings::default()), |drawing| {
            let cell = |row, col| self.position(sheet, row, col).map(|[x0, y0, x1, y1]| Rect { x0, y0, x1, y1 });
            Drawings::open(&self.file, &drawing.part, &self.packs, cell).map_err(|e| format!("{e:#}"))
        });
        let part = exported.and_then(|sheet| sheet.source).map(|source| source.part);
        let part = unzip_parts_where(&self.file, MAX_TOTAL_UNCOMPRESSED_BYTES, |name| Some(name) == part.as_deref());
        let grid_lines = part.ok().and_then(|mut parts| parts.pop()).is_none_or(|(_, data)| has_grid_lines(&data).unwrap_or(true));
        let shown = Rc::new(Shown { sheet, drawings, grid_lines, broken: broken_texts(&self.workbook, sheet) });
        *self.shown.borrow_mut() = Some(shown.clone());
        shown
    }

    /// The cells of `range` on `sheet` as they show, row by row (`read`).
    pub fn cells(&self, sheet: usize, range: Range) -> Result<Vec<Vec<CellText>>> {
        let [top, left, bottom, right] = range;
        let target = RangeTarget {
            sheet_id: format!("sheet:{sheet}"),
            range: RangeAddress::RowCol { start: betteroffice_xlsx::CellPosition { row: top, col: left }, end: betteroffice_xlsx::CellPosition { row: bottom, col: right } },
        };
        let read = self.workbook.read_cells(&ReadRequest { ranges: vec![target] })?.map_err(|refusal| anyhow::anyhow!("{refusal:?}"))?;
        let cells = read.ranges.into_iter().next().map(|r| r.cells).unwrap_or_default();
        Ok(cells.into_iter().map(|row| row.into_iter().map(|cell| CellText { literal: literal(&cell), text: cell.display_text }).collect()).collect())
    }

    /// Where cell `row`, `col` of `sheet` starts and the next one does, in the sheet's scroll
    /// coordinates (`position`): x, y, then the cell after it diagonally.
    pub fn position(&self, sheet: usize, row: u32, col: u32) -> Result<[f64; 4]> {
        let rect = self.workbook.cell_rect(SheetId(u32::try_from(sheet).context("sheet index")?), CellRef::new(row, col))?;
        Ok([f64::from(rect.x), f64::from(rect.y), f64::from(rect.x + rect.w), f64::from(rect.y + rect.h)])
    }

    /// The cells of `sheet` in the viewport at `x`, `y` (the body's scroll; frozen panes stay),
    /// `width` by `height` px, their bordered lines snapped to device pixels at `ratio` device
    /// pixels per px.
    pub fn frame(&self, sheet: usize, x: f64, y: f64, width: f64, height: f64, ratio: f64) -> Result<SheetFrame> {
        let viewport = Viewport { x: x.max(0.0) as f32, y: y.max(0.0) as f32, width: width.max(1.0) as f32, height: height.max(1.0) as f32 };
        let list = self.workbook.display_list_for(SheetId(u32::try_from(sheet).context("sheet index")?), &viewport)?;
        let edge = match self.workbook.sheet(SheetId(sheet as u32))?.freeze_pane {
            Some(frozen) => self.position(sheet, frozen.rows, frozen.cols).map(|[x, y, ..]| Point::new(x, y))?,
            None => Point::ZERO,
        };
        // Frozen parts don't scroll. The line at their edge stays on top.
        let parts = |edge: f64, scroll: f32, size: f32| match edge {
            0.0 => vec![(0.0, f64::from(size), f64::from(scroll))],
            _ => vec![(0.0, edge - 1.0, 0.0), (edge + 1.0, f64::from(size), f64::from(scroll))],
        };
        let columns = parts(edge.x, viewport.x, viewport.width);
        let rows = parts(edge.y, viewport.y, viewport.height);
        let shown = self.shown(sheet);
        let mut next = 0;
        let page = scene::translate_sheet(&list, ratio as f32, &self.fonts, shown.grid_lines, &shown.broken, |chart, scene, skipped| {
            let drawings = match &shown.drawings {
                Ok(drawings) => drawings,
                Err(reason) => {
                    if chart.is_none() {
                        skipped.record("drawing", reason.clone());
                    }
                    return true;
                }
            };
            let Some(slides) = &drawings.slides else { return true };
            while drawings.places.get(next).is_some_and(|place| chart.is_none_or(|chart| *place <= chart)) {
                for (&(x0, x1, x), &(y0, y1, y)) in columns.iter().flat_map(|column| rows.iter().map(move |row| (column, row))) {
                    let visible = Rect { x0, y0, x1, y1 };
                    match slides.objects(next, visible + Vec2::new(x, y)) {
                        Ok((objects, left_out)) => {
                            scene.push_clip_layer(Fill::NonZero, Affine::IDENTITY, &visible);
                            scene.append(&objects, Some(Affine::translate((-x, -y))));
                            scene.pop_layer();
                            skipped.add(left_out);
                        }
                        Err(e) => skipped.record("drawing", format!("{e:#}")),
                    }
                }
                next += 1;
            }
            chart.is_none_or(|chart| !drawings.grouped.contains(&chart))
        })?;
        Ok(SheetFrame { page, grid: list.grid, links: list.hyperlinks })
    }
}

/// Whether the workbook contains any Chinese, Japanese or Korean text in shared strings, sheet
/// names, custom number formats, cell values (including formula results), or chart XML.
fn has_cjk_content(workbook: &Workbook) -> bool {
    let model = workbook.model();
    if model.shared_strings.iter().any(|s| cjk_text(s)) {
        return true;
    }
    if model.sheets.iter().any(|s| cjk_text(&s.name)) {
        return true;
    }
    if model.styles.num_fmts.iter().any(|(_, code)| cjk_text(code)) {
        return true;
    }
    for sheet in &model.sheets {
        if sheet.iter_cells().any(|(_, cell)| matches!(&cell.value, CellValue::Text { value } if cjk_text(value))) {
            return true;
        }
        if sheet.charts.iter().any(|chart| chart.raw_xml.as_deref().is_some_and(cjk_text)) {
            return true;
        }
    }
    false
}

fn has_grid_lines(sheet: &[u8]) -> Result<bool> {
    let mut reader = Reader::from_reader(sheet);
    loop {
        match reader.read_event()? {
            Event::Start(node) | Event::Empty(node) if node.local_name().as_ref() == b"sheetView" => {
                let on = node.try_get_attribute("showGridLines")?;
                return Ok(!on.is_some_and(|on| matches!(on.value.as_ref(), b"0" | b"false")));
            }
            Event::Start(node) if node.local_name().as_ref() == b"sheetData" => return Ok(true),
            Event::Eof => return Ok(true),
            _ => {}
        }
    }
}

fn broken_texts(workbook: &Workbook, sheet: usize) -> HashSet<String> {
    let model = workbook.model();
    let breaks = |style: u32| {
        let alignment = model.styles.alignment_for(style);
        alignment.is_some_and(|alignment| alignment.wrap_text && !alignment.shrink_to_fit && alignment.text_rotation.is_some_and(|turn| turn != 0))
    };
    let styles: HashSet<u32> = (0..model.styles.cell_xfs.len() as u32).filter(|style| breaks(*style)).collect();
    if styles.is_empty() {
        return HashSet::new();
    }
    let text = |cell: &Cell| match &cell.value {
        CellValue::Text { value } if cell.style.is_some_and(|style| styles.contains(&style)) => Some(value.to_string()),
        _ => None,
    };
    model.sheets[sheet].iter_cells().filter_map(|(_, cell)| text(cell)).collect()
}

/// The sheet's last cell, zero-based: row 1,048,576 in column XFD (`lastCell`).
pub const LAST_CELL: [u32; 2] = [1_048_575, 16_383];

/// The cells an export anchor names: a cell or range anchor's (`anchorRange`).
fn anchor_range(anchor: &XlsxAnchor) -> Option<Range> {
    match anchor {
        XlsxAnchor::Cell { a1, .. } | XlsxAnchor::Range { a1, .. } => parse_range(a1),
        _ => None,
    }
}

/// An A1 cell or range, such as "B2" or "A1:F20" (`parseRange`).
fn parse_range(a1: &str) -> Option<Range> {
    let mut corners = a1.split(':');
    let first = parse_cell(corners.next()?)?;
    let last = match corners.next() {
        Some(c) => parse_cell(c)?,
        None => first,
    };
    Some([first[0].min(last[0]), first[1].min(last[1]), first[0].max(last[0]), first[1].max(last[1])])
}

/// "$B$2" or "B2" as row, column.
fn parse_cell(a1: &str) -> Option<[u32; 2]> {
    let a1 = a1.trim_start_matches('$');
    let split = a1.find(|c: char| !c.is_ascii_alphabetic())?;
    let (letters, digits) = a1.split_at(split);
    let col = column_index(letters)?;
    let row = digits.trim_start_matches('$').parse::<u32>().ok().filter(|r| *r >= 1)? - 1;
    (row <= LAST_CELL[0] && col <= LAST_CELL[1]).then_some([row, col])
}

/// A column's zero-based index from its one to three letters (`columnIndex`).
fn column_index(letters: &str) -> Option<u32> {
    if letters.is_empty() || letters.len() > 3 || !letters.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    Some(letters.bytes().fold(0u32, |n, b| n * 26 + u32::from(b.to_ascii_uppercase() - b'A' + 1)) - 1)
}

/// Hidden row spans such as "5:7", or column spans such as "C:D" (`parseSpans`).
pub(crate) fn spans(list: &[String], columns: bool) -> Vec<[u32; 2]> {
    list.iter()
        .filter_map(|span| {
            let (first, last) = span.split_once(':').unwrap_or((span, span));
            let index = |s: &str| if columns { column_index(s) } else { s.parse::<u32>().ok().filter(|n| *n >= 1).map(|n| n - 1) };
            let (start, end) = (index(first)?, index(last)?);
            (end >= start).then_some([start, end])
        })
        .collect()
}

/// Whether a cell's text pastes as it is: a number shown with a sign, such as "-12.50", which
/// quoting would paste as text (`literal`).
fn literal(cell: &betteroffice_xlsx::CellRead) -> bool {
    let text = cell.display_text.as_str();
    let Some(rest) = text.strip_prefix(['-', '+']) else { return false };
    if !matches!(cell.value, betteroffice_xlsx::CellValue::Number { .. }) || rest.is_empty() {
        return false;
    }
    // An exponent may close it: "-1.2e+05".
    let body = match rest.rsplit_once(['e', 'E']) {
        Some((b, e)) if e.len() > 1 && e.starts_with(['-', '+']) && e[1..].bytes().all(|c| c.is_ascii_digit()) => b,
        _ => rest,
    };
    !body.is_empty() && body.chars().all(|c| c.is_ascii_digit() || c.is_whitespace() || ".,%".contains(c) || is_currency(c))
}

/// A currency symbol (`\p{Sc}`).
fn is_currency(c: char) -> bool {
    matches!(c, '$' | '\u{a2}'..='\u{a5}' | '\u{58f}' | '\u{60b}' | '\u{7fe}' | '\u{7ff}' | '\u{9f2}' | '\u{9f3}' | '\u{9fb}' | '\u{af1}' | '\u{bf9}' | '\u{e3f}' | '\u{17db}' | '\u{20a0}'..='\u{20c0}' | '\u{a838}' | '\u{fdfc}' | '\u{fe69}' | '\u{ff04}' | '\u{ffe0}' | '\u{ffe1}' | '\u{ffe5}' | '\u{ffe6}')
}
