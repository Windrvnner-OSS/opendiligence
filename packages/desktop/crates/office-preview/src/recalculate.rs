//! Changes inputs of a workbook in memory and calculates what follows, for Core. The unchanged workbook is calculated first
//! and checked against the results Excel saved in it. Nothing is written back.
use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result, anyhow, bail, ensure};
use betteroffice_xlsx::{CellRange, CellRef, CellValue, Sheet, SheetId, WorkbookModel};
use ooxml_opc::unzip_parts;
use quick_xml::{Reader, events::Event};
use serde_json::{Value, json};
use xlsx_calc::graph::{DepGraph, UnevaluatedCell};
use xlsx_calc::{EvalContext, Expr, RecalcResult, evaluate, parse_formula, rebuild_and_recalc_all_with_seed, recalc_after_with_recomputed};
use xlsx_parse::{PreservedPackage, parse_workbook_with_owned_package};

use crate::rewrite::{TOO_LONG, bare, rewritten, visit};

pub(crate) type At = (SheetId, CellRef);
/// A cell of a circular reference that holds a value while the rest is calculated, and the formula it holds it for.
type Held = (At, Expr);

const MAX_OUTPUTS: usize = 200;
/// Cells named in a list. The count covers the rest.
const MAX_LISTED: usize = 20;
/// Excel stops after 100 rounds unless the workbook says otherwise.
const MAX_ROUNDS: usize = 200;
/// Keeps `RAND` at one number, so that it doesn't move from round to round.
pub(crate) const RANDOM: Option<u32> = Some(1);

const DIFFERENT: &str = "The recalculated result does not match the saved one, so no scenario results are given.";
const NOT_SAVED: &str = "The file holds no saved result to check against. Open and save it in Excel first.";
const DOUBTFUL: &str = "Matches its saved result, but may depend on cells that do not.";
const LEADS_BACK: &str = "INDIRECT or OFFSET leads back to this cell or to one it reads, and the result does not settle.";
const READS: &str = "Depends on a cell that the app cannot calculate.";
const TYPED: &str = "A typed value with no formula, so no other input changes it.";

/// Why a formula of the unchanged workbook can't be relied on.
enum Gap {
    Different,
    NotCalculated(String),
}

/// `request` is `[scenarios, outputs]`: the `[cell, value]` pairs each scenario changes, and the cells or ranges to report.
/// Writes one JSON object, `{"refused": reason}` if this workbook or request can't be calculated.
pub fn write(bytes: &[u8], request: &[u8], now: Option<f64>, out: impl std::io::Write) -> Result<()> {
    let answer = answer(bytes, request, now).unwrap_or_else(|error| json!({ "refused": error.to_string() }));
    Ok(serde_json::to_writer(out, &answer)?)
}

