//! A byte-only adapter. Core owns file access, permissions, backup and replacement.
#![forbid(unsafe_code)]

use anyhow::{Context, Error, Result, anyhow, bail, ensure};
use betteroffice_xlsx::{
    CellRange, CellRef, CellValue, DateSystem, EditOperation, EditRequest, EditStep, ErrorValue,
    RangeAddress, RangeTarget, ReadRequest, SheetId, Workbook, WorkbookModel, XlsxAnchor,
    XlsxExportOptions, XlsxExportScope, XlsxExportValue, XlsxSheetVisibility,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashSet},
    io::{Read, Write},
};
use xlsx_calc::{
    TokKind, functions::datetime::parse_entry_date, graph::DepGraph, lex, recalc_after,
    recalc_after_with_recomputed,
};
use xlsx_model::{
    CellProvider, FormatCode,
    numfmt::{builtin_format_code, format_value},
};

// A refusal meant for the banker, which the app passes on.
macro_rules! refuse {
    ($($text:tt)*) => { anyhow::bail!("Refused: {}", format!($($text)*)) };
}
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
    changes: Vec<Change>,
}
#[derive(Deserialize)]
struct Change {
    cell: String,
    before: Value,
    value: Value,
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

// Only a cell that already shows dates gets a real one. Others get the text.
fn resolve_dates(book: &WorkbookModel, batch: &mut Batch) -> Result<()> {
    let (_, sheet) = book
        .sheet_by_name(&batch.sheet)
        .context("Confirm the sheet name")?;
    for change in &mut batch.changes {
        let Some(days) = change.value.get("days").and_then(Value::as_i64) else {
            continue;
        };
        let offset = match book.date_system {
            DateSystem::V1900 => 25_569,
            DateSystem::V1904 => 24_107,
        };
        let value = (days + offset) as f64;
        ensure!(
            unix_days(book.date_system, value) == Some(days),
            "Invalid date"
        );
        let at = CellRef::parse_a1(&change.cell)
            .ok()
            .context("Invalid address")?;
        let style = sheet.effective_style(at).unwrap_or(0);
        let format = match book.styles.format_code_for(style) {
            FormatCode::Custom(code) => code,
            FormatCode::Builtin(id) => builtin_format_code(id).unwrap_or("General"),
        };
        change.value = if is_date(format) {
            json!(value)
        } else {
            json!(format_value(&CellValue::Number { value }, "yyyy-mm-dd", book.date_system).text)
        };
    }
    Ok(())
}

fn inspect(book: &Workbook) -> Result<()> {
    serde_json::to_writer(std::io::stdout().lock(), &catalog(book)?)?;
    Ok(())
}

fn catalog(book: &Workbook) -> Result<Value> {
    let read = book
        .read_cells(&ReadRequest::default())?
        .ok()
        .context("Cannot read catalog")?;
    let view = book
        .export_structured(&Default::default())?
        .ok()
        .context("Cannot read workbook")?
        .content;
    if view.truncated {
        refuse!(
            "This workbook has too many cells to read. Move the log to a separate workbook in Excel"
        );
    }
    let mut sheets = Vec::new();
    for sheet in view.sheets {
        let XlsxAnchor::Sheet { sheet: id } = sheet.anchor else {
            bail!("Unknown sheet")
        };
        let mut cells = serde_json::Map::new();
        let (mut merged, mut formulas) = (Vec::new(), Vec::new());
        for cell in sheet.cells {
            let XlsxAnchor::Cell { a1, .. } = cell.anchor else {
                bail!("Unknown cell")
            };
            let value = match cell.value {
                _ if cell.merge.as_ref().is_some_and(|merge| !merge.origin) => Value::Null,
                XlsxExportValue::Empty if cell.formula.is_none() && cell.merge.is_none() => {
                    continue;
                }
                XlsxExportValue::Text { value } => json!(value),
                XlsxExportValue::Number { value } => {
                    if is_date(&cell.number_format)
                        && value.fract() == 0.0
                        && let Some(days) = unix_days(book.model().date_system, value)
                    {
                        json!({"days":days})
                    } else {
                        json!(value)
                    }
                }
                _ => Value::Null,
            };
            if !value.is_null() && cell.merge.is_some() {
                merged.push(a1.clone());
            }
            if !value.is_null() && cell.formula.is_some() {
                formulas.push(a1.clone());
            }
            cells.insert(a1, value);
        }
        let internal = !sheet.hidden_columns.is_empty()
            || !sheet.hidden_rows.is_empty()
            || read
                .sheets
                .iter()
                .any(|s| s.visibility != XlsxSheetVisibility::Visible);
        let entry = &read.sheets[id.index as usize];
        let editable = entry.editable && entry.visibility == XlsxSheetVisibility::Visible;
        // The app can't see hidden cells, so it needs to know how far down they have content.
        let model = &book.model().sheets[id.index as usize];
        let last_hidden = model
            .iter_cells()
            .filter(|(at, _)| model.row_hidden(at.row) || model.col_hidden(at.col))
            .filter(|(_, cell)| cell.formula.is_some() || cell.value != CellValue::Empty)
            .map(|(at, _)| at.row + 1)
            .max()
            .unwrap_or(0);
        sheets.push(json!({"name":id.name,"visibility":entry.visibility,"editable":editable,"internal":internal,"lastHidden":last_hidden,"merged":merged,"formulas":formulas,"cells":cells}));
    }
    // The export leaves out hidden sheets. Put them back in workbook order.
    for (i, sheet) in read.sheets.iter().enumerate() {
        if sheet.visibility != XlsxSheetVisibility::Visible {
            sheets.insert(i, json!({"name":sheet.name,"visibility":sheet.visibility,"editable":false,"internal":true,"lastHidden":0,"merged":[],"formulas":[],"cells":{}}));
        }
    }
    Ok(sheets.into())
}

fn main() -> Result<()> {
    let mut input = Vec::new();
    std::io::stdin().take(24 << 20).read_to_end(&mut input)?;
    let mut parts = input.splitn(2, |&b| b == b'\n');
    let batch: Option<Batch> = serde_json::from_slice(parts.next().context("Missing batch")?)?;
    let raw = parts.next().context("Missing workbook")?;
    let Some(mut batch) = batch else {
        return inspect(&Workbook::open(raw)?);
    };
    let text_only = batch.append == 0
        && !batch.changes.is_empty()
        && batch.changes.iter().all(|change| {
            change.before.as_str().is_some_and(|s| !s.is_empty())
                && change.value.as_str().is_some_and(|s| !s.is_empty())
        });
    let staged = edit(raw, &mut batch, text_only)?;
    std::io::stdout().lock().write_all(&staged)?;
    Ok(())
}

fn edit(bytes: &[u8], batch: &mut Batch, text_only: bool) -> Result<Vec<u8>> {
    // Keep the untouched model. Recalculating on open can overwrite unrelated saved caches.
    let book = Workbook::open(bytes)?;
    resolve_dates(book.model(), batch)?;
    let mut original = book.model().clone();
    let grown;
    let bytes = if batch.append > 0
        && let Some(data) = package::grow(bytes, batch, &book, &mut original)?
    {
        grown = data;
        &grown
    } else {
        bytes
    };
    // Excel calculates formulas with TODAY() and the like again when it opens the file. Until then they keep the result it
    // saved, so take them out of the file, and put them back at the end.
    let mut volatile = BTreeMap::<_, HashSet<_>>::new();
    for (sheet, at) in DepGraph::build(&original).volatile_cells() {
        volatile.entry(sheet.0).or_default().insert(at.to_a1());
    }
    let volatile = (volatile.into_iter())
        .map(|(sheet, cells)| Ok((part(&book, sheet)?, cells)))
        .collect::<Result<_>>()?;
    let (bytes, formulas) = package::take_out(bytes, &volatile)?;
    let mut book = Workbook::open(&bytes)?;
    let before = book.model().clone();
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
    let mut ranges = Vec::new();
    let mut seeds = Vec::new();
    for change in &batch.changes {
        let at = CellRef::parse_a1(&change.cell)
            .ok()
            .context("Invalid address")?;
        if sheet.row_hidden(at.row)
            || sheet.col_hidden(at.col)
            || sheet.merges.iter().any(|r| r.contains(at))
            || sheet.hyperlinks.iter().any(|l| l.range.contains(at))
        {
            refuse!(
                "{}!{} is hidden, merged or linked",
                batch.sheet,
                change.cell
            );
        }
        if source.cell(at).is_some_and(|cell| cell.formula.is_some())
            || source.array_formulas().any(|(_, range)| range.contains(at))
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
                refuse!(
                    "{}!{} is hidden, merged or linked",
                    batch.sheet,
                    merge.to_a1()
                );
            }
            // Excel sorts only the columns in the table or filter, so a new one beside it would no longer match its rows.
            let mut tables = (book.model().tables.iter())
                .filter(|t| t.sheet == id)
                .map(|t| t.range)
                .chain(sheet.auto_filter.iter().map(|f| f.range));
            if tables.any(|r| own.iter().any(|&cell| r.contains(cell)) && !r.contains(at)) {
                return Err(package::outside(batch, at));
            }
        }
        seeds.push((id, at));
        ranges.push(target(&change.cell));
        values.insert((at.col, at.row), vec![literal(&change.value)?]);
    }
    // The library takes a limited number of steps, so write neighbouring cells of a column in one.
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
    if runs.len() > 128 {
        refuse!(
            "This save changes too many separate cells. Save fewer questions or answers at a time, \
             or number the questions in Excel first"
        );
    }
    let steps = (runs.into_iter())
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
    check_calculated(&book)?;
    for (range, change) in read.ranges.iter().zip(&batch.changes) {
        ensure!(
            range.cells[0][0].value == literal(&change.before)?,
            "Changed target"
        );
    }
    let edits = EditRequest {
        expect_version: read.version,
        steps,
        source: Default::default(),
        history: Default::default(),
        calculation: Default::default(),
    };
    // apply_edits already validates the entire plan before changing the model.
    book.apply_edits(&edits)?.ok().context("Edit refused")?;
    ensure!(book.save_warnings().is_empty(), "Unsafe export");
    check_calculated(&book)?;
    check_text_dates(&before, book.model(), &seeds)?;
    let calculation = book.last_calculation();
    // The library can't follow every range or keep every array formula in one cell, and Excel may not correct that.
    for changed in &calculation.changed {
        let sheet = book.sheet(changed.sheet)?;
        if let Some(CellValue::Error {
            value: value @ (ErrorValue::Ref | ErrorValue::Spill),
        }) = sheet.cell(changed.cell).map(|c| &c.value)
        {
            let at = changed.cell.to_a1();
            refuse!("{}!{at} would become {}", sheet.name, value.as_str());
        }
    }
    let staged = if text_only
        // Even unchanged cached values can accompany an array resize.
        && before.sheets.iter().zip(&book.model().sheets)
            .all(|(before, after)| before.array_formulas().eq(after.array_formulas()))
        && calculation.changed.iter().all(|a| {
            [&before, book.model()].iter().all(|model| {
                model
                    .sheet(a.sheet)
                    .and_then(|s| s.cell(a.cell))
                    .is_some_and(|c| c.formula.is_some() && matches!(c.value, CellValue::Text { .. }))
            })
        }) {
        let mut sheets = BTreeMap::<u32, Vec<package::TextPatch>>::new();
        for change in &batch.changes {
            let address = CellRef::parse_a1(&change.cell)
                .ok()
                .context("Invalid address")?;
            sheets.entry(id.0).or_default().push(package::TextPatch {
                address,
                text: change.value.as_str().context("Expected text")?.to_owned(),
                formula_cache: false,
            });
        }
        for changed in &calculation.changed {
            let cell = book
                .sheet(changed.sheet)?
                .cell(changed.cell)
                .context("Missing dependent")?;
            let CellValue::Text { value } = &cell.value else {
                bail!("Expected a text formula result");
            };
            sheets
                .entry(changed.sheet.0)
                .or_default()
                .push(package::TextPatch {
                    address: changed.cell,
                    text: value.clone(),
                    formula_cache: true,
                });
        }
        let mut patches = BTreeMap::new();
        for (sheet, changes) in sheets {
            ensure!(
                patches.insert(part(&book, sheet)?, changes).is_none(),
                "Duplicate worksheet part"
            );
        }
        package::replace_text(&bytes, patches)?
    } else {
        package::preserve(&bytes, book.save()?)?
    };
    // The library rewrites an array formula that gets a new result, and can change its range or drop its mark.
    for (sheet, id) in before.sheets.iter().zip(0..) {
        if sheet.array_formulas().next().is_none() {
            continue;
        }
        let part = part(&book, id)?;
        let after = package::array_formulas(&staged, &part)?;
        for formula in package::array_formulas(&bytes, &part)? {
            if !after.contains(&formula) {
                refuse!(
                    "{}!{} holds an array formula that this save would change",
                    sheet.name,
                    formula[0]
                );
            }
        }
    }
    let staged = package::put_back(&staged, &formulas)?;
    verify(original, batch, &staged)?;
    Ok(staged)
}

