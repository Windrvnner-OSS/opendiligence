//! Changes inputs of a workbook in memory and calculates what follows, for Core. The unchanged workbook is calculated first
//! and checked against the results Excel saved in it. Nothing is written back.
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail, ensure};
use betteroffice_xlsx::{CellRange, CellRef, CellValue, Sheet, SheetId, WorkbookModel};
use ooxml_opc::unzip_parts;
use quick_xml::{Reader, events::Event};
use serde_json::{Value, json};
use xlsx_calc::graph::DepGraph;
use xlsx_calc::{EvalContext, Expr, RecalcResult, evaluate, parse_formula, rebuild_and_recalc_all, recalc_after_with_recomputed};
use xlsx_parse::{PreservedPackage, parse_workbook_with_owned_package};

use crate::rewrite::rewritten;

type At = (SheetId, CellRef);
/// A cell of a circular reference that holds a value while the rest is calculated, and the formula it holds it for.
type Held = (At, Expr);

const MAX_OUTPUTS: usize = 200;
/// Cells named in a list. The count covers the rest.
const MAX_LISTED: usize = 20;
/// Excel stops after 100 rounds unless the workbook says otherwise.
const MAX_ROUNDS: usize = 200;
/// The longest that one calculation goes on. Core stops waiting for all of them after 5 minutes.
const LONGEST: Duration = Duration::from_secs(120);

const DIFFERENT: &str = "The recalculated result does not match the saved one, so no scenario results are given.";
const NOT_SAVED: &str = "The file holds no saved result to check against. Open and save it in Excel first.";
const TOO_LARGE: &str = "This workbook is too large for the app to recalculate. Its saved values can still be read.";
const DOUBTFUL: &str = "Matches its saved result, but may depend on cells that do not.";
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
    let parsed = parse_workbook_with_owned_package(parts).map_err(|_| anyhow!("Locked or unreadable workbook."))?;
    let saved = parsed.workbook;
    let outputs = outputs.iter().map(|range| cells(&saved, range)).collect::<Result<Vec<_>>>()?.concat();
    ensure!(outputs.len() <= MAX_OUTPUTS, "Ask for at most {MAX_OUTPUTS} output cells.");
    let change = |(cell, value): &(String, Value)| change(&saved, cell, value);
    let scenarios = scenarios.iter().map(|changes| changes.iter().map(change).collect::<Result<Vec<_>>>()).collect::<Result<Vec<_>>>()?;

    let (book, mut graph, held) = calculate(&saved, now)?;
    let gaps = gaps(&saved, &book, &graph, &held, &data_tables(&parsed.package, &saved)?);
    // What reads a gap, also through a circle. Closing the circles again leaves them at 0, so this is on a copy.
    held.iter().for_each(|(at, _)| graph.set_formula(at.0, at.1, formula(&saved, *at)));
    let seeds: Vec<At> = gaps.iter().map(|(at, _)| *at).collect();
    let doubtful = if seeds.is_empty() { Vec::new() } else { recalc_after_with_recomputed(&mut book.clone(), &mut graph, &seeds, now, None).1 };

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
        let result = apply(&book, &graph, &held, changes, now);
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
        "matching": formulas - seeds.iter().filter(|at| formula(&saved, **at).is_some()).count(),
        "different": { "count": different.len(), "cells": different.iter().take(MAX_LISTED).map(|(at, _)| compared(at)).collect::<Vec<_>>() },
        "notCalculated": { "count": missing.len(), "cells": missing.iter().take(MAX_LISTED).map(|(at, _)| name(&saved, *at)).collect::<Vec<_>>() },
        "circular": held.iter().map(|(at, _)| name(&saved, *at)).collect::<Vec<_>>(),
        "outputs": outputs.iter().map(output).collect::<Vec<_>>(),
        "scenarios": scenarios.iter().map(scenario).collect::<Vec<_>>(),
    }))
}