fn answer(bytes: &[u8], request: &[u8], now: Option<f64>) -> Result<Value> {
    let (scenarios, outputs): (Vec<Vec<(String, Value)>>, Vec<String>) = serde_json::from_slice(request)?;
    let parts = unzip_parts(&crate::xlsx::addressed(bytes)).map_err(|_| anyhow!("Locked or unreadable workbook."))?;
    let filtered = crate::xlsx::filtered_tables(&parts)?;
    let parsed = parse_workbook_with_owned_package(parts).map_err(|_| anyhow!("Locked or unreadable workbook."))?;
    let saved = parsed.workbook;
    let outputs = outputs.iter().map(|range| cells(&saved, range)).collect::<Result<Vec<_>>>()?.concat();
    ensure!(outputs.len() <= MAX_OUTPUTS, "Ask for at most {MAX_OUTPUTS} output cells.");
    let change = |(cell, value): &(String, Value)| change(&saved, cell, value);
    let scenarios = scenarios.iter().map(|changes| changes.iter().map(change).collect::<Result<Vec<_>>>()).collect::<Result<Vec<_>>>()?;

    let (book, mut graph, held) = calculate(&saved, &filtered, now)?;
    let unevaluated = graph.unevaluated_cells();
    let unsettled = unsettled(&book, &mut graph, now)?;
    let mut gaps = gaps(&saved, &book, &graph, unevaluated, &held, &unsettled, &data_tables(&parsed.package, &saved)?);
    let (different, unknown): (Vec<_>, Vec<_>) = gaps.iter().partition(|(_, gap)| matches!(gap, Gap::Different));
    let [different, unknown] = [different, unknown].map(|gaps| gaps.into_iter().map(|(at, _)| *at).collect::<HashSet<At>>());
    let reading = readers(&book, &graph, &held, unknown.clone(), now)?;
    gaps.retain(|(at, _)| unknown.contains(at) || !reading.contains(at));
    let mut reading: Vec<_> = reading.into_iter().filter(|at| !unknown.contains(at) && formula(&saved, *at).is_some()).collect();
    reading.sort_by_key(|(sheet, at)| (sheet.0, at.row, at.col));
    gaps.extend(reading.into_iter().map(|at| (at, Gap::NotCalculated(READS.into()))));
    let doubtful = readers(&book, &graph, &held, different, now)?;

    let gap = |at: &At| gaps.iter().find(|(cell, _)| cell == at).map(|(_, gap)| gap);
    let reported: Vec<At> = outputs.iter().filter(|at| gap(at).is_none()).copied().collect();
    let compared = |at: &At| json!({ "cell": name(&saved, *at), "saved": plain(&saved, *at), "calculated": plain(&book, *at) });
    let output = |at: &At| {
        let (cell, value) = (name(&saved, *at), plain(&saved, *at));
        match gap(at) {
            Some(Gap::NotCalculated(reason)) => json!({ "cell": cell, "saved": value, "problem": reason }),
            Some(Gap::Different) => {
                let mut output = compared(at);
                output["problem"] = json!(if value.is_null() { NOT_SAVED } else { DIFFERENT });
                output
            }
            None if formula(&saved, *at).is_none() => json!({ "cell": cell, "saved": value, "note": TYPED }),
            None if doubtful.contains(at) => json!({ "cell": cell, "saved": value, "note": DOUBTFUL }),
            None => json!({ "cell": cell, "saved": value }),
        }
    };
    let scenario = |changes: &Vec<(At, CellValue)>| {
        let result = apply(&book, &graph, &held, &unknown, changes, now);
        let changes = changes.iter().map(|(at, to)| {
            let mut change = json!({ "cell": name(&saved, *at), "from": plain(&saved, *at), "to": to_json(to) });
            if formula(&saved, *at).is_some() {
                change["replacedFormula"] = json!(true);
            }
            change
        });
        let changes: Vec<_> = changes.collect();
        let (book, missing) = match result {
            Ok(result) => result,
            Err(error) => return json!({ "changes": changes, "problem": error.to_string() }),
        };
        let value = |at: &At| if missing.contains(at) { Value::Null } else { plain(&book, *at) };
        let results: serde_json::Map<_, _> = reported.iter().map(|at| (name(&saved, *at), value(at))).collect();
        json!({ "changes": changes, "results": results })
    };
    let formulas = sheets(&saved).flat_map(|(_, sheet)| sheet.iter_cells()).filter(|(_, cell)| cell.formula.is_some()).count();
    let (different, missing): (Vec<_>, Vec<_>) = gaps.iter().partition(|(_, gap)| matches!(gap, Gap::Different));
    Ok(json!({
        "formulas": formulas,
        "matching": formulas - gaps.iter().filter(|(at, _)| formula(&saved, *at).is_some()).count(),
        "different": { "count": different.len(), "cells": different.iter().take(MAX_LISTED).map(|(at, _)| compared(at)).collect::<Vec<_>>() },
        "notCalculated": { "count": missing.len(), "cells": missing.iter().take(MAX_LISTED).map(|(at, _)| name(&saved, *at)).collect::<Vec<_>>() },
        "circular": held.iter().map(|(at, _)| name(&saved, *at)).collect::<Vec<_>>(),
        "outputs": outputs.iter().map(output).collect::<Vec<_>>(),
        "scenarios": scenarios.iter().map(scenario).collect::<Vec<_>>(),
    }))
}

