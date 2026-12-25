//! A byte-only adapter. Core owns file access, permissions, backup and replacement.
#![forbid(unsafe_code)]

use anyhow::{Context, Result, bail, ensure};
use betteroffice_xlsx::{
    CellRange, CellRef, CellValue, DateSystem, EditOperation, EditRequest, EditStep, RangeAddress,
    RangeTarget, ReadRequest, Sheet, SheetId, Workbook, WorkbookModel, XlsxExportOptions,
    XlsxExportScope, XlsxSheetVisibility, translate_formula,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    io::{Read, Write},
};
use xlsx_calc::{TokKind, lex_for_rewrite, parse_formula, references};
use xlsx_model::{
    FormatCode, MAX_COLS, MAX_ROWS, Stylesheet,
    addr::col_to_letters,
    numfmt::{builtin_format_code, format_value},
};

// A refusal meant for the banker, which the app passes on.
macro_rules! refuse {
    ($($text:tt)*) => { anyhow::bail!("Refused: {}", format!($($text)*)) };
}
// The Office engine opens workbooks with the same step.
#[path = "../../../desktop/crates/office-preview/src/xlsx/addresses.rs"]
mod addresses;
mod package;
#[cfg(test)]
mod tests;

#[derive(Deserialize)]
struct Batch {
    sheet: String,
    header: u32,
    append: u32,
    // The cells of the log's own headings.
    own: Vec<String>,
    // The rows of the questions so far. If some have a number, only those.
    asked: Vec<u32>,
    changes: Vec<Change>,
}
#[derive(Deserialize)]
struct Change {
    cell: String,
    before: Value,
    value: Value,
}

impl Change {
    fn at(&self) -> Result<CellRef> {
        (CellRef::parse_a1(&self.cell).ok()).context("Invalid address")
    }
}

fn literal(value: &Value) -> Result<CellValue> {
    match value {
        Value::String(s) if s.is_empty() => Ok(CellValue::Empty),
        Value::String(s) => Ok(CellValue::Text { value: s.clone() }),
        Value::Number(n) => Ok(CellValue::Number {
            value: n.as_f64().context("Invalid number")?,
        }),
        _ => bail!("Expected a literal number or text"),
    }
}

// Reading and writing share both tests, so a date written here reads back as one.
// Try the format on 2026-12-21. A full date shows the day and the year.
fn is_date(format: &str) -> bool {
    let value = CellValue::Number { value: 46_377.0 };
    let shown = format_value(&value, format, DateSystem::V1900).text;
    shown.contains("21") && shown.contains("26")
}

// Days since 1970-01-01, for a serial that Excel shows as a date (up to 9999-12-31).
fn unix_days(system: DateSystem, serial: f64) -> Option<i64> {
    system
        .serial_to_unix_days(serial)
        .filter(|&days| serial >= 0.0 && days <= 2_932_896)
}

fn serial(system: DateSystem, days: i64) -> Result<i64> {
    let offset = match system {
        DateSystem::V1900 => 25_569,
        DateSystem::V1904 => 24_107,
    };
    ensure!(
        unix_days(system, (days + offset) as f64) == Some(days),
        "Invalid date"
    );
    Ok(days + offset)
}

fn shows_dates(styles: &Stylesheet, sheet: &Sheet, at: CellRef) -> bool {
    is_date(
        match styles.format_code_for(sheet.effective_style(at).unwrap_or(0)) {
            FormatCode::Custom(code) => code,
            FormatCode::Builtin(id) => builtin_format_code(id).unwrap_or("General"),
        },
    )
}

// Only a cell that already shows dates gets a real one. Others get the text. The app also names a date that was there by
// its text.
fn resolve_dates(book: &WorkbookModel, batch: &mut Batch) -> Result<()> {
    let (_, sheet) = book
        .sheet_by_name(&batch.sheet)
        .context("Confirm the sheet name")?;
    let text =
        |value| format_value(&CellValue::Number { value }, "yyyy-mm-dd", book.date_system).text;
    for change in &mut batch.changes {
        let at = change.at()?;
        if let Some(&CellValue::Number { value }) = sheet.cell(at).map(|cell| &cell.value)
            && shows_dates(&book.styles, sheet, at)
            && change.before == text(value)
        {
            change.before = json!(value);
        }
        let Some(days) = change.value.get("days").and_then(Value::as_i64) else {
            continue;
        };
        let value = serial(book.date_system, days)?;
        change.value = if shows_dates(&book.styles, sheet, at) {
            json!(value)
        } else {
            json!(text(value as f64))
        };
    }
    Ok(())
}

