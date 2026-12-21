//! A byte-only adapter. Core owns file access, permissions, backup and replacement.
#![forbid(unsafe_code)]

use anyhow::{Context, Result, bail, ensure};
use betteroffice_xlsx::{
    CellRef, CellValue, DateSystem, EditOperation, EditRequest, EditStep, RangeAddress,
    RangeTarget, ReadRequest, Sheet, Workbook, WorkbookModel, XlsxAnchor, XlsxExportOptions,
    XlsxExportScope, XlsxExportValue, XlsxSheetVisibility,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    hash::{BuildHasher, RandomState},
    io::{Read, Write},
};
use xlsx_calc::{graph::DepGraph, recalc_after_with_seed};
mod package;
#[cfg(test)]
mod tests;

#[derive(Deserialize)]
struct Batch {
    sheet: String,
    header: u32,
    append: u32,
    changes: Vec<Change>,
}
#[derive(Deserialize, Default)]
struct Change {
    cell: String,
    before: Value,
    value: Value,
    /// Set by `edit` once a `{"date"}` value has become a serial number.
    #[serde(skip)]
    date: bool,
}

/// A `{"date":"YYYY-MM-DD"}` value, as its serial number in the workbook's date system.
fn date_serial(value: &Value, system: DateSystem) -> Result<Option<f64>> {
    let Some(text) = value.get("date") else {
        return Ok(None);
    };
    let text = text.as_str().context("Expected a YYYY-MM-DD date")?;
    let parts = text
        .split('-')
        .map(|part| part.parse::<i64>().ok())
        .collect::<Option<Vec<_>>>()
        .filter(|p| p.len() == 3 && text.len() == 10);
    let [year, month, day] = parts.context("Expected a YYYY-MM-DD date")?[..] else {
        bail!("Expected a YYYY-MM-DD date")
    };
    // Days since 1970-01-01 in the proleptic Gregorian calendar.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let serial = match system {
        DateSystem::V1900 => match days + 25_568 {
            s if s > 59 => s + 1,
            s => s,
        },
        DateSystem::V1904 => days + 24_107,
    };
    ensure!(
        serial >= 1 && civil_date(days) == (year, month, day),
        "Expected a YYYY-MM-DD date"
    );
    Ok(Some(serial as f64))
}

/// The calendar date for days since 1970-01-01, used to reject dates like 2026-02-31.
fn civil_date(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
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
    ensure!(
        !view.truncated,
        "Incomplete inspection. Narrow the workbook."
    );
    let internal = read
        .sheets
        .iter()
        .any(|s| s.visibility != XlsxSheetVisibility::Visible);
    let mut sheets = Vec::new();
    // Hidden sheets are absent from the export; list them by name only.
    for entry in &read.sheets {
        let shown = view.sheets.iter().find(|sheet| {
            matches!(&sheet.anchor, XlsxAnchor::Sheet { sheet: id } if id.name == entry.name)
        });
        let (Some(sheet), XlsxSheetVisibility::Visible) = (shown, entry.visibility) else {
            sheets.push(json!({
                "name": entry.name,
                "editable": false,
                "internal": internal,
                "hidden": true,
                "locked": [],
                "cells": {},
            }));
            continue;
        };
        let model = book
            .model()
            .sheet_by_name(&entry.name)
            .context("Unknown sheet")?
            .1;
        let mut cells = serde_json::Map::new();
        let mut locked = Vec::<CellRef>::new();
        for cell in &sheet.cells {
            let XlsxAnchor::Cell { a1, .. } = &cell.anchor else {
                bail!("Unknown cell")
            };
            let at = CellRef::parse_a1(a1).ok().context("Unknown cell")?;
            let merged = cell.merge.as_ref();
            if cell.formula.is_some() || merged.is_some() {
                locked.push(at);
            }
            // A merged area reads as its top-left text only.
            let value = match &cell.value {
                _ if merged.is_some_and(|m| !m.origin) => Value::Null,
                XlsxExportValue::Empty if cell.formula.is_some() || merged.is_some() => Value::Null,
                XlsxExportValue::Empty => continue,
                XlsxExportValue::Text { value } => json!(value),
                XlsxExportValue::Number { value } => {
                    let format = cell.number_format.to_ascii_lowercase();
                    if format.contains('y') && format.contains('d') && value.fract() == 0.0 {
                        json!({"days":book.model().date_system.serial_to_unix_days(*value)})
                    } else {
                        json!(value)
                    }
                }
                _ => Value::Null,
            };
            cells.insert(a1.clone(), value);
        }
        // The export omits empty merged cells, but they are still not writable.
        for range in &model.merges {
            for row in range.start.row..=range.end.row {
                for col in range.start.col..=range.end.col {
                    let at = CellRef::new(row, col);
                    cells.entry(at.to_a1()).or_insert(Value::Null);
                    locked.push(at);
                }
            }
        }
        locked.sort_by_key(|at| (at.row, at.col));
        locked.dedup();
        let hidden_inside = !sheet.hidden_columns.is_empty() || !sheet.hidden_rows.is_empty();
        sheets.push(json!({
            "name": entry.name,
            "editable": entry.editable,
            "internal": hidden_inside || internal,
            "hidden": false,
            "locked": locked.iter().map(CellRef::to_a1).collect::<Vec<_>>(),
            "cells": cells,
        }));
    }
    Ok(Value::Array(sheets))
}

