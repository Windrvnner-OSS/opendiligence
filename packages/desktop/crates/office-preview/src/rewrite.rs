//! The engine reads some formulas differently from Excel, mostly without an error. Each is written here in a form that both
//! read the same. Only the engine sees that form: the app shows the formula from the file.
//!
//! No form adds a function that the engine only has for arrays, such as `LET`, unless the formula works on arrays anyway.
//! With one inside, the engine no longer reads a whole row as its cell in the formula's own column.
use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};

use betteroffice_xlsx::{Cell, CellRange, CellRef, CellValue, Sheet, SheetId, WorkbookModel};
use xlsx_calc::{BinaryOp, Expr, UnaryOp, parse_formula};

/// Stands for an argument left empty, which the printer would write as an empty text.
const LEFT_EMPTY: &str = "_left_empty";
/// A form can repeat its parts, so a long formula could grow without end.
const LONGEST: usize = 32_768;
/// Functions that calculate with each argument as a number, even one that is a text such as `1,520`.
const OF_NUMBERS: [&str; 21] = [
    "ABS", "CEILING", "EVEN", "EXP", "FLOOR", "FV", "INT", "LN", "LOG", "LOG10", "MOD", "MROUND", "ODD", "PMT", "POWER", "PV", "ROUND", "ROUNDDOWN", "ROUNDUP", "SQRT", "TRUNC",
];

/// Each formula in `book` that the engine reads differently from Excel, written for the engine.
pub(crate) fn rewritten(book: &WorkbookModel) -> Vec<(SheetId, CellRef, String)> {
    let sheets = || (0..).map(SheetId).zip(&book.sheets);
    let long: Vec<_> = sheets().map(|(_, sheet)| long_numbers(sheet)).collect();
    let names = RefCell::default();
    let formulas = sheets().flat_map(|(id, sheet)| sheet.iter_cells().filter_map(move |(at, cell)| Some((id, at, cell.formula.as_deref()?))));
    formulas.filter_map(|(sheet, at, formula)| Some((sheet, at, for_engine(formula, &Cells { book, long: &long, names: &names, sheet })?))).collect()
}

/// What a formula on `sheet` finds in the workbook.
struct Cells<'a> {
    book: &'a WorkbookModel,
    long: &'a [BTreeSet<(u32, u32)>],
    names: &'a RefCell<HashMap<(SheetId, String), Option<Expr>>>,
    sheet: SheetId,
}

