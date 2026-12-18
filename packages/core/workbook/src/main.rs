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
    io::{Read, Write},
};
mod package;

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
    let expanded;
    let bytes = if batch.append > 0 && !raw.is_empty() {
        expanded = package::grow(bytes, &batch)?;
        expanded.as_slice()
    } else {
        bytes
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
    let mut book = if text_only {
        // Recalculating on open rewrites saved caches even if the edit never reads them.
        Workbook::open(bytes)?
    } else {
        Workbook::open_recalculated(bytes, Default::default())?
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
    book.validate_edits(&edits)?
        .ok()
        .context("Unsupported edits")?;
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
    let staged = if text_only {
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
                // Keep the fully calculated save path for other cache types.
                return edit(bytes, batch, false);
            };
            if cell.formula.is_none() {
                return edit(bytes, batch, false);
            }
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
    let reopened = Workbook::open(&staged)?;
    ensure!(
        reopened.model() == book.model(),
        "Edited workbook failed round-trip verification"
    );
    for change in &batch.changes {
        let at = CellRef::parse_a1(&change.cell)
            .ok()
            .context("Invalid address")?;
        let cell = reopened.sheet(id)?.cell(at).context("Lost edit")?;
        ensure!(
            cell.formula.is_none() && cell.value == literal(&change.value)?,
            "Failed edit verification"
        );
    }
    Ok(staged)
}
