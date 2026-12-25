//! `SUBTOTAL` and `AGGREGATE` leave hidden rows out, which the engine doesn't know. So they get the ranges between those rows.
use std::collections::BTreeSet;

use betteroffice_xlsx::{CellRange, CellRef, SheetId, WorkbookModel};
use quick_xml::{Reader, events::Event};
use xlsx_calc::functions::UNION_NAME;
use xlsx_calc::{Expr, TableBand, TableSpec, parse_formula};

use super::{Cells, bare, empty, form, number, reference, visit};

const MAX_ROWS: u32 = 1_048_576;
const MAX_COLS: u32 = 16_384;

/// The hidden rows of a sheet.
pub(super) struct Hidden {
    all: BTreeSet<u32>,
    /// Those that a filter hides.
    filtered: BTreeSet<u32>,
    /// Those in the list of an advanced filter, which has no buttons. The file doesn't tell if it or someone hid them.
    unsure: BTreeSet<u32>,
}

impl Hidden {
    pub(super) fn on(id: SheetId, book: &WorkbookModel, filtered: &[String]) -> Hidden {
        let sheet = &book.sheets[id.0 as usize];
        let rows: BTreeSet<u32> = sheet.row_heights.keys().copied().chain(sheet.iter_cells().map(|(at, _)| at.row)).collect();
        let all: BTreeSet<u32> = rows.into_iter().filter(|row| sheet.row_hidden(*row)).collect();
        let within = |ranges: &[CellRange]| all.iter().filter(|row| ranges.iter().any(|range| range.start.row < **row && **row <= range.end.row)).copied().collect();
        let own = sheet.auto_filter.iter().filter(|filter| filter.raw_xml.as_ref().is_some_and(|xml| filters(xml.as_bytes()))).map(|filter| filter.range);
        let tables = book.tables.iter().filter(|table| table.sheet == id && filtered.contains(&table.name)).map(|table| table.range);
        let list = book.defined_name(id, "_xlnm._FilterDatabase").filter(|_| sheet.auto_filter.is_none()).and_then(|name| parse_formula(&name.formula).ok());
        let list = list.and_then(|list| if let Expr::Range { range, .. } = list { Some(range) } else { None });
        Hidden { filtered: within(&own.chain(tables).collect::<Vec<_>>()), unsure: within(&Vec::from_iter(list)), all }
    }
}

/// Whether a sheet's or a table's filter, as `xml`, has a criterion, and not just buttons.
pub(crate) fn filters(xml: &[u8]) -> bool {
    let mut reader = Reader::from_reader(xml);
    loop {
        match reader.read_event() {
            Ok(Event::Start(node)) if node.local_name().as_ref() == b"filterColumn" => return true,
            Ok(Event::Eof) | Err(_) => return false,
            _ => {}
        }
    }
}

/// The call without the hidden rows that Excel leaves out, if there are any.
pub(super) fn without(function: &str, args: &[Expr], cells: &Cells) -> Option<Expr> {
    match (function, args) {
        ("SUBTOTAL", [code, ranges @ ..]) => {
            let [filtered, visible] = [false, true].map(|by_hand| cells.visible(ranges, by_hand));
            let of = |ranges: &[Expr]| Expr::func_call(function, [std::slice::from_ref(code), ranges].concat());
            shown_by(number(code).map(|code| code > 100.0), "CODE>100", code, filtered.as_deref().map(of), visible.as_deref().map(of), cells).filter(|form| *form != of(ranges))
        }
        // With an even option, also rows that a filter hides count.
        ("AGGREGATE", [code, option, ranges @ ..]) if !ranges.is_empty() => {
            // The last argument of `LARGE` and the like, from 14 on, is a number.
            let last = if number(code).is_some_and(|code| code < 14.0) { ranges.len() } else { 1 };
            let of = |ranges: &[Expr], rest: &[Expr]| Expr::func_call(function, [&[code.clone(), option.clone()], ranges, rest].concat());
            let visible = cells.visible(&ranges[..last], true).filter(|visible| number(code).is_some() || ranges.len() < 3 || *visible == ranges[..last]);
            let odd = if empty(option) { Some(false) } else { number(option).map(|option| option.trunc() % 2.0 != 0.0) };
            shown_by(odd, "ISODD(CODE)", option, Some(of(ranges, &[])), visible.map(|visible| of(&visible, &ranges[last..])), cells).filter(|form| *form != of(ranges, &[]))
        }
        _ => None,
    }
}

/// `some`, or `fewer` without the rows hidden by hand, by what a function's `code` says: `known`, or `test` finds it.
fn shown_by(known: Option<bool>, test: &str, code: &Expr, some: Option<Expr>, fewer: Option<Expr>, cells: &Cells) -> Option<Expr> {
    match known {
        Some(by_hand) => if by_hand { fewer } else { some }.or_else(|| cells.unknown()),
        None if some.is_some() && some == fewer => some,
        None if cells.several(code) => cells.unknown(),
        None => match (some, fewer) {
            (Some(some), Some(fewer)) => form(&format!("IF({test},FEWER,SOME)"), &[("CODE", code), ("FEWER", &fewer), ("SOME", &some)]),
            _ => cells.unknown(),
        },
    }
}

