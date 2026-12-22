//! Excel calculates formulas with TODAY() and the like, and all that depend on them, again when it opens the file. The
//! library brings their saved results up to date, but it reads dates typed as text the American way, or not at all.
use betteroffice_xlsx::{CellRange, CellRef, CellValue, SheetId, WorkbookModel};
use std::{borrow::Cow, cell::Cell, collections::HashSet};
use xlsx_calc::{
    EvalContext, TokKind, array::evaluate_array, evaluate, graph::DepGraph, lex, parse_formula,
    recalc_after_with_recomputed,
};
use xlsx_model::{CellProvider, ColId, DefinedName, RowId, Table};

/// Puts back the saved result of each of these formulas that may now be wrong, and of those that read it.
pub fn keep_saved(
    before: &WorkbookModel,
    after: &mut WorkbookModel,
    now: Option<f64>,
) -> HashSet<(SheetId, CellRef)> {
    let mut graph = DepGraph::build(after);
    let (result, formulas) =
        recalc_after_with_recomputed(&mut after.clone(), &mut graph, &[], now, None);
    let skipped =
        HashSet::<_>::from_iter(result.unevaluated_cells.iter().map(|c| (c.sheet, c.cell)));
    let failed = |book: &WorkbookModel, sheet, at| {
        matches!(*book.value_cow(sheet, at), CellValue::Error { .. })
    };
    let mut kept = HashSet::new();
    let mut grew = true;
    while std::mem::take(&mut grew) {
        for &(sheet, at) in &formulas {
            if kept.contains(&(sheet, at))
                || !(skipped.contains(&(sheet, at))
                    || failed(after, sheet, at) && !failed(before, sheet, at)
                    || doubtful(after, &kept, sheet, at, now))
            {
                continue;
            }
            grew = true;
            let range = (before.spill_range(sheet, at)).unwrap_or(CellRange::new(at, at));
            for row in range.start.row..=range.end.row {
                for col in range.start.col..=range.end.col {
                    let at = CellRef::new(row, col);
                    let saved = before.value(sheet, at);
                    if let Some(sheet) = after.sheet_mut(sheet) {
                        sheet.set_calculated_value(at, saved);
                    }
                    kept.insert((sheet, at));
                }
            }
        }
    }
    kept
}

fn doubtful(
    book: &WorkbookModel,
    kept: &HashSet<(SheetId, CellRef)>,
    sheet: SheetId,
    at: CellRef,
    now: Option<f64>,
) -> bool {
    let formula = book.formula(sheet, at).unwrap_or_default();
    let reads = Reads {
        book,
        kept,
        doubt: Cell::new(ambiguous(formula)),
    };
    if let Ok(formula) = parse_formula(formula.trim_start_matches('=')) {
        let mut context = EvalContext::new(&reads, sheet);
        context.cell = Some(at);
        context.now_serial = now;
        // RAND() must lead to the same cells each time.
        context.rand_seed = Some(0);
        context.date_system = book.date_system;
        if book.spill_range(sheet, at).is_some() {
            evaluate_array(&formula, &context);
        } else {
            evaluate(&formula, &context);
        }
    }
    reads.doubt.get()
}

/// Notes whether a formula reads a result that was put back, or a text that looks like a date or a number.
struct Reads<'a> {
    book: &'a WorkbookModel,
    kept: &'a HashSet<(SheetId, CellRef)>,
    doubt: Cell<bool>,
}

impl CellProvider for Reads<'_> {
    fn value(&self, sheet: SheetId, at: CellRef) -> CellValue {
        self.value_cow(sheet, at).into_owned()
    }
    fn value_cow(&self, sheet: SheetId, at: CellRef) -> Cow<'_, CellValue> {
        let value = self.book.value_cow(sheet, at);
        if self.kept.contains(&(sheet, CellRef::new(at.row, at.col)))
            || matches!(&*value, CellValue::Text { value } if numeric(value))
        {
            self.doubt.set(true);
        }
        value
    }
    fn defined_name(&self, sheet: SheetId, name: &str) -> Option<&DefinedName> {
        let found = self.book.defined_name(sheet, name);
        if found.is_some_and(|name| ambiguous(&name.formula)) {
            self.doubt.set(true);
        }
        found
    }
    fn formula(&self, sheet: SheetId, at: CellRef) -> Option<&str> {
        self.book.formula(sheet, at)
    }
    fn sheet_id(&self, name: &str) -> Option<SheetId> {
        self.book.sheet_id(name)
    }
    fn table(&self, name: &str) -> Option<&Table> {
        self.book.table(name)
    }
    fn used_rows(&self, sheet: SheetId) -> RowId {
        self.book.used_rows(sheet)
    }
    fn used_cols(&self, sheet: SheetId) -> ColId {
        self.book.used_cols(sheet)
    }
    fn spill_range(&self, sheet: SheetId, at: CellRef) -> Option<CellRange> {
        self.book.spill_range(sheet, at)
    }
}

/// Whether the text is a date or a number, or starts with a date, as in 04/12/2026 14:30 GMT.
pub fn numeric(text: &str) -> bool {
    const NAMES: &str = " january february march april may june july august september october november december \
        monday tuesday wednesday thursday friday saturday sunday";
    let start = text.trim_start().split(|c: char| !c.is_ascii_digit());
    let mut words = text
        .split(|c: char| !c.is_alphabetic())
        .filter(|word| !word.is_empty());
    start.take(3).all(|digits| !digits.is_empty())
        || text.contains(|c: char| c.is_ascii_digit())
            && words.all(|word| {
                let word = word.to_lowercase();
                word == "am"
                    || word == "pm"
                    || word.len() > 2 && NAMES.contains(&format!(" {word}"))
            })
}

/// Whether the formula holds such a text. A whole number, as in ">14", reads the same everywhere, and zeros are a
/// number format, as in TEXT(A1,"0.0").
pub fn ambiguous(formula: &str) -> bool {
    let Ok(tokens) = lex(formula.trim_start_matches('=')) else {
        return false;
    };
    tokens.iter().any(|token| {
        let TokKind::Str(text) = &token.kind else {
            return false;
        };
        let text = text.trim_start_matches(['<', '>', '=']);
        numeric(text)
            && text.contains(|c: char| ('1'..='9').contains(&c))
            && text.contains(|c: char| !c.is_ascii_digit())
    })
}