/// `saved` with every formula calculated, and the cells of circular references, which are at 0.
pub(crate) fn calculated(saved: &WorkbookModel, now: Option<f64>, longest: Duration) -> Result<(WorkbookModel, DepGraph, Vec<At>)> {
    let until = Instant::now() + longest;
    let mut book = saved.clone();
    for (sheet, at, formula) in rewritten(saved, true) {
        book.sheets[sheet.0 as usize].cell_mut(at).context("Missing cell.")?.formula = Some(formula);
    }
    let (mut graph, result) = rebuild_and_recalc_all(&mut book, now);
    let (mut circular, _, left) = finish(&mut book, &mut graph, result, now, until)?;
    if !left.is_empty() {
        // Comparing a long list with all its digits, as the file does, reads far fewer cells.
        let shorter: HashMap<At, String> = rewritten(saved, false).into_iter().map(|(sheet, at, formula)| ((sheet, at), formula)).collect();
        for at in &left {
            let formula = shorter.get(at).map(String::as_str).or(formula(saved, *at));
            book.sheets[at.0.0 as usize].cell_mut(at.1).context("Missing cell.")?.formula = formula.map(Into::into);
            graph.set_formula(at.0, at.1, formula);
        }
        let (found, again) = recalculate(&mut book, &mut graph, &left, now, until)?;
        circular.retain(|cell| !again.contains(cell));
        circular.extend(found);
    }
    Ok((book, graph, circular))
}

/// The engine reads at most 10 million cells in one go, and leaves the formulas after that. This goes on with those and all
/// that depends on them. Gives the cells of circular references, those it calculated, and what is left: a formula that reads
/// over a million cells by itself is never done.
fn finish(book: &mut WorkbookModel, graph: &mut DepGraph, result: RecalcResult, now: Option<f64>, until: Instant) -> Result<(Vec<At>, HashSet<At>, Vec<At>)> {
    let (mut circular, mut left, mut reached) = (result.cycle_cells, result.limited_cells, HashSet::new());
    ensure!(!left.is_empty() || !result.budget_exhausted, TOO_LARGE);
    if left.is_empty() {
        return Ok((circular, reached, left));
    }
    // The engine calculates each `OFFSET`, `INDIRECT` and `TODAY` in every round, and all that depends on them. So they keep
    // their results here, and are calculated by themselves when nothing else is left, until none of them changes.
    let stay: HashSet<At> = result.unevaluated_cells.iter().map(|cell| (cell.sheet, cell.cell)).chain(circular.iter().copied()).collect();
    let apart: Vec<At> = graph.volatile_cells().filter(|at| !stay.contains(at)).collect();
    apart.iter().for_each(|at| graph.set_formula(at.0, at.1, None));
    let sheets = book.sheets.iter().map(|sheet| Sheet::new(&sheet.name)).collect();
    let empty = WorkbookModel { sheets, defined_names: book.defined_names.clone(), tables: book.tables.clone(), ..Default::default() };
    let mut fewest = usize::MAX;
    'rounds: while !left.is_empty() {
        ensure!(Instant::now() < until, TOO_LARGE);
        let (result, again) = recalc_after_with_recomputed(book, graph, &left, now, None);
        left = result.limited_cells;
        ensure!(!left.is_empty() || !result.budget_exhausted, TOO_LARGE);
        let stuck = again.len() >= std::mem::replace(&mut fewest, again.len());
        let again: HashSet<At> = again.into_iter().collect();
        circular.retain(|cell| !again.contains(cell));
        circular.extend(result.cycle_cells);
        reached.extend(again);
        if !left.is_empty() {
            if stuck {
                break;
            }
            continue;
        }
        let mut rest = apart.clone();
        while !rest.is_empty() {
            ensure!(Instant::now() < until, TOO_LARGE);
            let mut alone = DepGraph::build(&empty);
            rest.iter().for_each(|at| alone.set_formula(at.0, at.1, formula(book, *at)));
            let (result, _) = recalc_after_with_recomputed(book, &mut alone, &[], now, Some(0));
            if result.limited_cells.len() == rest.len() {
                left = rest;
                break 'rounds;
            }
            (rest, fewest) = (result.limited_cells, usize::MAX);
            left.extend(result.changed);
        }
    }
    apart.iter().for_each(|at| graph.set_formula(at.0, at.1, formula(book, *at)));
    graph.refresh_spills(book);
    Ok((circular, reached, left))
}