fn inspect(book: &Workbook) -> Result<()> {
    serde_json::to_writer(std::io::stdout().lock(), &catalog(book)?)?;
    Ok(())
}

// The formulas of cells and names, except for the names that Excel keeps for print areas, filters and custom views.
fn formulas(
    model: &WorkbookModel,
) -> impl Iterator<Item = (&String, Option<(SheetId, CellRef)>, &String)> {
    let cells = (model.sheets.iter().zip(0..)).flat_map(|(sheet, index)| {
        (sheet.iter_cells()).filter_map(move |(at, cell)| {
            Some((
                &sheet.name,
                Some((SheetId(index), at)),
                cell.formula.as_ref()?,
            ))
        })
    });
    let names = (model.defined_names.iter())
        .filter(|name| !name.name.starts_with("_xlnm.") && !name.name.contains(".wvu."))
        .map(|name| (&name.name, None, &name.formula));
    cells.chain(names)
}

// Neighbours in a column are named together, such as "Summary!B2:B40", because a formula is often filled down.
fn places(cells: &BTreeMap<(u32, u32, &String), Vec<u32>>, names: &[String]) -> Vec<String> {
    let runs = cells.iter().flat_map(|(&(_, col, sheet), rows)| {
        // A formula can read the same range twice.
        (rows.chunk_by(|row, next| next - row < 2)).map(move |run| {
            let [first, last] =
                [run[0], run[run.len() - 1]].map(|row| CellRef::new(row, col).to_a1());
            if first == last {
                format!("{sheet}!{first}")
            } else {
                format!("{sheet}!{first}:{last}")
            }
        })
    });
    runs.chain(names.iter().cloned()).collect()
}

// The ranges across sheets with simple names, which Excel writes without quotes, and those that end at a fixed row
// through INDEX or TAKE.
fn counted(formula: &str) -> Vec<(Option<String>, CellRange)> {
    use TokKind::{Colon, ColumnRange, Comma, Ident, LParen, Num, Range, Ref};
    let tokens = lex_for_rewrite(formula).unwrap_or_default();
    let kinds = tokens
        .into_iter()
        .map(|token| token.kind)
        .collect::<Vec<_>>();
    let found = (0..kinds.len()).filter_map(|i| {
        let (sheet, start, area, row) = match &kinds[i..] {
            [Ident(first), Colon, Range { sheet, range }, ..] => {
                let sheets = format!("{first}:{}", sheet.as_ref()?);
                return Some((Some(sheets), range.start, range.end));
            }
            [
                Ident(call),
                LParen,
                Range { sheet, range },
                Comma,
                Num(row),
                ..,
            ] if call.ends_with("TAKE") => (sheet, range.start, *range, row),
            [
                Ref { sheet, cell },
                Colon,
                Ident(call),
                LParen,
                Range { range, .. },
                Comma,
                Num(row),
                ..,
            ] if call == "INDEX" => (sheet, *cell, *range, row),
            [
                Ref { sheet, cell },
                Colon,
                Ident(call),
                LParen,
                ColumnRange { range, .. },
                Comma,
                Num(row),
                ..,
            ] if call == "INDEX" => (sheet, *cell, range.cell_range(), row),
            _ => return None,
        };
        let end = area.start.row + (*row as u32).checked_sub(1)?;
        Some((sheet.clone(), start, CellRef::new(end, area.end.col)))
    });
    let plain = |at: CellRef| CellRef::new(at.row, at.col);
    found
        .map(|(sheet, start, end)| (sheet, CellRange::new(plain(start), plain(end))))
        .collect()
}