impl Cells<'_> {
    fn sheet(&self, name: &Option<String>) -> Option<SheetId> {
        name.as_ref().map_or(Some(self.sheet), |name| Some(self.book.sheet_by_name(name)?.0))
    }

    /// What a defined name stands for.
    fn meaning(&self, expr: &Expr) -> Option<Expr> {
        let Expr::Name { scope, name } = expr else { return None };
        parse_formula(&self.book.defined_name(self.sheet(scope)?, name)?.formula).ok()
    }

    /// The formula of a defined name, if the engine reads it differently.
    fn named(&self, expr: &Expr) -> Option<Expr> {
        let Expr::Name { scope, name } = expr else { return None };
        let key = (self.sheet(scope)?, name.to_lowercase());
        if let Some(known) = self.names.borrow().get(&key) {
            return known.clone();
        }
        // A name that leads back to itself finds this.
        self.names.borrow_mut().insert(key.clone(), None);
        let before = self.meaning(expr)?;
        let mut formula = before.clone();
        visit(&mut formula, &mut |expr| replace(expr, |expr| self.named(expr)));
        let mut after = formula.clone();
        correct(&mut after, self);
        let found = (after != before).then_some(formula);
        self.names.borrow_mut().insert(key, found.clone());
        found
    }

    /// The text that `expr` is, or that its cell holds now.
    fn text<'b>(&'b self, expr: &'b Expr) -> Option<&'b str> {
        let cell = match expr {
            Expr::Text(text) => return Some(text),
            Expr::Ref { sheet, cell } => self.book.sheets[self.sheet(sheet)?.0 as usize].cell(*cell)?,
            _ => return None,
        };
        if let CellValue::Text { value } = &cell.value { Some(value) } else { None }
    }

    /// It may stand for several cells or values.
    fn several(&self, expr: &Expr) -> bool {
        match expr {
            Expr::ArrayLiteral { .. } => true,
            Expr::Name { .. } => !matches!(self.meaning(expr), Some(Expr::Ref { .. })),
            _ => reference(expr) || children(&mut expr.clone()).iter().any(|part| self.several(part)),
        }
    }

    /// How many rows and columns it has, as far as the formula tells: those of what it is calculated from.
    fn shape(&self, expr: &Expr) -> Option<(u32, u32)> {
        match self.meaning(expr).as_ref().unwrap_or(expr) {
            Expr::Number(_) | Expr::Text(_) | Expr::Bool(_) | Expr::Ref { .. } => Some((1, 1)),
            Expr::Range { range: CellRange { start, end }, .. } => Some((end.row - start.row + 1, end.col - start.col + 1)),
            Expr::ColumnRange { range, .. } => Some((u32::MAX, range.end - range.start + 1)),
            Expr::ArrayLiteral { cols, values } => Some(((values.len() / cols) as u32, *cols as u32)),
            // One that leads to other cells tells nothing.
            Expr::FuncCall { .. } | Expr::TableRef { .. } if reference(expr) => None,
            expr => children(&mut expr.clone()).iter().try_fold((1, 1), |(rows, columns), part| {
                self.shape(part).map(|(more_rows, more_columns)| (rows.max(more_rows), columns.max(more_columns)))
            }),
        }
    }

    fn width(&self, expr: &Expr) -> u32 {
        self.shape(expr).map_or(1, |(_, columns)| columns)
    }

    /// Column `at` of a range, or a single column itself.
    fn column(&self, expr: &Expr, at: u32) -> Option<Expr> {
        if self.width(expr) == 1 { Some(expr.clone()) } else { call("INDEX", &[expr.clone(), Expr::Number(0.0), Expr::Number(at.into())], self) }
    }

    /// No number in these cells can have more than 15 digits, if those that hold a text now are `labels` that keep one.
    fn short(&self, cells: &Expr, labels: bool) -> bool {
        let (name, rows, columns) = match cells {
            Expr::Ref { sheet, cell } => (sheet, cell.row..=cell.row, cell.col..=cell.col),
            Expr::Range { sheet, range: CellRange { start, end } } => (sheet, start.row..=end.row, start.col..=end.col),
            Expr::ColumnRange { sheet, range } => (sheet, 0..=u32::MAX, range.start..=range.end),
            _ => return false,
        };
        let Some(sheet) = self.sheet(name) else { return false };
        let (long, sheet) = (&self.long[sheet.0 as usize], &self.book.sheets[sheet.0 as usize]);
        let label = |&(column, row): &(u32, u32)| labels && matches!(sheet.cell(CellRef::new(row, column)), Some(Cell { value: CellValue::Text { .. }, .. }));
        columns.clone().all(|column| long.range((column, *rows.start())..=(column, *rows.end())).all(label))
    }
}

/// The column and row of each cell that can hold a number with more digits than the 15 that Excel compares: a calculated
/// one, or one that was pasted.
fn long_numbers(sheet: &Sheet) -> BTreeSet<(u32, u32)> {
    let long = |cell: &Cell| cell.formula.is_some() || matches!(cell.value, CellValue::Number { value } if format!("{value:.14e}").parse() != Ok(value));
    let single = sheet.iter_cells().filter(|(_, cell)| long(cell)).map(|(at, _)| (at.col, at.row));
    let arrays = sheet.array_formulas().flat_map(|(_, CellRange { start, end })| (start.col..=end.col).flat_map(move |column| (start.row..=end.row).map(move |row| (column, row))));
    single.chain(arrays).collect()
}