fn inspect(book: &Workbook) -> Result<()> {
    serde_json::to_writer(std::io::stdout().lock(), &catalog(book)?)?;
    Ok(())
}

/// The workbook with the `dd mmm yyyy` style set on each date cell that would not already
/// show a date, or `None`. A style the writer derives while editing does not survive a
/// reopen unchanged, so give the cells theirs first; the edit then keeps it.
fn with_date_formats(book: &Workbook, batch: &Batch) -> Result<Option<WorkbookModel>> {
    let mut model = book.model().clone();
    let (id, sheet) = model
        .sheet_by_name(&batch.sheet)
        .context("Confirm the sheet name")?;
    let targets = batch
        .changes
        .iter()
        .filter(|c| c.date)
        .map(|c| CellRef::parse_a1(&c.cell).ok().context("Invalid address"))
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .filter(|&at| !date_format(&model, sheet, at))
        .map(|at| (at, sheet.effective_style(at)))
        .collect::<Vec<_>>();
    for &(at, base) in &targets {
        let mut format = model.styles.cell_format(base);
        format.number_format =
            serde_json::from_value(json!({"kind":"custom","pattern":"dd mmm yyyy"}))?;
        let style = model
            .styles
            .intern_cell_format(&format)
            .ok()
            .context("Too many number formats")?;
        // Keep the value a new cell would hold; a cell that has content is refused later.
        let mut cell = model.sheets[id.0 as usize]
            .cell(at)
            .cloned()
            .unwrap_or_default();
        cell.style = style;
        model.sheets[id.0 as usize].set_cell(at, cell);
    }
    Ok((!targets.is_empty()).then_some(model))
}

/// Whether a cell's own or inherited number format already shows dates.
fn date_format(model: &WorkbookModel, sheet: &Sheet, at: CellRef) -> bool {
    let format = serde_json::to_value(
        model
            .styles
            .cell_format(sheet.effective_style(at))
            .number_format,
    );
    match format {
        Ok(f) => match f["kind"].as_str() {
            Some("builtin") => matches!(f["id"].as_u64(), Some(14..=17 | 22)),
            _ => f["pattern"].as_str().is_some_and(|p| {
                let p = p.to_ascii_lowercase();
                p.contains('y') && p.contains('d')
            }),
        },
        Err(_) => false,
    }
}

fn main() -> Result<()> {
    let mut input = Vec::new();
    std::io::stdin().take(24 << 20).read_to_end(&mut input)?;
    let mut parts = input.splitn(2, |&b| b == b'\n');
    let batch: Option<Batch> = serde_json::from_slice(parts.next().context("Missing batch")?)?;
    let raw = parts.next().context("Missing workbook")?;
    let Some(batch) = batch else {
        return inspect(&Workbook::open(raw)?);
    };
    let empty;
    let bytes = if raw.is_empty() {
        empty = Workbook::from_model(WorkbookModel {
            sheets: vec![Sheet::new(&batch.sheet)],
            ..Default::default()
        })?
        .save()?;
        &empty[..]
    } else {
        raw
    };
    let text_only = !raw.is_empty()
        && batch.append == 0
        && !batch.changes.is_empty()
        && batch.changes.iter().all(|change| {
            change.before.as_str().is_some_and(|s| !s.is_empty())
                && change.value.as_str().is_some_and(|s| !s.is_empty())
        });
    let staged = edit(bytes, &batch, text_only)?;
    std::io::stdout().lock().write_all(&staged)?;
    Ok(())
}