/// Calculates every formula. Each circular reference is opened at one cell, which holds its saved value until the rest gives
/// that value back.
fn calculate(saved: &WorkbookModel, filtered: &[String], now: Option<f64>) -> Result<(WorkbookModel, DepGraph, Vec<Held>)> {
    let mut book = saved.clone();
    for (sheet, at, formula) in rewritten(saved, filtered) {
        book.sheets[sheet.0 as usize].cell_mut(at).context("Missing cell.")?.formula = Some(formula);
    }
    let (mut graph, result) = rebuild_and_recalc_all_with_seed(&mut book, now, RANDOM);
    fits(&result)?;
    let (mut held, mut circular) = (Vec::new(), result.cycle_cells);
    circular.extend(recalculate(&mut book, &mut graph, &[], now)?.0.cycle_cells);
    let single = |at: &At| saved.sheets[at.0.0 as usize].array_formula(at.1).is_none();
    let can_hold = |at: &&At| matches!(value(saved, **at), CellValue::Number { .. }) && single(at);
    while let Some(first) = circular.first() {
        let no_start = || format!("The circular reference through {} has no number to start from.", name(saved, *first));
        let at = *circular.iter().find(can_hold).with_context(no_start)?;
        let expr = parse_formula(formula(&book, at).unwrap_or_default()).map_err(|_| anyhow!("Unreadable formula in {}.", name(saved, at)))?;
        held.push((at, expr));
        set(&mut book, at, value(saved, at).clone());
        graph.set_formula(at.0, at.1, None);
        let (result, again) = recalculate(&mut book, &mut graph, &[at], now)?;
        circular.retain(|cell| *cell != at && !again.contains(cell));
        circular.extend(result.cycle_cells);
    }
    settle(&mut book, &mut graph, &held, now)?;
    Ok((book, graph, held))
}

/// One scenario, from the unchanged workbook, and the cells without a result in it. The app can never calculate `unknown`.
fn apply(base: &WorkbookModel, before: &DepGraph, held: &[Held], unknown: &HashSet<At>, changes: &[(At, CellValue)], now: Option<f64>) -> Result<(WorkbookModel, HashSet<At>)> {
    let mut book = base.clone();
    changes.iter().for_each(|(at, value)| set(&mut book, *at, value.clone()));
    let seeds: Vec<At> = changes.iter().map(|(at, _)| *at).collect();
    let held: Vec<Held> = held.iter().filter(|(at, _)| !seeds.contains(at)).cloned().collect();
    let mut graph = DepGraph::build(&book);
    graph.adopt_unevaluated(before);
    let (result, _) = recalculate(&mut book, &mut graph, &seeds, now)?;
    ensure!(result.cycle_cells.is_empty(), "This change makes a new circular reference.");
    settle(&mut book, &mut graph, &held, now)?;
    let mut missing: HashSet<At> = graph.unevaluated_cells().into_iter().map(|cell| (cell.sheet, cell.cell)).collect();
    missing.extend(unsettled(&book, &mut graph, now)?);
    missing.extend(unknown.iter().filter(|at| !seeds.contains(at)));
    let missing = readers(&book, &graph, &held, missing, now)?;
    Ok((book, missing))
}

/// Puts what each held formula gives back into its cell until nothing moves.
fn settle(book: &mut WorkbookModel, graph: &mut DepGraph, held: &[Held], now: Option<f64>) -> Result<()> {
    for _ in 0..MAX_ROUNDS {
        let mut moved = Vec::new();
        for (at, expr) in held {
            let mut context = EvalContext::new(&*book, at.0);
            (context.cell, context.now_serial) = (Some(at.1), now);
            let next = evaluate(expr, &context);
            let (CellValue::Number { value: old }, CellValue::Number { value: new }) = (value(book, *at), &next) else {
                bail!("The circular reference through {} did not settle on a number.", name(book, *at));
            };
            if (new - old).abs() > 1e-10 * new.abs().max(old.abs()).max(1.0) {
                moved.push((*at, next));
            }
        }
        if moved.is_empty() {
            return Ok(());
        }
        let seeds: Vec<At> = moved.iter().map(|(at, _)| *at).collect();
        moved.into_iter().for_each(|(at, value)| set(book, at, value));
        recalculate(book, graph, &seeds, now)?;
    }
    bail!("The circular references did not settle in {MAX_ROUNDS} rounds.")
}