/// `formula` for the engine, if it reads the one in the file differently.
fn for_engine(formula: &str, cells: &Cells) -> Option<String> {
    let before = parse_formula(formula).ok()?;
    let mut after = before.clone();
    visit(&mut after, &mut |expr| replace(expr, |expr| cells.named(expr)));
    correct(&mut after, cells);
    // Brackets around the whole formula turn this off in Excel.
    let inner = formula.trim().strip_prefix('(').and_then(|formula| formula.strip_suffix(')'));
    if matches!(before, Expr::Binary { .. }) && !inner.is_some_and(|inner| parse_formula(inner).is_ok_and(|read| read == before)) {
        replace(&mut after, ending_at_zero);
    }
    if after == before {
        return None;
    }
    let mut printed = after.clone();
    visit(&mut printed, &mut |expr| replace(expr, |expr| empty(expr).then(|| Expr::Name { scope: None, name: LEFT_EMPTY.into() })));
    let text = printed.to_formula().replace(LEFT_EMPTY, "");
    parse_formula(&text).is_ok_and(|read| read == after).then_some(text)
}

fn correct(formula: &mut Expr, cells: &Cells) {
    visit(formula, &mut |expr| replace(expr, |expr| choice_outside(expr, cells)));
    visit(formula, &mut |expr| {
        replace(expr, |expr| {
            // How many of its parts have to be numbers.
            let numbers = match expr {
                Expr::Binary { op: BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Div | BinaryOp::Pow, .. } | Expr::Unary { op: UnaryOp::Neg, .. } | Expr::Percent(_) => 2,
                Expr::FuncCall { name, args, .. } if OF_NUMBERS.contains(&bare(name)) => args.len(),
                Expr::FuncCall { name, .. } if bare(name) == "TEXT" => 1,
                _ => 0,
            };
            let mut read = expr.clone();
            let written = |part: &Expr| cells.text(part).filter(|text| separated(text)).and_then(|_| call("VALUE", std::slice::from_ref(part), cells));
            children(&mut read).into_iter().take(numbers).for_each(|part| replace(part, written));
            let form = match expr {
                _ if read != *expr => Some(read),
                Expr::Binary { op, lhs, rhs } => comparison(*op, lhs, rhs, cells),
                Expr::FuncCall { name, args, .. } => call(bare(name), args, cells),
                _ => None,
            };
            form.filter(|form| form.to_formula().len() <= LONGEST)
        })
    });
}

/// `SUM(CHOOSE(n,A1:A9,B1:B9))` as `CHOOSE(n,SUM(A1:A9),SUM(B1:B9))`: the engine's `CHOOSE` gives one cell, not a range.
fn choice_outside(expr: &Expr, cells: &Cells) -> Option<Expr> {
    match expr {
        Expr::FuncCall { name, .. } if !["CHOOSE", "IF", "IFERROR"].contains(&bare(name)) => {}
        Expr::Binary { .. } => {}
        _ => return None,
    }
    let mut outer = expr.clone();
    let at = children(&mut outer).iter().position(|child| chooses_range(child, cells))?;
    let Expr::FuncCall { name, mut args, .. } = children(&mut outer)[at].clone() else { return None };
    if bare(&name) == "IF" && args.len() == 2 {
        args.push(Expr::Bool(false));
    }
    // Several of them multiply the text.
    if args.len() * expr.to_formula().len() > LONGEST {
        return None;
    }
    for choice in &mut args[1..] {
        let mut inner = outer.clone();
        *children(&mut inner)[at] = choice.clone();
        replace(&mut inner, |expr| choice_outside(expr, cells));
        *choice = inner;
    }
    Some(Expr::func_call(name, args))
}

/// A `CHOOSE` among ranges, or an `IF` with one in it.
fn chooses_range(expr: &Expr, cells: &Cells) -> bool {
    let Expr::FuncCall { name, args, .. } = expr else { return false };
    match (bare(name), &args[..]) {
        ("CHOOSE", [at, choices @ ..]) => !matches!(at, Expr::ArrayLiteral { .. }) && choices.iter().any(|choice| reference(choice) || chooses_range(choice, cells)),
        ("IF", [test, choices @ ..]) => !cells.several(test) && choices.iter().any(|choice| chooses_range(choice, cells)),
        _ => false,
    }
}