fn catalog(book: &Workbook) -> Result<Value> {
    let read = book
        .read_cells(&ReadRequest::default())?
        .ok()
        .context("Cannot read catalog")?;
    let hides = |visibility| visibility != XlsxSheetVisibility::Visible;
    let hides_sheets = (read.sheets.iter()).any(|sheet| hides(sheet.visibility));
    // Each range in a formula or name, by sheet, and the names and the rows of each column that read it.
    type Readers<'a> = (BTreeMap<(u32, u32, &'a String), Vec<u32>>, Vec<String>);
    let mut reads = vec![BTreeMap::<_, Readers>::new(); book.model().sheets.len()];
    let ranges = |text: &str| text.contains(':') || text.to_ascii_uppercase().contains("OFFSET(");
    let charts = (book.model().sheets.iter()).flat_map(|sheet| {
        (sheet.charts.iter()).flat_map(move |chart| {
            let at = (chart.anchor.from_cell()).map(|at| CellRef::new(at.row, at.col).to_a1());
            let place = at.map_or(format!("on {}", sheet.name), |at| {
                format!("at {}!{at}", sheet.name)
            });
            (chart.refs.iter()).map(move |read| (format!("the chart {place}"), &read.formula))
        })
    });
    let owners = (formulas(book.model()))
        .map(|(owner, cell, formula)| {
            (
                cell.map(|at| (at, owner)),
                format!("the name {owner}"),
                formula,
            )
        })
        .chain(charts.map(|(chart, formula)| (None, chart, formula)));
    for (cell, label, formula) in owners.filter(|(.., text)| ranges(text)) {
        let read = |text: &str| {
            let written = parse_formula(text).map(|formula| references(&formula));
            [written.unwrap_or_default(), counted(text)].concat()
        };
        for (name, range) in read(formula) {
            let find = |name: &str| book.model().sheet_by_name(name).map(|(SheetId(id), _)| id);
            let sheets = match &name {
                Some(name) => {
                    let (first, last) = name.split_once(':').unwrap_or((name, name));
                    find(first).zip(find(last))
                }
                None => cell.map(|((SheetId(own), _), _)| (own, own)),
            };
            let Some((first, last)) = sheets else {
                continue;
            };
            // One that ends in the row above is a total or a running count. So is one that ends in its own row, unless it
            // would read the same range from far below, such as a share of the total.
            let running = cell.is_some_and(|((SheetId(own), at), _)| {
                let moved = || translate_formula(formula, at, CellRef::new(MAX_ROWS / 2, at.col));
                let same = |moved: String| read(&moved).contains(&(name.clone(), range));
                own == first
                    && own == last
                    && (at.row == range.end.row + 1
                        || at.row == range.end.row && !moved().is_ok_and(same))
            });
            let column = range.end.row + 1 == MAX_ROWS;
            if range.start.row >= range.end.row || column || running {
                continue;
            }
            for sheet in first..=last {
                let (cells, names) = (reads[sheet as usize])
                    .entry([range.start, range.end].map(|at| at.to_a1()))
                    .or_default();
                match cell {
                    Some(((own, at), owner)) => {
                        (cells.entry((own.0, at.col, owner)).or_default()).push(at.row)
                    }
                    None => names.push(label.clone()),
                }
            }
        }
    }
    let mut sheets = Vec::new();
    for (entry, (index, model)) in read.sheets.iter().zip((0..).zip(&book.model().sheets)) {
        if hides(entry.visibility) {
            sheets.push(json!({"name":entry.name,"visibility":entry.visibility,"editable":false,"internal":true,"tables":[],"merged":[],"formulas":[],"reads":[],"hidden":{},"hiddenRows":[],"hiddenColumns":[],"cells":{}}));
            continue;
        }
        // The merged area of each cell.
        let areas = (model.merges.iter())
            .flat_map(|area| (model.cells_in_range(*area)).map(move |(at, _)| (at, area)))
            .collect::<HashMap<_, _>>();
        let totals = (book.model().tables.iter())
            .filter(|table| table.sheet.0 == index)
            .filter_map(|table| {
                let mut range = table.range;
                range.start.row = table.totals_range()?.0;
                Some(range)
            })
            .collect::<Vec<_>>();
        let in_totals = |at| totals.iter().any(|range| range.contains(at));
        let (mut cells, mut hidden) = (serde_json::Map::new(), serde_json::Map::new());
        let mut formulas = BTreeMap::<_, Vec<_>>::new();
        for (at, cell) in model.iter_cells().filter(|&(at, _)| !in_totals(at)) {
            if let Some(formula) = &cell.formula {
                // Moved to the same row far below, the formulas of a column that was filled down are equal.
                let moved = translate_formula(formula, at, CellRef::new(MAX_ROWS / 2, at.col))?;
                let same = formulas.entry((at.col, moved)).or_default();
                same.push(at.to_a1());
            }
            let blank = cell.formula.is_none() && cell.value == CellValue::Empty;
            let shown = !model.row_hidden(at.row) && !model.col_hidden(at.col);
            let area = areas.get(&at).filter(|_| shown);
            // An area in one row is like a single cell.
            if blank && area.is_none_or(|area| area.start.row == area.end.row) {
                continue;
            }
            let value = match cell.value {
                _ if area.is_some_and(|area| area.start != at) => Value::Null,
                CellValue::Text { ref value } => json!(value),
                CellValue::Number { value } => {
                    let date = value.fract() == 0.0 && shows_dates(&book.model().styles, model, at);
                    match unix_days(book.model().date_system, value) {
                        Some(days) if date => json!({"days":days}),
                        _ => json!(value),
                    }
                }
                _ => Value::Null,
            };
            let place = if shown { &mut cells } else { &mut hidden };
            place.insert(at.to_a1(), value);
        }
        let tables = (book.model().tables.iter())
            .filter(|table| table.sheet.0 == index)
            .map(|table| {
                let (start, end) = (table.range.start, table.range.end);
                let columns = [start.col, end.col].map(col_to_letters);
                json!({"columns":columns,"rows":[start.row + 1, end.row + 1],"totals":table.totals_rows > 0,"headings":table.header_rows > 0})
            })
            .collect::<Vec<_>>();
        let merged = (model.merges.iter())
            .map(|range| [range.start, range.end].map(|at| at.to_a1()))
            .collect::<Vec<_>>();
        let rows = (model.hidden_row_spans(0..=MAX_ROWS - 1))
            .map(|(first, last)| [first + 1, last + 1])
            .collect::<Vec<_>>();
        let columns = (model.hidden_col_spans(0..=MAX_COLS - 1))
            .map(|(first, last)| [first, last].map(col_to_letters))
            .collect::<Vec<_>>();
        let hides_cells = model.used_range().is_some_and(|CellRange { start, end }| {
            (model.hidden_row_spans(start.row..=end.row))
                .chain(model.hidden_col_spans(start.col..=end.col))
                .next()
                .is_some()
        });
        sheets.push(json!({"name":entry.name,"visibility":entry.visibility,"editable":entry.editable,"internal":hides_cells || hides_sheets,"tables":tables,"merged":merged,"formulas":formulas.into_values().collect::<Vec<_>>(),"reads":reads[index as usize].iter().map(|([from, to], (cells, names))| json!([from, to, places(cells, names)])).collect::<Vec<_>>(),"hidden":hidden,"hiddenRows":rows,"hiddenColumns":columns,"cells":cells}));
    }
    Ok(sheets.into())
}