/// Calculates what follows from `seeds`, and what `leads` counts again until nothing moves: a formula can come before the cells it
/// finds, and then reads what they held before.
fn recalculate(book: &mut WorkbookModel, graph: &mut DepGraph, seeds: &[At], now: Option<f64>) -> Result<(RecalcResult, HashSet<At>)> {
    let (mut result, reached) = recalc_after_with_recomputed(book, graph, seeds, now, RANDOM);
    fits(&result)?;
    // Each round gets at least one more of them right, unless they lead back to themselves. `unsettled` finds those.
    let rounds = match leads(book, graph) {
        0 => 0,
        leads => leads.max(MAX_ROUNDS),
    };
    for _ in 0..rounds {
        if result.changed.is_empty() {
            break;
        }
        let cycle_cells = std::mem::take(&mut result.cycle_cells);
        result = recalc_after_with_recomputed(book, graph, &[], now, RANDOM).0;
        fits(&result)?;
        result.cycle_cells.extend(cycle_cells);
    }
    Ok((result, reached.into_iter().collect()))
}

/// How many formulas find cells by calculation, such as with `INDIRECT`, so that the engine doesn't know them beforehand.
fn leads(book: &WorkbookModel, graph: &DepGraph) -> usize {
    let finds = |at: &At| {
        let Some(mut formula) = formula(book, *at).and_then(|formula| parse_formula(formula).ok()) else { return true };
        let mut finds = false;
        visit(&mut formula, &mut |part| {
            finds |= match part {
                // A name can stand for one.
                Expr::Name { .. } | Expr::RangeJoin { .. } => true,
                Expr::FuncCall { name, .. } => ["INDIRECT", "OFFSET"].contains(&bare(name)),
                _ => false,
            }
        });
        finds
    };
    graph.volatile_cells().filter(finds).count()
}

/// The formulas that `INDIRECT` or `OFFSET` leads back to themselves, if that gives no result, and what reads them. They
/// still move, or give another result if they held nothing before.
fn unsettled(book: &WorkbookModel, graph: &mut DepGraph, now: Option<f64>) -> Result<HashSet<At>> {
    if leads(book, graph) == 0 {
        return Ok(HashSet::new());
    }
    let known: HashSet<At> = graph.unevaluated_cells().into_iter().map(|cell| (cell.sheet, cell.cell)).collect();
    let mut fresh = book.clone();
    let (moving, reached) = recalc_after_with_recomputed(&mut fresh, graph, &[], now, RANDOM);
    fits(&moving)?;
    let reached: Vec<At> = reached.into_iter().filter(|at| !known.contains(at)).collect();
    let put = |fresh: &mut WorkbookModel, at: At, value: CellValue| fresh.sheets[at.0.0 as usize].cell_mut(at.1).context("Missing cell.").map(|cell| cell.value = value);
    reached.iter().try_for_each(|at| put(&mut fresh, *at, CellValue::Empty))?;
    recalculate(&mut fresh, graph, &[], now)?;
    // One that reads another workbook only has its saved result.
    let kept: Vec<At> = reached.iter().filter(|at| *value(&fresh, **at) == CellValue::Empty).copied().collect();
    if !kept.is_empty() {
        kept.iter().try_for_each(|at| put(&mut fresh, *at, value(book, *at).clone()))?;
        recalculate(&mut fresh, graph, &kept, now)?;
    }
    let found = reached.into_iter().filter(|at| !matches(value(book, *at), value(&fresh, *at))).chain(moving.changed).collect();
    Ok(followed(book, &[], found, now))
}