fn edit(bytes: &[u8], batch: &Batch, text_only: bool) -> Result<Vec<u8>> {
    // Keep the untouched model. Recalculating on open can overwrite unrelated saved caches.
    let mut book = Workbook::open(bytes)?;
    let mut original = book.model().clone();
    // Dates become plain serial numbers; the cells are formatted as dates below.
    let dated = batch
        .changes
        .iter()
        .map(|c| date_serial(&c.value, book.model().date_system))
        .collect::<Result<Vec<_>>>()?;
    let resolved = Batch {
        sheet: batch.sheet.clone(),
        header: batch.header,
        append: batch.append,
        changes: batch
            .changes
            .iter()
            .zip(&dated)
            .map(|(c, serial)| Change {
                cell: c.cell.clone(),
                before: c.before.clone(),
                value: serial.map_or_else(|| c.value.clone(), |n| json!(n)),
                date: serial.is_some(),
            })
            .collect(),
    };
    let batch = &resolved;
    let grown;
    let bytes = if batch.append > 0
        && let Some(data) = package::grow(bytes, batch, &book, &mut original)?
    {
        grown = data;
        book = Workbook::open(&grown)?;
        &grown
    } else {
        bytes
    };
    let formatted;
    if let Some(model) = with_date_formats(&book, batch)? {
        formatted = Workbook::from_model(model)?.save()?;
        book = Workbook::open(&formatted)?;
    }
    let (id, sheet) = book
        .model()
        .sheet_by_name(&batch.sheet)
        .context("Confirm the sheet name")?;
    ensure!(sheet.name == batch.sheet, "Confirm the sheet name");
    let mut steps = Vec::new();
    let mut ranges = Vec::new();
    for change in &batch.changes {
        let at = CellRef::parse_a1(&change.cell)
            .ok()
            .context("Invalid address")?;
        ensure!(
            !sheet.row_hidden(at.row)
                && !sheet.col_hidden(at.col)
                && !sheet.merges.iter().any(|r| r.contains(at))
                && !sheet.hyperlinks.iter().any(|l| l.range.contains(at)),
            "Hidden, merged or linked target"
        );
        let target = RangeTarget {
            sheet_id: format!("sheet:{}", id.0),
            range: RangeAddress::A1 {
                a1: change.cell.clone(),
            },
        };
        ranges.push(target.clone());
        steps.push(EditStep::new(EditOperation::SetCellValues {
            target,
            values: vec![vec![literal(&change.value)?]],
        }));
    }
    let read = book
        .read_cells(&ReadRequest { ranges })?
        .ok()
        .context("Cannot read targets")?;
    let entry = &read.sheets[id.0 as usize];
    ensure!(
        entry.editable && entry.visibility == XlsxSheetVisibility::Visible,
        "Protected or hidden sheet"
    );
    ensure!(
        read.calculation.unevaluated_cells.is_empty()
            && read.calculation.cycle_cells.is_empty()
            && read.calculation.limited_cells.is_empty()
            && !read.calculation.truncated,
        "Incomplete calculation"
    );
    for (range, change) in read.ranges.iter().zip(&batch.changes) {
        let cell = &range.cells[0][0];
        ensure!(
            cell.formula.is_none() && cell.value == literal(&change.before)?,
            "Changed or formula target"
        );
    }
    let edits = EditRequest {
        expect_version: read.version,
        steps,
        source: Default::default(),
        history: Default::default(),
        calculation: Default::default(),
    };
    // Use one fresh random stream for this batch and its independent checks.
    let seed = Some(RandomState::new().hash_one(()) as u32);
    book.set_rand_seed(seed);
    // apply_edits already validates the entire plan before changing the model.
    let applied = book.apply_edits(&edits)?.ok().context("Edit refused")?;
    ensure!(book.save_warnings().is_empty(), "Unsafe export");
    let calculation = book.last_calculation();
    ensure!(
        calculation.unevaluated_cells.is_empty()
            && calculation.cycle_cells.is_empty()
            && calculation.limited_cells.is_empty()
            && !calculation.budget_exhausted
            && !applied.calculation.truncated,
        "Incomplete calculation after edit"
    );
    let staged = if text_only
        // Even unchanged cached values can accompany an array resize.
        && original.sheets.iter().zip(&book.model().sheets)
            .all(|(before, after)| before.array_formulas().eq(after.array_formulas()))
        && calculation.changed.iter().all(|a| {
            book.model()
                .sheet(a.sheet)
                .and_then(|s| s.cell(a.cell))
                .is_some_and(|c| c.formula.is_some() && matches!(c.value, CellValue::Text { .. }))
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
            let view = book
                .export_structured(&XlsxExportOptions {
                    scope: Some(vec![XlsxExportScope {
                        sheet,
                        range: Some(changes[0].address.to_a1()),
                    }]),
                    include_hidden_sheets: Some(true),
                    include_hidden_rows: Some(true),
                    include_hidden_columns: Some(true),
                    include_defined_names: Some(false),
                    ..Default::default()
                })?
                .ok()
                .context("Missing sheet source")?;
            let part = view
                .content
                .sheets
                .first()
                .and_then(|sheet| sheet.source.as_ref())
                .context("Missing sheet source")?;
            ensure!(
                patches
                    .insert(part.part.trim_start_matches('/').to_owned(), changes)
                    .is_none(),
                "Duplicate worksheet part"
            );
        }
        package::replace_text(bytes, patches)?
    } else {
        package::preserve(bytes, book.save()?, book.model().styles != original.styles)?
    };
    verify(original, batch, &book, &staged, seed)?;
    Ok(staged)
}