fn main() -> Result<()> {
    let mut input = Vec::new();
    std::io::stdin().take(24 << 20).read_to_end(&mut input)?;
    let mut parts = input.splitn(2, |&b| b == b'\n');
    let batch: Option<Batch> = serde_json::from_slice(parts.next().context("Missing batch")?)?;
    let source = parts.next().context("Missing workbook")?;
    let file = addresses::add(source)?;
    let Some(mut batch) = batch else {
        return inspect(&Workbook::open(&file)?);
    };
    // Only the library writes Excel's codes.
    let coded = |s: &str| s.contains("_x") || s.contains(package::needs_code);
    let text_only = batch.append == 0
        && !batch.changes.is_empty()
        && batch.changes.iter().all(|change| {
            change.before.as_str().is_some_and(|s| !s.is_empty())
                && (change.value.as_str()).is_some_and(|s| !s.is_empty() && !coded(s))
        });
    let staged = edit(&file, &mut batch, text_only)?;
    package::check_xml(source, &staged)?;
    std::io::stdout().lock().write_all(&staged)?;
    Ok(())
}

fn edit(bytes: &[u8], batch: &mut Batch, text_only: bool) -> Result<Vec<u8>> {
    // Keep the untouched model. Recalculating on open can overwrite unrelated saved caches.
    let book = Workbook::open(bytes)?;
    let mut original = book.model().clone();
    let (bytes, mut formulas) = package::take_out(bytes)?;
    let (bytes, added) = package::prepare(&bytes, batch, &book, &mut original, &mut formulas)?;
    resolve_dates(&original, batch)?;
    let mut book = Workbook::open(&bytes)?;
    let (id, sheet) = book
        .model()
        .sheet_by_name(&batch.sheet)
        .context("Confirm the sheet name")?;
    ensure!(sheet.name == batch.sheet, "Confirm the sheet name");
    let own = (batch.own.iter().map(|cell| CellRef::parse_a1(cell)))
        .collect::<Result<Vec<_>, _>>()
        .ok()
        .context("Invalid address")?;
    let target = |a1: &str| RangeTarget {
        sheet_id: format!("sheet:{}", id.0),
        range: RangeAddress::A1 { a1: a1.into() },
    };
    let source = original.sheet(id).context("Missing sheet")?;
    let mut values = BTreeMap::new();
    let mut texts = BTreeMap::new();
    let mut ranges = Vec::new();
    for change in &batch.changes {
        let at = change.at()?;
        let whole = |area: &CellRange| area.start == at && area.end.row == at.row;
        if sheet.col_hidden(at.col) || (sheet.merges.iter()).any(|r| r.contains(at) && !whole(r)) {
            refuse!("{}!{} is hidden or merged", batch.sheet, change.cell);
        }
        let copied = change.value.get("formulaRow").is_some();
        if !copied
            && (source.cell(at).is_some_and(|cell| cell.formula.is_some())
                || source.array_formulas().any(|(_, range)| range.contains(at)))
        {
            refuse!(
                "{}!{} is a formula. Clear it in Excel if the app should fill in this cell",
                batch.sheet,
                change.cell
            );
        }
        if at.row + 1 == batch.header && change.before == "" {
            let column = CellRange::new(at, CellRef::new(u32::MAX, at.col));
            if let Some(merge) = sheet.merges.iter().find(|r| r.overlaps(&column)) {
                refuse!("{}!{} is merged", batch.sheet, merge.to_a1());
            }
            // Excel sorts only the columns in the table or filter, so a new one beside it would no longer match its rows.
            let mut tables = (book.model().tables.iter())
                .filter(|t| t.sheet == id)
                .map(|t| t.range)
                .chain(sheet.auto_filter.iter().map(|f| f.range));
            if tables.any(|r| own.iter().any(|&cell| r.contains(cell)) && !r.contains(at)) {
                refuse!(
                    "{}!{} is outside the log's table or filter. Add this heading in Excel, inside the table or filter, \
                     then check the columns in Project Settings",
                    batch.sheet,
                    change.cell
                );
            }
        }
        ranges.push(target(&change.cell));
        if copied {
            continue;
        }
        texts.extend((change.value.as_str()).map(|text| ((at.row, at.col), text)));
        values.insert((at.col, at.row), vec![literal(&change.value)?]);
    }
    // put_back needs a cell to replace.
    for at in added {
        values.insert((at.col, at.row), vec![CellValue::Number { value: 0. }]);
    }
    // The library takes 128 steps at a time, so write neighbouring cells of a column in one.
    let mut runs = Vec::<(CellRange, Vec<_>)>::new();
    for ((col, row), value) in values {
        let at = CellRef::new(row, col);
        match runs.last_mut() {
            Some((range, values)) if range.end.col == col && range.end.row + 1 == row => {
                range.end = at;
                values.push(value);
            }
            _ => runs.push((CellRange::new(at, at), vec![value])),
        }
    }
    let steps: Vec<_> = (runs.into_iter())
        .map(|(range, values)| {
            let target = target(&range.to_a1());
            EditStep::new(EditOperation::SetCellValues { target, values })
        })
        .collect();
    let read = book
        .read_cells(&ReadRequest { ranges })?
        .ok()
        .context("Cannot read targets")?;
    let entry = &read.sheets[id.0 as usize];
    if !entry.editable || entry.visibility != XlsxSheetVisibility::Visible {
        refuse!(
            "The sheet {} is protected or hidden. Unprotect or unhide it in Excel",
            batch.sheet
        );
    }
    for (range, change) in read.ranges.iter().zip(&batch.changes) {
        // The inspection shows an empty text as a blank cell.
        let value = match &range.cells[0][0].value {
            CellValue::Text { value } if value.is_empty() => &CellValue::Empty,
            value => value,
        };
        ensure!(*value == literal(&change.before)?, "Changed target");
    }
    let mut version = read.version;
    for steps in steps.chunks(128) {
        let edits = EditRequest {
            expect_version: version,
            steps: steps.to_vec(),
            source: Default::default(),
            history: Default::default(),
            calculation: Default::default(),
        };
        // apply_edits already validates the entire plan before changing the model.
        version = (book.apply_edits(&edits)?.ok())
            .context("Edit refused")?
            .version;
    }
    ensure!(book.save_warnings().is_empty(), "Unsafe export");
    let staged = if text_only && batch.changes.iter().all(|change| change.before.is_string()) {
        package::replace_text(&bytes, &part(&book, id.0)?, texts)?
    } else {
        package::preserve(&bytes, book.save()?)?
    };
    let staged = package::put_back(&staged, formulas)?;
    verify(original, batch, &staged)?;
    Ok(staged)
}