/// `found` and all that reads them, as far as the formulas name it.
fn followed(book: &WorkbookModel, held: &[Held], mut found: HashSet<At>, now: Option<f64>) -> HashSet<At> {
    if found.is_empty() {
        return found;
    }
    let mut book = book.clone();
    for (at, formula) in held {
        if let Some(cell) = book.sheets[at.0.0 as usize].cell_mut(at.1) {
            cell.formula = Some(formula.to_formula());
        }
    }
    // The engine always counts formulas such as `TODAY()` and `INDIRECT(A1)` in. As `SUM()` and `SUM(A1)`, only if they read one.
    let plain = |formula: &mut String| {
        let Ok(mut expr) = parse_formula(formula) else { return };
        visit(&mut expr, &mut |part| match part {
            Expr::FuncCall { args, .. } => *part = Expr::func_call("SUM", std::mem::take(args)),
            Expr::RangeJoin { start, end } => *part = Expr::func_call("SUM", vec![(**start).clone(), (**end).clone()]),
            _ => {}
        });
        *formula = expr.to_formula();
    };
    let mut graph = DepGraph::build(&book);
    let volatile: Vec<At> = graph.volatile_cells().collect();
    if !volatile.is_empty() {
        for at in volatile {
            book.sheets[at.0.0 as usize].cell_mut(at.1).and_then(|cell| cell.formula.as_mut()).map(plain);
        }
        book.defined_names.iter_mut().for_each(|name| plain(&mut name.formula));
        graph = DepGraph::build(&book);
    }
    let arrays: Vec<(At, CellRange)> = sheets(&book).flat_map(|(id, sheet)| sheet.array_formulas().map(move |(_, range)| ((id, range.start), range))).collect();
    loop {
        let seeds: Vec<At> = found.iter().copied().collect();
        found.extend(recalc_after_with_recomputed(&mut book, &mut graph, &seeds, now, RANDOM).1);
        let filled = |range: &CellRange| (range.start.row..=range.end.row).flat_map(|row| (range.start.col..=range.end.col).map(move |col| CellRef::new(row, col))).collect::<Vec<_>>();
        let filled: Vec<At> = arrays.iter().filter(|(at, _)| found.contains(at)).flat_map(|(at, range)| filled(range).into_iter().map(|cell| (at.0, cell))).collect();
        let before = found.len();
        found.extend(filled);
        if found.len() == before {
            return found;
        }
    }
}

/// `cells` and all that reads them, also through a circle or where `INDIRECT` leads.
fn readers(book: &WorkbookModel, graph: &DepGraph, held: &[Held], cells: HashSet<At>, now: Option<f64>) -> Result<HashSet<At>> {
    if cells.is_empty() {
        return Ok(cells);
    }
    let mut found = cells.clone();
    if leads(book, graph) > 0 {
        // Those that find one of them give something else once it holds another number.
        let mut other = book.clone();
        held.iter().for_each(|(at, _)| set(&mut other, *at, value(book, *at).clone()));
        for at in &cells {
            let number = if let CellValue::Number { value } = value(book, *at) { *value } else { 0.0 };
            set(&mut other, *at, CellValue::Number { value: number.mul_add(2.0, 12_345.678) });
        }
        let mut graph = DepGraph::build(&other);
        recalculate(&mut other, &mut graph, &cells.iter().copied().collect::<Vec<_>>(), now)?;
        found.extend(graph.volatile_cells().filter(|at| !matches(value(book, *at), value(&other, *at))));
    }
    Ok(followed(book, held, found, now))
}

/// The cells without a result in a `book` that the engine calculated from `bytes`: those that it can't calculate and all that
/// reads them.
pub(crate) fn missing(bytes: &[u8], book: &WorkbookModel, graph: &DepGraph, now: Option<f64>) -> Result<HashSet<At>> {
    let formulas = sheets(book).flat_map(|(id, sheet)| sheet.iter_cells().filter_map(move |(at, cell)| Some(((id, at), cell.formula.as_deref()?))));
    let unread = formulas.filter(|(at, formula)| *formula == TOO_LONG || !graph.is_formula(at.0, at.1)).map(|(at, _)| at);
    // The formula of a data table is empty, and its results look like typed values.
    let tables = if sheets(book).any(|(_, sheet)| sheet.iter_cells().any(|(_, cell)| cell.formula.as_deref() == Some(""))) {
        let parsed = parse_workbook_with_owned_package(unzip_parts(bytes).map_err(|e| anyhow!(e))?)?;
        data_tables(&parsed.package, book)?
    } else {
        vec![]
    };
    let tables = tables.iter().flat_map(|(id, range)| book.sheets[id.0 as usize].iter_cells().map(|(at, _)| (*id, at)).filter(|at| range.contains(at.1)));
    let cells = unread.chain(tables).chain(graph.unevaluated_cells().into_iter().map(|cell| (cell.sheet, cell.cell))).collect();
    readers(book, graph, &[], cells, now)
}

