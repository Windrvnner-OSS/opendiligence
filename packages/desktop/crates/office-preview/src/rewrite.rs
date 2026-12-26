//! The engine reads some formulas differently from Excel, mostly without an error. Each is written here in a form that both
//! read the same. Only the engine sees that form: the app shows the formula from the file.
//!
//! With a function inside that the engine only has for arrays, such as `MAP`, it no longer reads a whole row as its cell in
//! the formula's own column. So `own_cells` does that before such a form is used.
use std::cell::{self, RefCell};
use std::collections::{BTreeSet, HashMap};
use std::ops::RangeInclusive;

use betteroffice_xlsx::{Cell, CellRange, CellRef, CellValue, DefinedName, ErrorValue, Sheet, SheetId, WorkbookModel};
use xlsx_calc::{BinaryOp, Expr, TableBand, UnaryOp, parse_formula};

/// Stands for an argument left empty, which the printer would write as an empty text. No file can have this character.
const LEFT_EMPTY: &str = "\u{1}";
/// Begins the names that stand for one value of a list. No name in a workbook can have a `$`.
const ONE: &str = "_one$";
/// A form can repeat its parts, so a long formula could grow without end. Past this it shows `TOO_LONG`, an error, because
/// the engine would read the formula from the file differently without a word.
const LONGEST: usize = 32_768;
const TOO_LONG: &str = "VALUE(\"too long\")";
/// Functions that calculate with each argument as a number, even one that is a text such as `1,520`.
const OF_NUMBERS: [&str; 21] = [
    "ABS", "CEILING", "EVEN", "EXP", "FLOOR", "FV", "INT", "LN", "LOG", "LOG10", "MOD", "MROUND", "ODD", "PMT", "POWER", "PV", "ROUND", "ROUNDDOWN", "ROUNDUP", "SQRT", "TRUNC",
];
/// Functions that give one result for all they get.
const OF_ALL: [&str; 87] = [
    "AND", "AREAS", "ARRAYTOTEXT", "AVEDEV", "AVERAGE", "AVERAGEA", "CHISQ.TEST", "CHITEST", "COLUMNS", "CONCAT", "CORREL", "COUNT", "COUNTA", "COUNTBLANK", "COVAR", "COVARIANCE.P", "COVARIANCE.S",
    "DAVERAGE", "DCOUNT", "DCOUNTA", "DEVSQ", "DGET", "DMAX", "DMIN", "DPRODUCT", "DSTDEV", "DSTDEVP", "DSUM", "DVAR", "DVARP", "F.TEST", "FORMULATEXT", "FTEST", "GCD", "GEOMEAN", "HARMEAN",
    "IMPRODUCT", "IMSUM", "INTERCEPT", "ISFORMULA", "ISOMITTED", "ISREF", "KURT", "LCM", "MAX", "MAXA", "MDETERM", "MEDIAN", "MIN", "MINA", "MODE", "MODE.SNGL", "MULTINOMIAL", "OR", "PEARSON",
    "PERCENTOF", "PHONETIC", "PRODUCT", "ROWS", "RSQ", "SHEET", "SHEETS", "SKEW", "SKEW.P", "SLOPE", "STDEV", "STDEV.P", "STDEV.S", "STDEVA", "STDEVP", "STDEVPA", "STEYX", "SUM", "SUMPRODUCT",
    "SUMSQ", "SUMX2MY2", "SUMX2PY2", "SUMXMY2", "TEXTJOIN", "TYPE", "VAR", "VAR.P", "VAR.S", "VARA", "VARP", "VARPA", "XOR",
];
/// Functions that read whole ranges or lists and can give one, too.
const OF_LISTS: [&str; 41] = [
    "ANCHORARRAY", "BYCOL", "BYROW", "CHOOSECOLS", "CHOOSEROWS", "COLUMN", "DROP", "EXPAND", "FILTER", "FREQUENCY", "GROWTH", "HSTACK", "LAMBDA", "LET", "LINEST", "LOGEST", "MAKEARRAY", "MAP",
    "MINVERSE", "MMULT", "MODE.MULT", "MUNIT", "N", "RANDARRAY", "REDUCE", "ROW", "SCAN", "SEQUENCE", "SORT", "SORTBY", "T", "TAKE", "TEXTSPLIT", "TOCOL", "TOROW", "TRANSPOSE", "TREND", "UNIQUE",
    "VSTACK", "WRAPCOLS", "WRAPROWS",
];
/// Those of which the engine reads every cell of a range, but only the first value of a calculated list.
const OF_RANGES: [&str; 8] = ["AND", "COLUMNS", "CONCAT", "COUNTA", "OR", "ROWS", "TEXTJOIN", "XOR"];
/// Functions that the engine only has for cells, not for the values that `IF` gives.
const OF_CELLS: [&str; 22] = [
    "AVERAGEIF", "AVERAGEIFS", "COLUMN", "COUNTBLANK", "COUNTIF", "COUNTIFS", "HLOOKUP", "INDEX", "LOOKUP", "MATCH", "MAXIFS", "MINIFS", "OFFSET", "RANK", "RANK.AVG", "RANK.EQ", "ROW", "SUMIF", "SUMIFS", "VLOOKUP",
    "XLOOKUP", "XMATCH",
];