// Names a formula that the library can't calculate.
fn check_calculated(book: &Workbook) -> Result<()> {
    let calculation = book.last_calculation();
    if let Some(at) = (calculation.unevaluated_cells.iter().map(|c| &c.address))
        .chain(&calculation.cycle_cells)
        .chain(&calculation.limited_cells)
        .next()
    {
        return Err(uncertain(&book.sheet(at.sheet)?.name, at.cell));
    }
    ensure!(!calculation.budget_exhausted, "Incomplete calculation");
    Ok(())
}

// The library reads 04/12/2026 as 12 April, and some other dates typed as text not at all. Excel wouldn't correct a result
// that hangs on one by itself, so a new result must stay the same when these dates are written year first.
fn check_text_dates(
    before: &WorkbookModel,
    after: &WorkbookModel,
    seeds: &[(SheetId, CellRef)],
) -> Result<()> {
    let mut other = after.clone();
    let mut dates = Vec::new();
    for ((id, sheet), source) in (0..).map(SheetId).zip(&mut other.sheets).zip(&after.sheets) {
        for (at, cell) in source.iter_cells() {
            if let CellValue::Text { value } = &cell.value
                && let Some(date) = year_first(value)
                && !seeds.contains(&(id, at))
            {
                dates.push((value, date.clone()));
                sheet.set_calculated_value(at, CellValue::Text { value: date });
            }
        }
    }
    let mut graph = DepGraph::build(&other);
    let (_, mut failed) = recalc_after_with_recomputed(&mut other, &mut graph, seeds, None, None);
    // A result may also show the text itself. Start with the longest, as 14/12/2026 holds 4/12/2026.
    dates.sort_by_key(|(text, _)| Reverse(text.len()));
    let shown = |value: &CellValue| match value {
        CellValue::Text { value } => CellValue::Text {
            value: (dates.iter()).fold(value.clone(), |all, (text, date)| all.replace(*text, date)),
        },
        value => value.clone(),
    };
    let unread = CellValue::Error {
        value: ErrorValue::Value,
    };
    failed.retain(|&(id, at)| {
        let (result, value) = (after.value(id, at), other.value(id, at));
        let formula = (after.sheet(id)).and_then(|sheet| sheet.cell(at)?.formula.as_deref());
        value != result && value != shown(&result)
            || result == unread && !matches!(before.value(id, at), CellValue::Error { .. })
            || formula.is_some_and(|formula| quotes_date(after, formula))
    });
    // Name the formula that reads the date, not one that depends on it.
    let dependents: HashSet<_> = (failed.iter())
        .flat_map(|&(id, at)| graph.dependents_of(id, at))
        .collect();
    let first = failed.iter().find(|cell| !dependents.contains(cell));
    match first.or(failed.first()) {
        Some(&(id, at)) => Err(uncertain(&after.sheets[id.0 as usize].name, at)),
        None => Ok(()),
    }
}