/// What `leads` counts and what follows from it give in a `book` in which the rest is calculated, if that is something else.
/// `None` if it does not settle.
pub(crate) fn found(book: &WorkbookModel, graph: &mut DepGraph, now: Option<f64>) -> Result<Option<Vec<(At, CellValue)>>> {
    if leads(book, graph) == 0 {
        return Ok(Some(vec![]));
    }
    let mut next = book.clone();
    let (_, reached) = recalculate(&mut next, graph, &[], now)?;
    if !unsettled(&next, graph, now)?.is_empty() {
        return Ok(None);
    }
    Ok(Some(reached.into_iter().filter(|at| value(book, *at) != value(&next, *at)).map(|at| (at, value(&next, at).clone())).collect()))
}

fn fits(result: &RecalcResult) -> Result<()> {
    ensure!(!result.budget_exhausted && result.limited_cells.is_empty(), "This workbook is too large for the app to recalculate. Its saved values can still be read.");
    Ok(())
}

/// The cells that don't give their saved result back, in order.
fn gaps(saved: &WorkbookModel, book: &WorkbookModel, graph: &DepGraph, unevaluated: Vec<UnevaluatedCell>, held: &[Held], unsettled: &HashSet<At>, tables: &[(SheetId, CellRange)]) -> Vec<(At, Gap)> {
    let unevaluated: HashMap<At, _> = unevaluated.into_iter().map(|cell| ((cell.sheet, cell.cell), cell.functions)).collect();
    let gap = |at: At, formula: bool| {
        if tables.iter().any(|(sheet, range)| *sheet == at.0 && range.contains(at.1)) {
            return Some(Gap::NotCalculated("Part of an Excel what-if data table, which the app does not recalculate.".into()));
        }
        if !formula {
            return None;
        }
        // The graph leaves out a formula it can't read, and one that holds its value for a circle.
        let unread = !graph.is_formula(at.0, at.1) && !held.iter().any(|(cell, _)| *cell == at);
        match unevaluated.get(&at) {
            Some(functions) if !functions.is_empty() => {
                return Some(Gap::NotCalculated(format!("Depends on {}, which the app cannot calculate.", functions.join(", "))));
            }
            Some(_) => return Some(Gap::NotCalculated("The app cannot calculate this formula.".into())),
            None if self::formula(book, at) == Some(TOO_LONG) => return Some(Gap::NotCalculated("The app cannot calculate this formula.".into())),
            None if unread => return Some(Gap::NotCalculated("The app cannot read this formula.".into())),
            None if unsettled.contains(&at) => return Some(Gap::NotCalculated(LEADS_BACK.into())),
            None => {}
        }
        (!matches(value(saved, at), value(book, at))).then_some(Gap::Different)
    };
    let cells = sheets(saved).flat_map(|(id, sheet)| sheet.iter_cells().map(move |(cell, stored)| ((id, cell), stored.formula.is_some())));
    cells.filter_map(|(at, formula)| Some((at, gap(at, formula)?))).collect()
}

/// Excel saves 15 digits, and rounds some differences away.
fn matches(saved: &CellValue, calculated: &CellValue) -> bool {
    match (saved, calculated) {
        (CellValue::Number { value: a }, CellValue::Number { value: b }) => (a - b).abs() <= 1e-6 * a.abs().max(b.abs()) || (a - b).abs() <= 1e-9,
        (a, b) => a == b,
    }
}