impl Cells<'_> {
    /// `ranges` without the rows that a filter hides, or without all hidden ones (`by_hand`). `None` if it isn't known which
    /// cells one of them leads to and hidden rows can be among them.
    fn visible(&self, ranges: &[Expr], by_hand: bool) -> Option<Vec<Expr>> {
        ranges.iter().map(|range| self.shown(range, by_hand)).collect()
    }

    fn shown(&self, expr: &Expr, by_hand: bool) -> Option<Expr> {
        let hidden = |sheet: SheetId| if by_hand { &self.hidden[sheet.0 as usize].all } else { &self.hidden[sheet.0 as usize].filtered };
        let unsure = |sheet: SheetId| !by_hand && !self.hidden[sheet.0 as usize].unsure.is_empty();
        let meaning = self.meaning(expr);
        let meant = meaning.as_ref().unwrap_or(expr);
        let (name, range) = match meant {
            Expr::Ref { sheet, cell } => (sheet.clone(), CellRange::new(*cell, *cell)),
            Expr::Range { sheet, range } => (sheet.clone(), *range),
            Expr::ColumnRange { sheet, range } => (sheet.clone(), CellRange::new(CellRef::new(0, range.start), CellRef::new(MAX_ROWS - 1, range.end))),
            Expr::RowRange { sheet, range } => (sheet.clone(), CellRange::new(CellRef::new(range.start, 0), CellRef::new(range.end, MAX_COLS - 1))),
            Expr::TableRef { table, spec } => match self.table(table, spec) {
                Some(found) => found,
                None => return Some(expr.clone()),
            },
            Expr::FuncCall { name, args, .. } if name == UNION_NAME => return Some(Expr::func_call(UNION_NAME, self.visible(args, by_hand)?)),
            // A calculated list has no rows.
            _ if !reference(meant) && !matches!(meant, Expr::FuncCall { name, .. } if ["CHOOSE", "IF", "IFS", "SWITCH", "XLOOKUP"].contains(&bare(name))) => return Some(expr.clone()),
            _ => {
                let (mut sheets, mut anywhere) = (Vec::new(), false);
                visit(&mut meant.clone(), &mut |part| match part {
                    Expr::Ref { sheet, .. } | Expr::Range { sheet, .. } | Expr::ColumnRange { sheet, .. } | Expr::RowRange { sheet, .. } => sheets.extend(self.sheet(sheet)),
                    Expr::Name { .. } | Expr::TableRef { .. } => anywhere = true,
                    Expr::FuncCall { name, .. } => anywhere |= bare(name) == "INDIRECT",
                    _ => {}
                });
                let any = |sheet: SheetId| !hidden(sheet).is_empty() || unsure(sheet);
                let found = if anywhere { (0..self.hidden.len() as u32).map(SheetId).any(any) } else { sheets.into_iter().any(any) };
                return (!found).then(|| expr.clone());
            }
        };
        let Some(sheet) = self.sheet(&name) else { return Some(expr.clone()) };
        let CellRange { start, end } = range;
        if !by_hand && self.hidden[sheet.0 as usize].unsure.range(start.row..=end.row).next().is_some() {
            return None;
        }
        let gone: Vec<u32> = hidden(sheet).range(start.row..=end.row).copied().collect();
        if gone.is_empty() {
            return Some(expr.clone());
        }
        let firsts = std::iter::once(start.row).chain(gone.iter().map(|row| row + 1));
        let blocks = firsts.zip(gone.iter().copied().chain([end.row + 1])).filter(|(first, next)| first < next);
        let mut parts: Vec<Expr> = blocks
            .map(|(first, next)| match CellRange::new(CellRef::new(first, start.col), CellRef::new(next - 1, end.col)) {
                CellRange { start, end } if start == end => Expr::Ref { sheet: name.clone(), cell: start },
                range => Expr::Range { sheet: name.clone(), range },
            })
            .collect();
        match parts.len() {
            // An empty cell counts as nothing.
            0 => Some(Expr::Ref { sheet: None, cell: CellRef::new(MAX_ROWS - 1, MAX_COLS - 1) }),
            1 => parts.pop(),
            _ => Some(Expr::func_call(UNION_NAME, parts)),
        }
    }

    /// The cells of a table that a formula names, if the table has them.
    fn table(&self, name: &str, spec: &TableSpec) -> Option<(Option<String>, CellRange)> {
        let table = self.book.tables.iter().find(|table| table.name.eq_ignore_ascii_case(name))?;
        let CellRange { start, end } = table.range;
        let bands = if spec.bands.is_empty() { &[TableBand::Data] } else { &spec.bands[..] };
        let rows = bands.iter().map(|band| match band {
            TableBand::All => Some((start.row, end.row)),
            TableBand::Headers => table.header_range(),
            TableBand::Data => table.data_rows(),
            TableBand::Totals => table.totals_range(),
            TableBand::ThisRow => self.own.map(|own| (own.row, own.row)),
        });
        let rows = rows.collect::<Option<Vec<_>>>()?;
        let first = spec.first_column.as_ref().map_or(Some(0), |column| table.column_index(column))?;
        let last = spec.last_column.as_ref().or(spec.first_column.as_ref()).map_or(Some(end.col - start.col), |column| table.column_index(column))?;
        let (top, bottom) = (rows.iter().map(|rows| rows.0).min()?, rows.iter().map(|rows| rows.1).max()?);
        let range = CellRange::new(CellRef::new(top, start.col + first.min(last)), CellRef::new(bottom, start.col + first.max(last)));
        Some((Some(self.book.sheets.get(table.sheet.0 as usize)?.name.clone()), range))
    }
}