/// Calculates every formula. Each circular reference is opened at one cell, which holds its saved value until the rest gives
/// that value back.
fn calculate(saved: &WorkbookModel, now: Option<f64>) -> Result<(WorkbookModel, DepGraph, Vec<Held>)> {
    let (mut book, mut graph, mut circular) = calculated(saved, now, LONGEST)?;
    let mut held = Vec::new();
    let single = |at: &At| saved.sheets[at.0.0 as usize].array_formula(at.1).is_none();
    let can_hold = |at: &&At| matches!(value(saved, **at), CellValue::Number { .. }) && single(at);
    while let Some(first) = circular.first() {
        let no_start = || format!("The circular reference through {} has no number to start from.", name(saved, *first));
        let at = *circular.iter().find(can_hold).with_context(no_start)?;
        let expr = parse_formula(formula(&book, at).unwrap_or_default()).map_err(|_| anyhow!("Unreadable formula in {}.", name(saved, at)))?;
        held.push((at, expr));
        set(&mut book, at, value(saved, at).clone());
        graph.set_formula(at.0, at.1, None);
        let (found, again) = recalculate(&mut book, &mut graph, &[at], now, Instant::now() + LONGEST)?;
        circular.retain(|cell| *cell != at && !again.contains(cell));
        circular.extend(found);
    }
    settle(&mut book, &mut graph, &held, now)?;
    Ok((book, graph, held))
}

/// One scenario, from the unchanged workbook, and the formulas the engine could not calculate in it.
fn apply(base: &WorkbookModel, before: &DepGraph, held: &[Held], changes: &[(At, CellValue)], now: Option<f64>) -> Result<(WorkbookModel, HashSet<At>)> {
    let mut book = base.clone();
    changes.iter().for_each(|(at, value)| set(&mut book, *at, value.clone()));
    let seeds: Vec<At> = changes.iter().map(|(at, _)| *at).collect();
    let held: Vec<Held> = held.iter().filter(|(at, _)| !seeds.contains(at)).cloned().collect();
    let mut graph = DepGraph::build(&book);
    graph.adopt_unevaluated(before);
    let (circular, _) = recalculate(&mut book, &mut graph, &seeds, now, Instant::now() + LONGEST)?;
    ensure!(circular.is_empty(), "This change makes a new circular reference.");
    settle(&mut book, &mut graph, &held, now)?;
    let missing = graph.unevaluated_cells().into_iter().map(|cell| (cell.sheet, cell.cell)).collect();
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
        recalculate(book, graph, &seeds, now, Instant::now() + LONGEST)?;
    }
    bail!("The circular references did not settle in {MAX_ROUNDS} rounds.")
}

fn recalculate(book: &mut WorkbookModel, graph: &mut DepGraph, seeds: &[At], now: Option<f64>, until: Instant) -> Result<(Vec<At>, HashSet<At>)> {
    let (result, first) = recalc_after_with_recomputed(book, graph, seeds, now, None);
    let (circular, mut reached, left) = finish(book, graph, result, now, until)?;
    ensure!(left.is_empty(), TOO_LARGE);
    reached.extend(first);
    Ok((circular, reached))
}

/// The cells that don't give their saved result back, in order.
fn gaps(saved: &WorkbookModel, book: &WorkbookModel, graph: &DepGraph, held: &[Held], tables: &[(SheetId, CellRange)]) -> Vec<(At, Gap)> {
    let unevaluated: HashMap<At, _> = graph.unevaluated_cells().into_iter().map(|cell| ((cell.sheet, cell.cell), cell.functions)).collect();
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
            None if unread => return Some(Gap::NotCalculated("The app cannot read this formula.".into())),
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