/// Excel gives 0 for a formula that ends by subtracting nearly the same amount, such as `1.333+1.225-1.333-1.225`.
fn ending_at_zero(expr: &Expr) -> Option<Expr> {
    let Expr::Binary { op: BinaryOp::Add | BinaryOp::Sub, rhs, .. } = expr else { return None };
    form("IF(ABS(ALL)<ABS(LAST)*1.8E-15,0,ALL)", &[("ALL", expr), ("LAST", rhs)])
}

/// Excel compares the first 15 digits of two numbers, the ones it writes when a number becomes a text. The engine compares
/// them all, so a check that two sums agree can fail on the last one.
fn comparison(op: BinaryOp, lhs: &Expr, rhs: &Expr, cells: &Cells) -> Option<Expr> {
    let op = match op {
        BinaryOp::Eq => "=",
        BinaryOp::Ne => "<>",
        BinaryOp::Lt => "<",
        BinaryOp::Le => "<=",
        BinaryOp::Gt => ">",
        BinaryOp::Ge => ">=",
        _ => return None,
    };
    // The engine has a fast way to look a cell up in a whole range, which takes no calculated key.
    let labels = [lhs, rhs].iter().any(|side| matches!(side, Expr::Range { .. } | Expr::ColumnRange { .. }));
    let exact = |side: &Expr| matches!(side, Expr::Number(_)) || cells.short(side, labels);
    // Rounding to 15 digits makes no number 0.
    if [lhs, rhs].iter().any(|side| matches!(side, Expr::Text(_) | Expr::Bool(_)) || zero(side)) || (exact(lhs) && exact(rhs)) {
        return None;
    }
    let sides = [("LHS", lhs), ("RHS", rhs)];
    let [left, right] = sides.map(|(name, side)| if exact(side) { name.into() } else { format!("VALUE({name}&\"\")") });
    let unsure: Vec<_> = sides.iter().filter(|(_, side)| !exact(side) && !calculates(side)).map(|(name, _)| format!("ISNUMBER({name})")).collect();
    let rounded = format!("{left}{op}{right}");
    form(&if unsure.is_empty() { rounded } else { format!("IF({},{rounded},LHS{op}RHS)", unsure.join("*")) }, &sides)
}