// Start with the source, including only the range extensions checked by grow.
// The writer's own model can be internally consistent even after a stray edit.
fn verify(
    mut expected: WorkbookModel,
    batch: &Batch,
    book: &Workbook,
    staged: &[u8],
    seed: Option<u32>,
) -> Result<()> {
    let reopened = Workbook::open_for_read(staged)?;
    ensure!(
        reopened.model() == book.model(),
        "Edited workbook failed round-trip verification"
    );
    // A static dependency walk misses INDIRECT and OFFSET. Establish which
    // volatile caches would refresh even without the proposed inputs.
    let mut graph = DepGraph::build(&expected);
    if graph.volatile_cells().next().is_some() {
        let mut control = expected.clone();
        let mut baseline = DepGraph::build(&control);
        let refresh = recalc_after_with_seed(&mut control, &mut baseline, &[], None, seed);
        for (id, at) in refresh.changed {
            let sheet = control.sheet(id).context("Missing sheet")?;
            ensure!(
                sheet.cell(at) != reopened.sheet(id)?.cell(at),
                "Unexpected change in {}!{}",
                sheet.name,
                at.to_a1()
            );
        }
        for ((sheet, idle), saved) in expected
            .sheets
            .iter()
            .zip(&control.sheets)
            .zip(&reopened.model().sheets)
        {
            for (at, range) in sheet.array_formulas() {
                let refreshed = idle.array_formula(at);
                ensure!(
                    refreshed == Some(range) || saved.array_formula(at) != refreshed,
                    "Unexpected change in {}!{}",
                    sheet.name,
                    at.to_a1()
                );
            }
        }
    }
    // Formatting a date cell may append styles. Existing ones must stay as they were.
    if batch.changes.iter().any(|c| c.date) {
        let styles = &reopened.model().styles;
        let old = &expected.styles;
        ensure!(
            styles.fonts.starts_with(&old.fonts)
                && styles.fills.starts_with(&old.fills)
                && styles.borders.starts_with(&old.borders)
                && styles.cell_xfs.starts_with(&old.cell_xfs)
                && styles.num_fmts.starts_with(&old.num_fmts)
                && styles.theme == old.theme
                && styles.indexed_colors == old.indexed_colors
                && styles.dxfs == old.dxfs,
            "Unexpected change in the cell styles"
        );
        expected.styles = styles.clone();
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
        if change.date {
            // The cell took a date format; the check below rejects anything else.
            let saved = reopened.sheet(id)?;
            ensure!(
                date_format(reopened.model(), saved, at),
                "Date cell lost its format"
            );
            cell.style = saved.cell(at).and_then(|c| c.style);
        }
        cell.value = literal(&change.value)?;
        sheet.set_cell(at, cell);
        seeds.push((id, at));
    }
    // Check affected formulas even if the writer reported no cache changes.
    recalc_after_with_seed(&mut expected, &mut graph, &seeds, None, seed);
    if &expected != reopened.model() {
        for (before, after) in expected.sheets.iter().zip(&reopened.model().sheets) {
            if before == after {
                continue;
            }
            for (at, _) in before.iter_cells().chain(after.iter_cells()) {
                if before.cell(at) != after.cell(at) {
                    bail!("Unexpected change in {}!{}", before.name, at.to_a1());
                }
            }
            bail!(
                "Unexpected change in the formatting or structure of {}",
                before.name
            );
        }
        bail!("Unexpected change in the workbook structure");
    }
    Ok(())
}
