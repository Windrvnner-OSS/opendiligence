//! `SUM(Jan:Mar!B2)` reads a cell on each sheet from `Jan` to `Mar`. The engine doesn't know such references, so it gets one
//! for each sheet.
use betteroffice_xlsx::WorkbookModel;
use xlsx_calc::Expr;

use super::{bare, visit};

/// Functions that Excel lets read several sheets and that take any number of arguments.
const OF_SHEETS: [&str; 23] = [
    "AVERAGE", "AVERAGEA", "COUNT", "COUNTA", "HARMEAN", "KURT", "MAX", "MAXA", "MEDIAN", "MIN", "MINA", "PRODUCT", "SKEW", "STDEV", "STDEV.P", "STDEV.S", "STDEVA", "STDEVP", "STDEVPA", "SUM", "VAR", "VAR.P",
    "VAR.S",
];

/// `Jan:Mar!B2` as `'Jan:Mar'!B2`, which the engine can read.
pub(super) fn quoted(formula: &str, book: &WorkbookModel) -> String {
    let word = |text: &str| text.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '.')).unwrap_or(text.len());
    let (mut written, mut rest) = (String::new(), formula);
    while let Some(first) = rest.chars().next() {
        let end = match first {
            '"' | '\'' => rest[1..].find(first).map_or(rest.len(), |end| end + 2),
            _ => word(rest).max(first.len_utf8()),
        };
        let (name, after) = rest.split_at(end);
        let last = after.strip_prefix(':').map(|after| &after[..word(after)]).filter(|last| after[1 + last.len()..].starts_with('!'));
        if let Some(last) = last.filter(|last| book.sheet_by_name(name).is_some() && book.sheet_by_name(last).is_some()) {
            written.push_str(&format!("'{name}:{last}'"));
            rest = &after[1 + last.len()..];
            continue;
        }
        written.push_str(name);
        rest = after;
    }
    written
}

/// Writes out the sheets. False if a function is left that the engine can't give them to.
pub(super) fn spread(formula: &mut Expr, book: &WorkbookModel) -> bool {
    visit(formula, &mut |expr| {
        if let Expr::FuncCall { name, args, .. } = expr && OF_SHEETS.contains(&bare(name)) {
            *args = args.iter().flat_map(|arg| each_sheet(arg, book).unwrap_or_else(|| vec![arg.clone()])).collect();
        }
    });
    let mut left = false;
    visit(formula, &mut |expr| left |= sheet(expr).is_some_and(|sheet| sheet.contains(':')));
    !left
}

fn each_sheet(expr: &Expr, book: &WorkbookModel) -> Option<Vec<Expr>> {
    let mut read = expr.clone();
    let (first, last) = sheet(&mut read)?.split_once(':')?;
    let [first, last] = [book.sheet_by_name(first)?.0.0, book.sheet_by_name(last)?.0.0].map(|at| at as usize);
    let on = |name: &str| {
        let mut expr = expr.clone();
        *sheet(&mut expr)? = name.into();
        Some(expr)
    };
    book.sheets[first.min(last)..=first.max(last)].iter().map(|sheet| on(&sheet.name)).collect()
}

fn sheet(expr: &mut Expr) -> Option<&mut String> {
    match expr {
        Expr::Ref { sheet, .. } | Expr::Range { sheet, .. } | Expr::ColumnRange { sheet, .. } | Expr::RowRange { sheet, .. } => sheet.as_mut(),
        _ => None,
    }
}