fn call(function: &str, args: &[Expr], cells: &Cells) -> Option<Expr> {
    match (function, args) {
        // An argument left empty counts as 0.
        ("AND" | "AVERAGE" | "COUNT" | "COUNTA" | "MAX" | "MEDIAN" | "MIN" | "PRODUCT", args) if args.iter().any(empty) => {
            Some(Expr::func_call(function, args.iter().map(|argument| if empty(argument) { Expr::Number(0.0) } else { argument.clone() }).collect()))
        }
        // 0 or nothing means the whole row or column. Of a single one, the engine wants its number.
        ("INDEX", [table, row, column]) if reference(table) && zero(row) && !zero(column) => {
            form("INDEX(CELLS,IF(ROWS(CELLS)=1,1,0),AT)", &[("CELLS", table), ("AT", column)])
        }
        ("INDEX", [table, row, column]) if reference(table) && zero(column) && !zero(row) => {
            form("INDEX(CELLS,AT,IF(COLUMNS(CELLS)=1,1,0))", &[("CELLS", table), ("AT", row)])
        }
        ("MATCH", [key, table, mode]) if reference(table) && zero(mode) => wildcards(key, "FOUND", "MATCH(KEY,CELLS,0)", &[("CELLS", table)]),
        // The cells of a calculated column have no rows of their own.
        ("MATCH", [key, table, mode]) if zero(mode) && cells.shape(table).is_some_and(|(rows, columns)| rows > 1 && columns == 1) => {
            let found = FOUND.replace(PLACES, "ROW(XFD1:INDEX(XFD1:XFD1048576,ROWS(CELLS)))");
            wildcards(key, &found, "MATCH(KEY,CELLS,0)", &[("CELLS", table)])
        }
        ("VLOOKUP", [key, table, at, mode]) if reference(table) && zero(mode) => {
            wildcards(key, "INDEX(TABLE,FOUND,AT)", "VLOOKUP(KEY,TABLE,AT,FALSE)", &[("CELLS", &form("INDEX(TABLE,0,1)", &[("TABLE", table)])?), ("TABLE", table), ("AT", at)])
        }
        ("HLOOKUP", [key, table, at, mode]) if reference(table) && zero(mode) => {
            wildcards(key, "INDEX(TABLE,AT,FOUND)", "HLOOKUP(KEY,TABLE,AT,FALSE)", &[("CELLS", &form("INDEX(TABLE,1,0)", &[("TABLE", table)])?), ("TABLE", table), ("AT", at)])
        }
        // A lookup to the left: VLOOKUP(key,CHOOSE({1,2},keys,values),2,0). Its table is written out already.
        ("VLOOKUP", [key, Expr::FuncCall { name, args, .. }, at, mode @ ..]) if bare(name) == "HSTACK" => {
            let columns = args.iter().flat_map(|arg| (1..=cells.width(arg)).map(|at| cells.column(arg, at))).collect::<Option<Vec<_>>>()?;
            let look = vec![key.clone(), columns.first()?.clone(), mode.first().map_or(Expr::Number(1.0), Expr::clone)];
            let found = call("MATCH", &look, cells).unwrap_or_else(|| Expr::func_call("MATCH", look));
            let values = columns.into_iter().map(|column| Expr::func_call("INDEX", vec![column, found.clone()]));
            Some(Expr::func_call("CHOOSE", std::iter::once(at.clone()).chain(values).collect()))
        }
        ("CHOOSE" | "IF", [Expr::ArrayLiteral { cols, values }, choices @ ..]) => beside(function, *cols, values, choices, cells).or_else(|| {
            let names = (0..choices.len()).map(|at| format!("x_{at}")).collect::<Vec<_>>().join(",");
            let pick = form(&format!("LAMBDA(pick,{names},{function}(pick,{names}))"), &[])?;
            Some(Expr::func_call("MAP", [args, &[pick]].concat()))
        }),
        ("XMATCH", [key, table, mode, search @ ..]) if reference(table) && number(mode) == Some(2.0) => {
            let form_text = format!("IF(ISNUMBER(KEY),XMATCH(KEY,CELLS,0,SEARCH),{})", FOUND.replace(",,2)", ",,2,SEARCH)"));
            form(&form_text, &[("KEY", key), ("CELLS", table), ("SEARCH", search.first().unwrap_or(&Expr::Number(1.0)))])
        }
        // The engine reads the match and search mode, and a fourth argument left empty, only for calculated cells.
        ("XLOOKUP", [key, table, values, missing, modes @ ..]) if reference(table) && (empty(missing) || !modes.is_empty()) => {
            let search = modes.get(1).cloned().unwrap_or(Expr::Number(1.0));
            let mode = modes.first().filter(|mode| !empty(mode)).cloned().unwrap_or(Expr::Number(0.0));
            let parts = [("KEY", key), ("CELLS", table), ("VALUES", values), ("MISSING", missing), ("MODE", &mode), ("SEARCH", &search)];
            let plain = "XLOOKUP(KEY,IF(ISBLANK(CELLS),\"\",CELLS),VALUES,MISSING,MODE,SEARCH)";
            let texts = "XLOOKUP(\"x\"&KEY,IF(ISTEXT(CELLS),\"x\"&CELLS,\"\"),VALUES,MISSING,2,SEARCH)";
            let wild = number(&mode) == Some(2.0);
            form(&if wild { format!("IF(ISNUMBER(KEY),{},{texts})", plain.replace("MODE", "0")) } else { plain.into() }, &parts)
        }
        // The engine sorts rows only.
        ("SORTBY", [_, Expr::Range { range, .. }, ..]) if range.start.row == range.end.row && range.start.col != range.end.col => {
            let turn = |arg: &Expr| Expr::func_call("TRANSPOSE", vec![arg.clone()]);
            let turned = args.iter().enumerate().map(|(i, arg)| if i == 0 || i % 2 == 1 { turn(arg) } else { arg.clone() });
            Some(turn(&Expr::func_call("SORTBY", turned.collect())))
        }
        ("TEXT", [value, format]) if empty(format) => form("IF(ISTEXT(KEY),KEY,TEXT(KEY,\"\"))", &[("KEY", value)]),
        ("VALUE", [text]) => {
            let number = form("VALUE(SUBSTITUTE(SUBSTITUTE(KEY,\",\",\"\"),\"$\",\"\"))", &[("KEY", text)])?;
            // Its signs are in the right places if its whole part, written with them, is in the text.
            let whole = form("IF(ISNUMBER(FIND(\"$\",KEY)),\"$\",\"\")&TEXT(TRUNC(ABS(NUMBER)),IF(ISNUMBER(FIND(\",\",KEY)),\"#,##0\",\"0\"))", &[("KEY", text), ("NUMBER", &number)])?;
            form("IFERROR(VALUE(KEY),IF(ISNUMBER(FIND(WHOLE,KEY)),NUMBER,VALUE(KEY)))", &[("KEY", text), ("NUMBER", &number), ("WHOLE", &whole)])
        }
        ("SEARCH", [key, text, start @ ..]) => {
            let place = if args.iter().any(|arg| cells.several(arg)) { format!("MAP(KEY,WITHIN,FROM,LAMBDA(k,w,f,{}))", place("k", "w", "f")) } else { place("KEY", "WITHIN", "FROM") };
            wildcards(key, &place, "SEARCH(KEY,WITHIN,FROM)", &[("WITHIN", text), ("FROM", start.first().unwrap_or(&Expr::Number(1.0)))])
        }
        _ => None,
    }
}

