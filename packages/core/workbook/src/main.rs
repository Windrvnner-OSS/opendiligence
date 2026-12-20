//! A byte-only adapter. Core owns file access, permissions, backup and replacement.
#![forbid(unsafe_code)]

use anyhow::{Context, Result, bail, ensure};
use betteroffice_xlsx::{
    CellRef, CellValue, EditOperation, EditRequest, EditStep, RangeAddress, RangeTarget,
    ReadRequest, Sheet, Workbook, WorkbookModel, XlsxAnchor, XlsxExportOptions, XlsxExportScope,
    XlsxExportValue, XlsxSheetVisibility,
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

fn inspect(book: &Workbook) -> Result<()> {
    let catalog = book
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
    let mut sheets = Vec::new();
    for sheet in view.sheets {
        let XlsxAnchor::Sheet { sheet: id } = sheet.anchor else {
            bail!("Unknown sheet")
        };
        let mut cells = serde_json::Map::new();
        for cell in sheet.cells {
            let XlsxAnchor::Cell { a1, .. } = cell.anchor else {
                bail!("Unknown cell")
            };
            let value = match cell.value {
                _ if cell.formula.is_some() || cell.merge.is_some() => Value::Null,
                XlsxExportValue::Empty => continue,
                XlsxExportValue::Text { value } => json!(value),
                XlsxExportValue::Number { value } => {
                    let format = cell.number_format.to_ascii_lowercase();
                    if format.contains('y') && format.contains('d') && value.fract() == 0.0 {
                        json!({"days":book.model().date_system.serial_to_unix_days(value)})
                    } else {
                        json!(value)
                    }
                }
                _ => Value::Null,
            };
            cells.insert(a1, value);
        }
        let internal = !sheet.hidden_columns.is_empty()
            || !sheet.hidden_rows.is_empty()
            || catalog
                .sheets
                .iter()
                .any(|s| s.visibility != XlsxSheetVisibility::Visible);
        let entry = &catalog.sheets[id.index as usize];
        let editable = entry.editable && entry.visibility == XlsxSheetVisibility::Visible;
        sheets.push(json!({"name":id.name,"editable":editable,"internal":internal,"cells":cells}));
    }
    serde_json::to_writer(std::io::stdout().lock(), &sheets)?;
    Ok(())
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
        package::preserve(bytes, book.save()?)?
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