// Whether the formula, or a name it uses, holds a date in quotes. In a condition such as ">=04/12/2026" the library reads
// no date at all, even written year first, so comparing results wouldn't show it.
fn quotes_date(book: &WorkbookModel, formula: &str) -> bool {
    let mut names = Vec::from_iter(&book.defined_names);
    let mut formulas = vec![formula];
    while let Some(formula) = formulas.pop() {
        for token in lex(formula).unwrap_or_default() {
            match token.kind {
                TokKind::Str(text)
                    if year_first(text.trim_start_matches(['<', '>', '='])).is_some() =>
                {
                    return true;
                }
                TokKind::Ident(used) | TokKind::Name { name: used, .. } => formulas.extend(
                    (names.extract_if(.., |name| name.name.eq_ignore_ascii_case(&used)))
                        .map(|name| name.formula.as_str()),
                ),
                _ => {}
            }
        }
    }
    false
}

// The text with its date, such as 04/12/2026, written as 2026-12-04.
fn year_first(text: &str) -> Option<String> {
    let date = |text: &str| {
        let read = |day_first| parse_entry_date(text, day_first, DateSystem::V1900, None);
        // A folder such as 3.1.10 isn't a date in 2010.
        let value = (read(true).or_else(|| read(false)))
            .filter(|&value| value >= 43_831.0 || !text.contains('.'))?;
        let value = CellValue::Number { value };
        Some(format_value(&value, "yyyy-mm-dd", DateSystem::V1900).text)
    };
    date(text).or_else(|| {
        let word = text.split(' ').find(|word| date(word).is_some())?;
        Some(text.replacen(word, &date(word)?, 1))
    })
}