/// The columns that `CHOOSE({1,2},A1:A9,B1:B9)` or `IF({1,0},A1:A9,B1:B9)` puts side by side. Any other shape has to be picked
/// cell by cell, and so does a single cell next to a column, because it counts for each row.
fn beside(function: &str, cols: usize, values: &[Expr], choices: &[Expr], cells: &Cells) -> Option<Expr> {
    let shapes: Vec<_> = choices.iter().filter_map(|choice| cells.shape(choice)).collect();
    let fits = |&(rows, columns): &(u32, u32)| (columns == 1 || columns as usize == cols) && (rows > 1) == (shapes[0].0 > 1);
    if cols != values.len() || !shapes.iter().all(fits) {
        return None;
    }
    let picked = values.iter().zip(1..).map(|(value, at)| {
        let value = number(value)?;
        // Of several columns, the second place takes the second.
        cells.column(choices.get(if function == "IF" { usize::from(value == 0.0) } else { (value as usize).checked_sub(1)? })?, at)
    });
    Some(Expr::func_call("HSTACK", picked.collect::<Option<_>>()?))
}

/// The place of a text with `*`, `?` or `~` in it among `CELLS`, of which only texts count. The engine reads those signs
/// only in this lookup.
const FOUND: &str = "XLOOKUP(\"x\"&KEY,IF(ISTEXT(CELLS),\"x\"&CELLS,\"\"),ROW(CELLS)-MIN(ROW(CELLS))+COLUMN(CELLS)-MIN(COLUMN(CELLS))+1,,2)";
const PLACES: &str = "ROW(CELLS)-MIN(ROW(CELLS))+COLUMN(CELLS)-MIN(COLUMN(CELLS))+1";

/// Where a text with such a sign begins in `text`: it is looked for among what follows from each character on. The rows of the
/// last column number the characters, because `SEQUENCE` is only for arrays.
fn place(key: &str, text: &str, from: &str) -> String {
    let count = format!("ROW(XFD1:INDEX(XFD1:XFD32768,LEN({text})+1))");
    format!("IF(SEARCH(\"\",{text},{from}),XLOOKUP(\"x\"&{key}&\"*\",IF({count}<{from},\"\",\"x\"&MID({text},{count},LEN({text}))),{count},VALUE(\"x\"),2))")
}