fn part(book: &Workbook, sheet: u32) -> Result<String> {
    let view = book
        .export_structured(&XlsxExportOptions {
            scope: Some(vec![XlsxExportScope {
                sheet,
                range: Some("A1".into()),
            }]),
            include_hidden_sheets: Some(true),
            include_hidden_rows: Some(true),
            include_hidden_columns: Some(true),
            include_defined_names: Some(false),
            ..Default::default()
        })?
        .ok()
        .context("Missing sheet source")?;
    let source = view
        .content
        .sheets
        .first()
        .and_then(|sheet| sheet.source.as_ref())
        .context("Missing sheet source")?;
    Ok(source.part.trim_start_matches('/').to_owned())
}

// Start with the source, including only the extensions and date formats that package::prepare checked.
// The writer's own model can be internally consistent even after a stray edit.
fn verify(mut expected: WorkbookModel, batch: &Batch, staged: &[u8]) -> Result<()> {
    let reopened = Workbook::open_for_read(staged)?;
    let (id, _) = expected
        .sheet_by_name(&batch.sheet)
        .context("Missing sheet")?;
    let sheet = expected.sheet_mut(id).context("Missing sheet")?;
    for change in &batch.changes {
        if change.value.get("formulaRow").is_some() {
            continue;
        }
        let at = change.at()?;
        let mut cell = sheet.cell(at).cloned().unwrap_or_default();
        cell.style = sheet.effective_style(at);
        cell.value = literal(&change.value)?;
        sheet.set_cell(at, cell);
    }
    if &expected != reopened.model() {
        for (before, after) in expected.sheets.iter().zip(&reopened.model().sheets) {
            if before == after {
                continue;
            }
            for (at, _) in before.iter_cells().chain(after.iter_cells()) {
                if before.cell(at) != after.cell(at) {
                    refuse!("Unexpected change in {}!{}", before.name, at.to_a1());
                }
            }
            refuse!(
                "Unexpected change in the formatting or structure of {}",
                before.name
            );
        }
        refuse!("Unexpected change in the workbook structure");
    }
    Ok(())
}