fn uncertain(sheet: &str, at: CellRef) -> Error {
    anyhow!(
        "Refused: {sheet}!{} has a formula the app can't calculate. If it reads text where it needs a date, such as \
         \"04/12/2026\" or \"tbc\", enter a real date in Excel or clear the text, and format the column as dates. In a \
         formula, write DATE(2026,12,4) instead. Otherwise move the log to a separate workbook in Excel",
        at.to_a1()
    )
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

// Start with the source, including only the range extensions checked by grow.
// The writer's own model can be internally consistent even after a stray edit.
fn verify(mut expected: WorkbookModel, batch: &Batch, staged: &[u8]) -> Result<()> {
    let reopened = Workbook::open_for_read(staged)?;
    let mut graph = DepGraph::build(&expected);
    // These keep their saved results.
    for (sheet, at) in Vec::from_iter(graph.volatile_cells()) {
        graph.set_formula(sheet, at, None);
    }
    let (id, _) = expected
        .sheet_by_name(&batch.sheet)
        .context("Missing sheet")?;
    let sheet = expected.sheet_mut(id).context("Missing sheet")?;
    let mut seeds = Vec::new();
    for change in &batch.changes {
        let at = CellRef::parse_a1(&change.cell)
            .ok()
            .context("Invalid address")?;
        let mut cell = sheet.cell(at).cloned().unwrap_or_default();
        ensure!(
            cell.formula.is_none() && cell.value == literal(&change.before)?,
            "Changed or formula target"
        );
        cell.style = sheet.effective_style(at);
        cell.value = literal(&change.value)?;
        sheet.set_cell(at, cell);
        seeds.push((id, at));
    }
    // Check affected formulas even if the writer reported no cache changes.
    recalc_after(&mut expected, &mut graph, &seeds, None);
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