/// `with` for a key that holds such a sign, and `without` for any other.
fn wildcards(key: &Expr, with: &str, without: &str, parts: &[(&str, &Expr)]) -> Option<Expr> {
    let with = with.replace("FOUND", FOUND);
    let text = match key {
        Expr::Text(text) if text.contains(['*', '?', '~']) => with,
        Expr::Text(_) | Expr::Number(_) | Expr::Bool(_) => return None,
        _ => format!("IF(SUMPRODUCT(--ISNUMBER(FIND({{\"*\",\"?\",\"~\"}},KEY)))>0,{with},{without})"),
    };
    form(&text, &[parts, &[("KEY", key)]].concat())
}

/// A number such as `$1,520.50`, which Excel calculates with though it is a text.
fn separated(text: &str) -> bool {
    let groups = text.split('.').next().unwrap_or(text).split(',').skip(1);
    text.contains([',', '$']) && text.replace([',', '$'], "").trim().parse::<f64>().is_ok() && groups.into_iter().all(|group| group.trim_end().len() == 3)
}

/// `pattern` with each name in it replaced by its part.
fn form(pattern: &str, parts: &[(&str, &Expr)]) -> Option<Expr> {
    let mut expr = parse_formula(pattern).ok()?;
    visit(&mut expr, &mut |expr| {
        replace(expr, |expr| {
            let Expr::Name { scope: None, name } = expr else { return None };
            parts.iter().find(|(key, _)| key == name).map(|(_, part)| (*part).clone())
        })
    });
    Some(expr)
}

/// Runs `act` on every part of `expr`, the innermost first.
fn visit(expr: &mut Expr, act: &mut dyn FnMut(&mut Expr)) {
    children(expr).into_iter().for_each(|child| visit(child, act));
    act(expr);
}

fn children(expr: &mut Expr) -> Vec<&mut Expr> {
    match expr {
        Expr::FuncCall { args, .. } => args.iter_mut().collect(),
        Expr::Unary { expr, .. } | Expr::Percent(expr) => vec![expr],
        Expr::Binary { lhs: a, rhs: b, .. } | Expr::RangeJoin { start: a, end: b } => vec![a, b],
        _ => vec![],
    }
}

fn replace(expr: &mut Expr, with: impl Fn(&Expr) -> Option<Expr>) {
    if let Some(new) = with(expr) {
        *expr = new;
    }
}

/// The name without the prefix that Excel saves for a newer function.
fn bare(name: &str) -> &str {
    let name = name.trim_start_matches("_xlfn.").trim_start_matches("_XLFN.");
    name.trim_start_matches("_xlws.").trim_start_matches("_XLWS.")
}

fn empty(expr: &Expr) -> bool {
    matches!(expr, Expr::Literal(CellValue::Empty))
}

fn number(expr: &Expr) -> Option<f64> {
    if let Expr::Number(number) = expr { Some(*number) } else { None }
}

fn zero(expr: &Expr) -> bool {
    empty(expr) || *expr == Expr::Bool(false) || number(expr) == Some(0.0)
}

/// Cells, possibly more than one.
fn reference(expr: &Expr) -> bool {
    match expr {
        Expr::Range { .. } | Expr::ColumnRange { .. } | Expr::RowRange { .. } | Expr::RangeJoin { .. } | Expr::TableRef { .. } | Expr::Name { .. } => true,
        Expr::FuncCall { name, .. } => ["INDEX", "INDIRECT", "OFFSET"].contains(&bare(name)),
        _ => false,
    }
}

/// Always gives a number or an error, so it needs no test for a text or an empty cell.
fn calculates(expr: &Expr) -> bool {
    match expr {
        Expr::Number(_) | Expr::Unary { op: UnaryOp::Neg, .. } | Expr::Percent(_) => true,
        Expr::Binary { op, .. } => matches!(op, BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Div | BinaryOp::Pow),
        Expr::FuncCall { name, .. } => {
            ["ABS", "AVERAGE", "COUNT", "COUNTA", "COUNTIF", "COUNTIFS", "MAX", "MIN", "ROUND", "SUM", "SUMIF", "SUMIFS", "SUMPRODUCT"].contains(&name.as_str())
        }
        _ => false,
    }
}