/// Each formula in `book` that the engine reads differently from Excel, written for the engine. Lists are compared to 15 digits
/// only with `digits`, because that makes a formula read many more cells.
pub(crate) fn rewritten(book: &WorkbookModel, digits: bool) -> Vec<(SheetId, CellRef, String)> {
    let sheets = || (0..).map(SheetId).zip(&book.sheets);
    let long: Vec<_> = sheets().map(|(_, sheet)| long_numbers(sheet)).collect();
    let names = RefCell::default();
    let formulas = sheets().flat_map(|(id, sheet)| sheet.iter_cells().filter_map(move |(at, cell)| Some((id, at, cell.formula.as_deref()?))));
    let written = formulas.filter_map(|(sheet, at, formula)| {
        let own = book.sheets[sheet.0 as usize].array_formula(at).is_none().then_some(at);
        Some((sheet, at, for_engine(formula, &Cells { book, digits, long: &long, names: &names, sheet, own, arrays: cell::Cell::default(), too_long: cell::Cell::default() })?))
    });
    written.collect()
}

/// What a formula on `sheet` finds in the workbook.
struct Cells<'a> {
    book: &'a WorkbookModel,
    digits: bool,
    long: &'a [BTreeSet<(u32, u32)>],
    names: &'a RefCell<HashMap<(SheetId, String), Option<Expr>>>,
    sheet: SheetId,
    /// The formula's cell, unless Excel calculates it as an array.
    own: Option<CellRef>,
    /// A form of this formula has a function that is only for arrays, or reads each value of a list.
    arrays: cell::Cell<bool>,
    /// A form of this formula got longer than `LONGEST`, or none does what Excel does.
    too_long: cell::Cell<bool>,
}