/// A data table's results have no formulas in the file, so they look like typed values.
fn data_tables(package: &PreservedPackage, book: &WorkbookModel) -> Result<Vec<(SheetId, CellRange)>> {
    let mut tables = Vec::new();
    for index in 0..book.sheets.len() {
        let Some(data) = package.source_sheet_part(index).and_then(|part| package.part_bytes(part)) else { continue };
        let mut reader = Reader::from_reader(data);
        loop {
            let node = match reader.read_event()? {
                Event::Eof => break,
                Event::Start(node) | Event::Empty(node) if node.local_name().as_ref() == b"f" => node,
                _ => continue,
            };
            if node.try_get_attribute("t")?.is_some_and(|kind| *kind.value == *b"dataTable")
                && let Some(range) = node.try_get_attribute("ref")?
            {
                let range = CellRange::parse_a1(std::str::from_utf8(&range.value)?).map_err(|_| anyhow!("Unreadable what-if data table."))?;
                tables.push((SheetId(index as u32), range));
            }
        }
    }
    Ok(tables)
}

/// The filled cells of `Sheet!A1` or `Sheet!A1:C3`.
fn cells(book: &WorkbookModel, address: &str) -> Result<Vec<At>> {
    let (sheet, range) = address.rsplit_once('!').with_context(|| format!("Write {address} as Sheet!A1."))?;
    let sheet = sheet.strip_prefix('\'').and_then(|sheet| sheet.strip_suffix('\'')).map_or(sheet.to_owned(), |sheet| sheet.replace("''", "'"));
    let (id, found) = book.sheet_by_name(&sheet).with_context(|| format!("No sheet \"{sheet}\" in this workbook."))?;
    let range = CellRange::parse_a1(&range.to_ascii_uppercase()).map_err(|_| anyhow!("Write {address} as Sheet!A1."))?;
    let filled = found.iter_cells().filter(|(_, stored)| stored.formula.is_some() || stored.value != CellValue::Empty);
    let cells: Vec<At> = filled.filter(|(cell, _)| range.contains(*cell)).map(|(cell, _)| (id, cell)).collect();
    ensure!(!cells.is_empty(), "{address} is empty in this workbook.");
    Ok(cells)
}

fn change(book: &WorkbookModel, address: &str, to: &Value) -> Result<(At, CellValue)> {
    let [at] = cells(book, address)?[..] else { bail!("Change one cell at a time, not {address}.") };
    let to = match to {
        Value::Number(number) => CellValue::Number { value: number.as_f64().context("Not a number.")? },
        Value::Bool(value) => CellValue::Bool { value: *value },
        Value::String(value) => CellValue::Text { value: value.clone() },
        _ => bail!("Give {address} a number, a text or true or false."),
    };
    if matches!((value(book, at), &to), (CellValue::Number { .. }, CellValue::Text { .. })) {
        bail!("{address} holds a number. Give it a number, not text, and a date as its Excel serial number.");
    }
    ensure!(!book.sheets[at.0.0 as usize].array_formulas().any(|(_, range)| range.contains(at.1)), "{address} is part of an array formula.");
    Ok((at, to))
}

fn set(book: &mut WorkbookModel, at: At, value: CellValue) {
    if let Some(cell) = book.sheet_mut(at.0).and_then(|sheet| sheet.cell_mut(at.1)) {
        (cell.value, cell.formula) = (value, None);
    }
}

fn sheets(book: &WorkbookModel) -> impl Iterator<Item = (SheetId, &Sheet)> {
    (0u32..).map(SheetId).zip(&book.sheets)
}

fn value(book: &WorkbookModel, at: At) -> &CellValue {
    book.sheet(at.0).and_then(|sheet| sheet.cell(at.1)).map_or(&CellValue::Empty, |cell| &cell.value)
}

fn formula(book: &WorkbookModel, at: At) -> Option<&str> {
    book.sheet(at.0)?.cell(at.1)?.formula.as_deref()
}

fn name(book: &WorkbookModel, at: At) -> String {
    format!("{}!{}", book.sheets[at.0.0 as usize].name, at.1.to_a1())
}

fn plain(book: &WorkbookModel, at: At) -> Value {
    to_json(value(book, at))
}

fn to_json(value: &CellValue) -> Value {
    match value {
        CellValue::Empty => Value::Null,
        CellValue::Number { value } => json!(value),
        CellValue::Text { value } => json!(value),
        CellValue::Bool { value } => json!(value),
        CellValue::Error { value } => json!(value.as_str()),
    }
}