impl Cells<'_> {
    fn sheet(&self, name: &Option<String>) -> Option<SheetId> {
        name.as_ref().map_or(Some(self.sheet), |name| Some(self.book.sheet_by_name(name)?.0))
    }

    fn defined(&self, expr: &Expr) -> Option<&DefinedName> {
        let Expr::Name { scope, name } = expr else { return None };
        self.book.defined_name(self.sheet(scope)?, name)
    }

    /// What a defined name stands for, on any sheet: other names in it belong to its own sheet or the workbook.
    fn meaning(&self, expr: &Expr) -> Option<Expr> {
        let defined = self.defined(expr)?;
        let mut formula = parse_formula(&defined.formula).ok()?;
        visit(&mut formula, &mut |expr| {
            replace(expr, |expr| {
                let Expr::Name { scope: None, name } = expr else { return None };
                let home = defined.local_sheet.or_else(|| self.without(name))?;
                self.book.defined_name(home, name)?;
                Some(Expr::Name { scope: Some(self.book.sheets.get(home.0 as usize)?.name.clone()), name: name.clone() })
            })
        });
        Some(formula)
    }

    /// If sheets have a `name` of their own, one that has none, from where it is the one of the workbook.
    fn without(&self, name: &str) -> Option<SheetId> {
        let own: Vec<_> = self.book.defined_names.iter().filter(|defined| defined.name.eq_ignore_ascii_case(name)).filter_map(|defined| defined.local_sheet).collect();
        (0..self.book.sheets.len() as u32).map(SheetId).find(|sheet| !own.is_empty() && !own.contains(sheet))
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
        // The engine looks for the names in one of the workbook on the sheet of the cell.
        let misplaced = self.defined(expr).is_some_and(|defined| defined.local_sheet.is_none() && parse_formula(&defined.formula).is_ok_and(|read| read != before));
        let found = (misplaced || after != before).then_some(formula);
        self.names.borrow_mut().insert(key, found.clone());
        found
    }

    /// The one cell of a whole row or column that a formula in `at` reads.
    fn own_cell(&self, expr: &Expr, at: CellRef) -> Option<Expr> {
        let (sheet, rows, columns) = match self.meaning(expr).as_ref().unwrap_or(expr) {
            Expr::Range { sheet, range: CellRange { start, end } } => (sheet.clone(), start.row..=end.row, start.col..=end.col),
            Expr::ColumnRange { sheet, range } => (sheet.clone(), 0..=u32::MAX, range.start..=range.end),
            Expr::RowRange { sheet, range } => (sheet.clone(), range.start..=range.end, 0..=u32::MAX),
            // `ROW(A2:A9)` where one value is read is the first of them.
            Expr::FuncCall { name, args, .. } if ["COLUMN", "ROW"].contains(&bare(name)) && args.iter().any(|arg| self.several(arg)) => return Some(Expr::func_call("MIN", vec![expr.clone()])),
            Expr::FuncCall { name, args, .. } if args.iter().enumerate().any(|(place, arg)| each(bare(name), place, args) == Some(true) && self.several(arg)) => return None,
            // Which cells it is shows only when it is calculated.
            _ if reference(expr) && self.several(expr) => {
                let own = [at.row, at.col].map(|at| Expr::Number(f64::from(at) + 1.0));
                return form("INDEX(CELLS,IF(ROWS(CELLS)=1,1,MATCH(OWNROW,ROW(CELLS),0)),IF(COLUMNS(CELLS)=1,1,MATCH(OWNCOLUMN,COLUMN(CELLS),0)))", &[("CELLS", expr), ("OWNROW", &own[0]), ("OWNCOLUMN", &own[1])]);
            }
            _ => return None,
        };
        let line = |lines: RangeInclusive<u32>, own: u32| if lines.start() == lines.end() { Some(*lines.start()) } else { lines.contains(&own).then_some(own) };
        let cell = line(rows, at.row).zip(line(columns, at.col));
        Some(cell.map_or(Expr::Error(ErrorValue::Value), |(row, column)| Expr::Ref { sheet, cell: CellRef::new(row, column) }))
    }

    /// No form does what Excel does, so the formula has to show an error.
    fn unknown(&self) -> Option<Expr> {
        self.arrays.set(true);
        self.too_long.set(true);
        None
    }

    /// `form`, unless one got too long.
    fn within(&self, form: Expr) -> Option<Expr> {
        self.too_long.set(self.too_long.get() || form.to_formula().len() > LONGEST);
        (!self.too_long.get()).then_some(form)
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
            Expr::Name { name, .. } if name.starts_with(ONE) => false,
            // One that uses other names could lead back to itself.
            Expr::Name { .. } => self.meaning(expr).is_none_or(|mut meaning| {
                let mut nested = false;
                visit(&mut meaning, &mut |part| nested |= matches!(part, Expr::Name { .. }));
                nested || self.several(&meaning)
            }),
            Expr::TableRef { spec, .. } => spec.bands != [TableBand::ThisRow] || spec.last_column.is_some(),
            Expr::FuncCall { name, .. } if ["ANCHORARRAY", "RANDARRAY", "SEQUENCE", "TEXTSPLIT"].contains(&bare(name)) => true,
            // A place in a table is one cell, unless it names a whole row or column.
            Expr::FuncCall { name, args, .. } if bare(name) == "INDEX" && args.len() > 1 => {
                let line = args.len() == 2 && self.shape(&args[0]).is_none_or(|(rows, columns)| rows > 1 && columns > 1);
                line || args[1..].iter().any(|place| zero(place) || self.several(place))
            }
            Expr::FuncCall { name, args, .. } if bare(name) == "OFFSET" && args.len() < 4 => args.iter().any(|arg| self.several(arg)),
            _ => reference(expr) || self.counted(expr).iter().any(|part| self.several(part)),
        }
    }

    /// The parts that give it a result for each value of a list in them.
    fn counted<'b>(&self, expr: &'b Expr) -> Vec<&'b Expr> {
        match expr {
            Expr::FuncCall { name, args, .. } => {
                let line = bare(name) == "XLOOKUP" && args.get(2).and_then(|values| self.shape(values)).is_some_and(|(rows, columns)| rows == 1 || columns == 1);
                args.iter().enumerate().filter(|(place, _)| each(bare(name), *place, args) != Some(false) && !(line && *place == 2)).map(|(_, arg)| arg).collect()
            }
            Expr::Unary { expr, .. } | Expr::Percent(expr) => vec![expr],
            Expr::Binary { lhs: a, rhs: b, .. } | Expr::RangeJoin { start: a, end: b } => vec![a, b],
            _ => vec![],
        }
    }

    /// How many rows and columns it has, as far as the formula tells: those of what it is calculated from.
    fn shape(&self, expr: &Expr) -> Option<(u32, u32)> {
        match self.meaning(expr).as_ref().unwrap_or(expr) {
            expr if !self.several(expr) => Some((1, 1)),
            Expr::Name { .. } => None,
            Expr::Range { range: CellRange { start, end }, .. } => Some((end.row - start.row + 1, end.col - start.col + 1)),
            Expr::ColumnRange { range, .. } => Some((u32::MAX, range.end - range.start + 1)),
            Expr::ArrayLiteral { cols, values } => Some(((values.len() / cols) as u32, *cols as u32)),
            Expr::FuncCall { name, args, .. } if bare(name) == "INDEX" && matches!(&args[..], [_, row, column] if zero(row) != zero(column)) => {
                self.shape(&args[0]).map(|(rows, columns)| if zero(&args[1]) { (rows, 1) } else { (1, columns) })
            }
            // One that leads to other cells tells nothing.
            Expr::FuncCall { .. } | Expr::TableRef { .. } if reference(expr) => None,
            expr => self.counted(expr).iter().try_fold((1, 1), |(rows, columns), part| {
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
    let mut before = parse_formula(formula).ok()?;
    // `A1:A1` is printed as `A1`.
    let single = |expr: &Expr| if let Expr::Range { sheet, range } = expr && range.start == range.end { Some(Expr::Ref { sheet: sheet.clone(), cell: range.start }) } else { None };
    visit(&mut before, &mut |expr| replace(expr, single));
    let mut after = before.clone();
    visit(&mut after, &mut |expr| replace(expr, |expr| cells.named(expr)));
    let mut single = after.clone();
    correct(&mut after, cells);
    if let Some(at) = cells.own && cells.arrays.get() {
        own_cells(&mut single, at, false, cells);
        cells.too_long.set(false);
        correct(&mut single, cells);
        after = single;
    }
    if cells.too_long.get() {
        return Some(TOO_LONG.into());
    }
    // Brackets around the whole formula turn this off in Excel.
    let inner = formula.trim().strip_prefix('(').and_then(|formula| formula.strip_suffix(')'));
    if matches!(before, Expr::Binary { .. }) && !inner.is_some_and(|inner| parse_formula(inner).is_ok_and(|read| read == before)) {
        replace(&mut after, |expr| ending_at_zero(expr, cells));
    }
    if after == before {
        return None;
    }
    let mut printed = after.clone();
    visit(&mut printed, &mut |expr| replace(expr, |expr| empty(expr).then(|| Expr::Name { scope: None, name: LEFT_EMPTY.into() })));
    let text = printed.to_formula().replace(LEFT_EMPTY, "");
    // The engine also refuses one with too many functions inside each other.
    let reads = parse_formula(&text).is_ok_and(|read| read == after);
    Some(if reads { text } else { TOO_LONG.into() })
}

/// `SEARCH("x",A:A)` in row 3 as `SEARCH("x",A3)`, but not where all the cells count (`whole`), such as in `SUM`.
fn own_cells(expr: &mut Expr, at: CellRef, whole: bool, cells: &Cells) {
    let (name, args) = if let Expr::FuncCall { name, args, .. } = &*expr { (bare(name).to_owned(), args.clone()) } else { (String::new(), vec![]) };
    let joined = matches!(expr, Expr::RangeJoin { .. });
    for (place, part) in children(expr).into_iter().enumerate() {
        match &name[..] {
            "" => own_cells(part, at, joined, cells),
            // These give the cells themselves.
            "CHOOSE" | "IF" if place > 0 => own_cells(part, at, whole, cells),
            "N" | "T" => own_cells(part, at, true, cells),
            name if OF_RANGES.contains(&name) => own_cells(part, at, true, cells),
            name if each(name, place, &args) == Some(true) => own_cells(part, at, false, cells),
            // Which cells it leads to doesn't depend on the function around it, unless that works on arrays.
            name if name != "SUMPRODUCT" && matches!(part, Expr::FuncCall { name, .. } if ["INDEX", "INDIRECT", "OFFSET"].contains(&bare(name))) => own_cells(part, at, true, cells),
            _ => {}
        }
    }
    if !whole {
        replace(expr, |expr| cells.own_cell(expr, at));
    }
}

/// Whether a function gives a result for each value of a list in this place, as `ROUND` does, or one for all of them, as `SUM`
/// does. Excel reads a whole row there as its cell in the formula's own column. `None` for one that can give a list itself.
/// Those that aren't named here take one value in each place.
fn each(function: &str, place: usize, args: &[Expr]) -> Option<bool> {
    Some(match function {
        "HLOOKUP" | "VLOOKUP" => place != 1,
        "CELL" | "FORECAST" | "FORECAST.LINEAR" | "FVSCHEDULE" | "LOOKUP" | "MATCH" | "NPV" | "RANK" | "RANK.AVG" | "RANK.EQ" | "SUBTOTAL" | "XMATCH" | "XNPV" => place == 0,
        "XLOOKUP" if place != 2 => place == 0,
        "INDEX" | "IRR" | "LARGE" | "MIRR" | "OFFSET" | "PERCENTILE" | "PERCENTILE.EXC" | "PERCENTILE.INC" | "PERCENTRANK" | "PERCENTRANK.EXC" | "PERCENTRANK.INC" | "QUARTILE" | "QUARTILE.EXC" | "QUARTILE.INC"
        | "SMALL" | "TRIMMEAN" | "Z.TEST" | "ZTEST" => place > 0,
        "PROB" | "T.TEST" | "TTEST" | "XIRR" => place > 1,
        "AGGREGATE" => place < 2 || place == 3 && args.first().and_then(number).is_some_and(|function| function > 13.0),
        "AVERAGEIF" | "COUNTIF" | "SUMIF" => place == 1,
        "COUNTIFS" => place % 2 == 1,
        "AVERAGEIFS" | "MAXIFS" | "MINIFS" | "SUMIFS" => place > 0 && place % 2 == 0,
        "NETWORKDAYS" | "WORKDAY" => place < 2,
        "NETWORKDAYS.INTL" | "SERIESSUM" | "WORKDAY.INTL" => place < 3,
        name if OF_ALL.contains(&name) => false,
        name if name == "XLOOKUP" || OF_LISTS.contains(&name) => return None,
        _ => true,
    })
}

/// `PMT(A1,{10,30},A2)` as `MAP({10,30},LAMBDA(_one$0,PMT(A1,_one$0,A2)))`, for the places where the engine only reads the first
/// value of a list. A list in `OFFSET` or `INDIRECT` gives several ranges, which only some functions take one by one.
fn one_by_one(function: &str, args: &[Expr], cells: &Cells) -> Option<Expr> {
    let first_only = |place: usize| match function {
        "ADDRESS" | "AGGREGATE" | "CONVERT" | "DATEVALUE" | "DAYS" | "FV" | "HYPERLINK" | "INDEX" | "LOOKUP" | "NETWORKDAYS" | "NETWORKDAYS.INTL" | "NORM.DIST" | "NORMDIST" | "NPER" | "NPV" | "PMT" | "PV"
        | "RANDBETWEEN" | "SERIESSUM" | "SUBTOTAL" | "SWITCH" | "TIMEVALUE" | "TRIMMEAN" | "WORKDAY" | "WORKDAY.INTL" | "YEARFRAC" => true,
        "HLOOKUP" | "VLOOKUP" => place > 1 || args.get(1).is_some_and(|table| !reference(table)),
        "AVERAGEIFS" | "COUNTIFS" | "MAXIFS" | "MINIFS" | "SUMIFS" => place > 9,
        _ => false,
    };
    let ranges = ["AVERAGEIF", "AVERAGEIFS", "COUNTBLANK", "COUNTIF", "COUNTIFS", "MAXIFS", "MINIFS", "N", "SUBTOTAL", "SUMIF", "SUMIFS", "T"].contains(&function);
    let (mut one, mut lists, mut needed) = (args.to_vec(), vec![], false);
    for (place, arg) in one.iter_mut().enumerate() {
        let (inside, several) = match arg {
            Expr::FuncCall { name, args, .. } if ranges && ["INDIRECT", "OFFSET"].contains(&bare(name)) => {
                let from = usize::from(bare(name) == "OFFSET");
                (true, args.iter_mut().skip(from).collect())
            }
            arg if each(function, place, args) == Some(true) => (false, vec![arg]),
            _ => continue,
        };
        for list in several.into_iter().filter(|list| cells.several(list)) {
            needed |= inside || first_only(place);
            let name = Expr::Name { scope: None, name: format!("{ONE}{}", lists.len()) };
            lists.push((std::mem::replace(list, name.clone()), name));
        }
    }
    if !needed {
        return None;
    }
    // Several whole rows or columns.
    if function == "INDEX" && one[1..].iter().any(zero) && cells.shape(&one[0]).is_none_or(|(rows, columns)| rows > 1 && columns > 1) {
        return cells.unknown();
    }
    cells.arrays.set(true);
    let (mut parts, mut names): (Vec<_>, Vec<_>) = lists.into_iter().unzip();
    names.push(call(function, &one, cells).unwrap_or_else(|| Expr::func_call(function, one)));
    parts.push(Expr::func_call("LAMBDA", names));
    Some(Expr::func_call("MAP", parts))
}

fn correct(formula: &mut Expr, cells: &Cells) {
    visit(formula, &mut |expr| {
        replace(expr, |expr| choice(expr, cells));
        replace(expr, |expr| choice_outside(expr, cells).map(|expr| choice(&expr, cells).unwrap_or(expr)));
    });
    visit(formula, &mut |expr| {
        replace(expr, |expr| {
            if cells.too_long.get() {
                return None;
            }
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
            form.and_then(|form| cells.within(choice(&form, cells).unwrap_or(form)))
        })
    });
    // Several ranges that no function took one by one.
    visit(formula, &mut |expr| {
        if let Expr::FuncCall { name, args, .. } = expr && ["INDIRECT", "OFFSET"].contains(&bare(name)) && args.iter().skip(usize::from(bare(name) == "OFFSET")).any(|place| cells.shape(place).is_some_and(|shape| shape != (1, 1))) {
            cells.unknown();
        }
    });
}

/// `CHOOSE(n,A1:A9,B1:B9)` as `IF(TRUNC(n)-1,IF(TRUNC(n)-2,CHOOSE(0,0),B1:B9),A1:A9)`. The engine's `CHOOSE` and `SWITCH`
/// read and give one value, its `IF` several.
fn choice(expr: &Expr, cells: &Cells) -> Option<Expr> {
    let Expr::FuncCall { name, args, .. } = expr else { return None };
    let [test, choices @ ..] = &args[..] else { return None };
    if !args.iter().any(|arg| cells.several(arg)) {
        return None;
    }
    // The engine's `IF` gives no more rows and columns than its test has, so the test gets those of each choice. The outer
    // `ISERROR` takes away the errors where one is smaller than another.
    let fits = |choice: &&Expr| matches!((cells.shape(test), cells.shape(choice)), (Some((rows, columns)), Some((least_rows, least_columns))) if least_rows <= rows && least_columns <= columns);
    let widened = || {
        let mut larger: Vec<_> = choices.iter().filter(|choice| cells.several(test) && cells.several(choice) && !fits(choice)).collect();
        larger.dedup_by_key(|choice| cells.shape(choice).ok_or(choice.to_formula()));
        let all = larger.into_iter().try_fold(test.clone(), |all, choice| form("ALL+ISERROR(CHOICE)", &[("ALL", &all), ("CHOICE", choice)]))?;
        if all == *test { Some(all) } else { form("TEST+0*ISERROR(ALL)", &[("TEST", test), ("ALL", &all)]) }
    };
    let form = match (bare(name), test) {
        ("CHOOSE" | "IF", Expr::ArrayLiteral { cols, values }) if choices.iter().any(|choice| cells.several(choice)) && let Some(columns) = beside(bare(name), *cols, values, choices, cells) => Some(columns),
        ("IF", _) => {
            let args = [&[widened()?], choices].concat();
            (args[0] != *test).then(|| Expr::func_call("IF", args))
        }
        ("CHOOSE", _) => {
            let at = widened()?;
            // A place that no choice has.
            let missing = Expr::func_call("CHOOSE", vec![Expr::Number(0.0), Expr::Number(0.0)]);
            choices.iter().enumerate().rev().try_fold(missing, |rest, (before, choice)| {
                form("IF(TRUNC(AT)-PLACE,REST,PICKED)", &[("AT", &at), ("PLACE", &Expr::Number((before + 1) as f64)), ("REST", &rest), ("PICKED", choice)])
            })
        }
        ("SWITCH", at) if !cells.several(at) => {
            let cases = choices.chunks_exact(2);
            let other = cases.remainder().first().cloned().unwrap_or(Expr::func_call("NA", vec![]));
            cases.rev().try_fold(other, |rest, case| form("IF(AT=KEY,PICKED,REST)", &[("AT", at), ("KEY", &case[0]), ("PICKED", &case[1]), ("REST", &rest)]))
        }
        _ => None,
    };
    cells.within(form?)
}

/// `INDEX(IF(n=1,A1:A9,B1:B9),2)` as `IF(n=1,INDEX(A1:A9,2),INDEX(B1:B9,2))`, for what the engine only does with cells.
fn choice_outside(expr: &Expr, cells: &Cells) -> Option<Expr> {
    let of_one = match expr {
        Expr::FuncCall { name, .. } if OF_CELLS.contains(&bare(name)) => ["COLUMN", "OFFSET", "ROW"].contains(&bare(name)),
        Expr::RangeJoin { .. } => true,
        _ => return None,
    };
    let mut outer = expr.clone();
    let at = children(&mut outer).iter().position(|child| chooses_cells(child, of_one, cells))?;
    let Expr::FuncCall { name, mut args, .. } = children(&mut outer)[at].clone() else { return None };
    if bare(&name) == "IF" && args.len() == 2 {
        args.push(Expr::Bool(false));
    }
    for choice in &mut args[1..] {
        let mut inner = outer.clone();
        *children(&mut inner)[at] = choice.clone();
        // `A1:B9` as the range that it is now.
        if matches!(inner, Expr::RangeJoin { .. }) {
            inner = parse_formula(&inner.to_formula()).ok()?;
        }
        replace(&mut inner, |expr| choice_outside(expr, cells));
        // Several of them multiply the text.
        *choice = cells.within(inner)?;
    }
    Some(Expr::func_call(name, args))
}

/// Picks one of its choices, and not just a value: a range, or also a single cell if that counts (`of_one`).
fn chooses_cells(expr: &Expr, of_one: bool, cells: &Cells) -> bool {
    let Expr::FuncCall { name, args, .. } = expr else { return false };
    let [test, choices @ ..] = &args[..] else { return false };
    let counts = |choice: &Expr| cells.several(choice) || of_one && matches!(choice, Expr::Ref { .. }) || chooses_cells(choice, of_one, cells);
    ["CHOOSE", "IF"].contains(&bare(name)) && !cells.several(test) && choices.iter().any(counts)
}

/// Excel gives 0 for a formula that ends by subtracting nearly the same amount, such as `1.333+1.225-1.333-1.225`.
fn ending_at_zero(expr: &Expr, cells: &Cells) -> Option<Expr> {
    let Expr::Binary { op: BinaryOp::Add | BinaryOp::Sub, rhs, .. } = expr else { return None };
    let (mut all, mut ranges) = (expr.clone(), false);
    visit(&mut all, &mut |part| ranges |= cells.several(part));
    if !ranges || cells.several(expr) {
        return form("IF(ABS(ALL)<ABS(LAST)*1.8E-15,0,ALL)", &[("ALL", expr), ("LAST", rhs)]);
    }
    // Reads each range once, because the engine limits how many cells a formula reads. `CHOOSE` keeps `LET` from reading them
    // as arrays.
    *children(&mut all)[1] = Expr::Name { scope: None, name: "_last".into() };
    form("LET(_last,CHOOSE(1,LAST),_all,CHOOSE(1,ALL),IF(ABS(_all)<ABS(_last)*1.8E-15,0,_all))", &[("ALL", &all), ("LAST", rhs)])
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
    if [lhs, rhs].iter().any(|side| matches!(side, Expr::Text(_) | Expr::Bool(_)) || zero(side) || !cells.digits && cells.several(side)) || (exact(lhs) && exact(rhs)) {
        return None;
    }
    let sides = [("LHS", lhs), ("RHS", rhs)];
    let [left, right] = sides.map(|(name, side)| if exact(side) { name.into() } else { format!("VALUE({name}&\"\")") });
    let unsure: Vec<_> = sides.iter().filter(|(_, side)| !exact(side) && !calculates(side)).map(|(name, _)| format!("ISNUMBER({name})")).collect();
    let rounded = format!("{left}{op}{right}");
    form(&if unsure.is_empty() { rounded } else { format!("IF({},{rounded},LHS{op}RHS)", unsure.join("*")) }, &sides)
}

fn call(function: &str, args: &[Expr], cells: &Cells) -> Option<Expr> {
    // The text itself that a key with such signs finds.
    let text = FOUND.replace(PLACES, "CELLS");
    if let Some(form) = one_by_one(function, args, cells) {
        return Some(form);
    }
    let list = |arg: &Expr| cells.several(arg) && !reference(arg);
    match (function, args) {
        ("AND" | "OR" | "XOR", args) if args.iter().any(list) => {
            cells.arrays.set(true);
            // They ignore texts and empty cells in a list or range, and give an error if nothing else is left.
            let used = "TOROW(LET(_list,LIST,IF(ISTEXT(_list)+ISBLANK(_list),\"\",SIGN(ABS(_list)))))";
            let read = args.iter().map(|arg| match arg {
                arg if empty(arg) => Some(Expr::Number(0.0)),
                arg if reference(arg) || cells.several(arg) => form(used, &[("LIST", arg)]),
                arg => form("--OR(VALUE)", &[("VALUE", arg)]),
            });
            let all = Expr::func_call("HSTACK", read.collect::<Option<_>>()?);
            let one = match function {
                "AND" => "SMALL(ALL,1)=1",
                "OR" => "LARGE(ALL,1)=1",
                // `LARGE` gives that error.
                _ => "LET(_all,ALL,ISODD(SUM(_all)+0*LARGE(_all,1)))",
            };
            form(one, &[("ALL", &all)])
        }
        ("CONCATENATE", [first, rest @ ..]) if args.iter().any(|arg| cells.several(arg)) => {
            rest.iter().try_fold(form("FIRST&\"\"", &[("FIRST", first)])?, |text, next| form("TEXT&NEXT", &[("TEXT", &text), ("NEXT", next)]))
        }
        // With `HSTACK`, the engine reads the whole list.
        ("COLUMNS" | "CONCAT" | "COUNTA" | "ROWS" | "TEXTJOIN", args) if args.iter().any(|arg| list(arg) && !stacked(arg)) => {
            cells.arrays.set(true);
            Some(Expr::func_call(function, args.iter().map(|arg| if list(arg) { Expr::func_call("HSTACK", vec![arg.clone()]) } else { arg.clone() }).collect()))
        }
        ("INDEX", [table, places @ ..]) if list(table) && !stacked(table) && !places.iter().any(zero) => {
            cells.arrays.set(true);
            Some(Expr::func_call("INDEX", [&[Expr::func_call("HSTACK", vec![table.clone()])], places].concat()))
        }
        // It isn't known which cell of a range `N` and `T` read in Excel, and the engine doesn't know the terms of a calculated
        // series.
        ("N" | "T", [range]) if reference(range) && cells.shape(range).is_some_and(|shape| shape != (1, 1)) => cells.unknown(),
        ("SERIESSUM", [_, _, _, factors]) if list(factors) => cells.unknown(),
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
            wildcards(key, &format!("VLOOKUP({text},TABLE,AT,FALSE)"), "VLOOKUP(KEY,TABLE,AT,FALSE)", &[("CELLS", &form("INDEX(TABLE,0,1)", &[("TABLE", table)])?), ("TABLE", table), ("AT", at)])
        }
        ("HLOOKUP", [key, table, at, mode]) if reference(table) && zero(mode) => {
            wildcards(key, &format!("HLOOKUP({text},TABLE,AT,FALSE)"), "HLOOKUP(KEY,TABLE,AT,FALSE)", &[("CELLS", &form("INDEX(TABLE,1,0)", &[("TABLE", table)])?), ("TABLE", table), ("AT", at)])
        }
        // A lookup to the left: VLOOKUP(key,CHOOSE({1,2},keys,values),2,0). Its table is written out already.
        ("VLOOKUP", [key, Expr::FuncCall { name, args, .. }, at, mode @ ..]) if bare(name) == "HSTACK" => {
            let columns = args.iter().flat_map(|arg| (1..=cells.width(arg)).map(|at| cells.column(arg, at))).collect::<Option<Vec<_>>>()?;
            let look = vec![key.clone(), columns.first()?.clone(), mode.first().map_or(Expr::Number(1.0), Expr::clone)];
            let found = call("MATCH", &look, cells).unwrap_or_else(|| Expr::func_call("MATCH", look));
            let values = columns.into_iter().map(|column| Expr::func_call("INDEX", vec![column, found.clone()]));
            Some(Expr::func_call("CHOOSE", std::iter::once(at.clone()).chain(values).collect()))
        }
        ("XMATCH", [key, table, mode, search @ ..]) if reference(table) && number(mode) == Some(2.0) => {
            let form_text = format!("IF(ISNUMBER(KEY),XMATCH(KEY,CELLS,0,SEARCH),{})", FOUND.replace(",,2)", ",,2,SEARCH)"));
            form(&form_text, &[("KEY", key), ("CELLS", table), ("SEARCH", search.first().unwrap_or(&Expr::Number(1.0)))])
        }
        // The engine reads the match and search mode, and a fourth argument left empty, only for calculated cells.
        ("XLOOKUP", [key, table, values, missing, modes @ ..]) if reference(table) && (empty(missing) || !modes.is_empty()) => {
            let search = modes.get(1).cloned().unwrap_or(Expr::Number(1.0));
            let mode = modes.first().filter(|mode| !empty(mode)).cloned().unwrap_or(Expr::Number(0.0));
            let missing = if empty(missing) { &Expr::func_call("NA", vec![]) } else { missing };
            let parts = [("KEY", key), ("CELLS", table), ("VALUES", values), ("MISSING", missing), ("MODE", &mode), ("SEARCH", &search)];
            let plain = "XLOOKUP(KEY,IF(ISBLANK(CELLS),\"\",CELLS),VALUES,MISSING,MODE,SEARCH)";
            let texts = "XLOOKUP(\"x\"&KEY,IF(ISTEXT(CELLS),\"x\"&CELLS,\"\"),VALUES,MISSING,2,SEARCH)";
            // Calculating a whole column again for each formula takes long, so usual keys are looked up in the cells themselves.
            let alike = !cells.several(key)
                && match (table, values) {
                    (Expr::TableRef { table, spec }, Expr::TableRef { table: other, spec: result }) => {
                        (table, &spec.bands) == (other, &result.bands) && [spec, result].iter().all(|spec| spec.first_column.is_some() && spec.last_column.is_none())
                    }
                    _ => cells.shape(table).is_some_and(|(rows, columns)| rows.min(columns) == 1 && cells.shape(values) == Some((rows, columns))),
                };
            let nearest = "IFNA(INDEX(VALUES,XMATCH(KEY,CELLS,MODE,SEARCH)),IF(ISNUMBER(XMATCH(KEY,CELLS,MODE,SEARCH)),NA(),MISSING))";
            let form_text = match [&mode, &search].map(sign) {
                _ if number(&mode) == Some(2.0) => format!("IF(ISNUMBER(KEY),{},{texts})", plain.replace("MODE", "0")),
                [Some(0), Some(1)] if alike => format!("IF(KEY=\"\",{plain},XLOOKUP(KEY,CELLS,VALUES,MISSING))"),
                [Some(0), Some(-1)] if alike => format!("IF(KEY=\"\",{plain},{nearest})"),
                [Some(-1 | 1), Some(-1 | 1)] if alike => format!("IF(ISNUMBER(KEY),{nearest},{plain})"),
                _ => plain.into(),
            };
            form(&form_text, &parts)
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
            let from = match start.first() {
                Some(from) if number(from).is_none_or(|from| from.fract() != 0.0) && !empty(from) => form("TRUNC(FROM)", &[("FROM", from)])?,
                from => from.cloned().unwrap_or(Expr::Number(1.0)),
            };
            let place = if args.iter().any(|arg| cells.several(arg)) {
                cells.arrays.set(true);
                format!("MAP(KEY,WITHIN,FROM,LAMBDA(k,w,f,{}))", place("k", "w", "f"))
            } else {
                place("KEY", "WITHIN", "FROM")
            };
            wildcards(key, &place, "SEARCH(KEY,WITHIN,FROM)", &[("WITHIN", text), ("FROM", &from)])
        }
        _ => None,
    }
}

/// The columns that `CHOOSE({1,2},A1:A9,B1:B9)` or `IF({1,0},A1:A9,B1:B9)` puts side by side. A single cell
/// next to a column is not one of them, because it counts for each row.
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
    cells.arrays.set(true);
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

/// `with` for a key that holds such a sign, and `without` for any other, also within one list of keys.
fn wildcards(key: &Expr, with: &str, without: &str, parts: &[(&str, &Expr)]) -> Option<Expr> {
    let with = with.replace("FOUND", FOUND);
    let text = match key {
        Expr::Text(text) if text.contains(['*', '?', '~']) => with,
        Expr::Text(_) | Expr::Number(_) | Expr::Bool(_) => return None,
        _ => format!("IF(ISNUMBER(FIND(\"*\",KEY))+ISNUMBER(FIND(\"?\",KEY))+ISNUMBER(FIND(\"~\",KEY)),{with},{without})"),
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

fn stacked(expr: &Expr) -> bool {
    matches!(expr, Expr::FuncCall { name, .. } if name == "HSTACK")
}

fn empty(expr: &Expr) -> bool {
    matches!(expr, Expr::Literal(CellValue::Empty))
}

fn number(expr: &Expr) -> Option<f64> {
    if let Expr::Number(number) = expr { Some(*number) } else { None }
}

/// A match or search mode of 0, 1 or -1.
fn sign(mode: &Expr) -> Option<i8> {
    match mode {
        Expr::Unary { op: UnaryOp::Neg, expr } => sign(expr).map(|mode| -mode),
        mode if zero(mode) => Some(0),
        mode => (number(mode) == Some(1.0)).then_some(1),
    }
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
