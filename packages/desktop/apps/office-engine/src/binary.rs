//! Core's text export for binary workbooks (`.xls`, `.xlsb`), which BetterOffice cannot open.
//! calamine reads the values Excel last saved and the formulas behind them. Nothing is
//! recalculated, no number format is applied, no macro runs, and these files get no preview.
//! The output matches `office_preview::extract::write`: JSON `(rows, coverage)` with `Sheet!A1`
//! labels and the same sheet visibility markers.
use std::collections::BTreeMap;
use std::io::{Cursor, Write};

use anyhow::Result;
use calamine::{Data, Reader, SheetType, SheetVisible, Xls, XlsError, XlsOptions, Xlsb, XlsbError, Xlsx};
use office_preview::extract::{Numbers, Text};

/// calamine holds every .xls sheet as full rectangles of values and formulas, about 30 bytes a cell, blank ones included.
/// It refuses a workbook that passes this before allocating them.
const MAX_XLS_CELLS: usize = 40_000_000;

/// A cell's saved value, and its formula: empty when the cell has one that calamine reads wrongly or not at all. A formula can come
/// without a saved value.
type Cell = (Option<Data>, Option<String>);

/// A sheet's used cells by zero-based row and column.
#[derive(Default)]
struct Sheet {
    cells: BTreeMap<(u32, u32), Cell>,
    /// Some cells could not be read.
    partial: bool,
    /// Some formulas could not be read, and calamine does not say in which cells.
    lost_formulas: bool,
}

#[derive(Clone, Copy)]
pub enum Format {
    Xls,
    Xlsb,
}

impl Format {
    pub fn of(extension: &str) -> Option<Format> {
        let ext = extension.rsplit('.').next()?;
        if ext.eq_ignore_ascii_case("xls") {
            Some(Format::Xls)
        } else if ext.eq_ignore_ascii_case("xlsb") {
            Some(Format::Xlsb)
        } else {
            None
        }
    }
}

// Read the original project, independently of Calc's VBA import and any cell extraction.
// For .xls the complete workbook is itself the compound file, so no sheet allocation is needed.
pub fn vba(format: Option<Format>, bytes: &[u8], module: &str, out: &mut dyn Write) -> Result<()> {
    let mut input = Cursor::new(bytes);
    let project = match format {
        Some(Format::Xls) => Some(calamine::vba::VbaProject::new(&mut input)?),
        Some(Format::Xlsb) => Xlsb::new(input)?.vba_project()?,
        None => Xlsx::new(input)?.vba_project()?,
    };
    let mut text = Text::default();
    let Some(project) = project else {
        text.note("No VBA project found in the workbook.".into());
        return text.finish(out);
    };
    let names = project.get_module_names();
    if names.is_empty() {
        text.note("No VBA modules found in the project.".into());
    } else if module != "*" && !names.contains(&module) {
        text.note(format!("VBA module not found. Available modules: {}", names.join(", ")));
    } else {
        text.push("VBA modules".into(), names.join(", "));
        for name in names {
            if module != "*" && name != module {
                continue;
            }
            let Ok(source) = project.get_module(name) else {
                text.note(format!("VBA module {name} could not be read."));
                continue;
            };
            if source.trim().is_empty() {
                text.note(format!("VBA module {name} has no source text."));
                continue;
            }
            if name.contains('\u{fffd}') || source.contains(['\u{fffd}', '\0']) {
                text.note(format!("VBA module {name} contains unreadable characters."));
            }
            // Keep blank lines and indentation. Core pages the decoded source by line.
            if !text.push(name.to_owned(), source) {
                break;
            }
        }
    }
    text.finish(out)
}

pub fn write(format: Format, bytes: &[u8], numbers: Numbers, out: &mut dyn Write, stream: bool) -> Result<()> {
    let input = Cursor::new(bytes);
    match format {
        Format::Xls => {
            let mut options = XlsOptions::default();
            options.max_cells = MAX_XLS_CELLS;
            let mut workbook = Xls::new_with_options(input, options)?;
            let sheets = workbook.sheets_metadata().to_vec();
            export(sheets, |name| xls(&mut workbook, name), numbers, out, stream)
        }
        Format::Xlsb => {
            let mut workbook = Xlsb::new(input)?;
            let sheets = workbook.sheets_metadata().to_vec();
            export(sheets, |name| xlsb(&mut workbook, name), numbers, out, stream)
        }
    }
}

fn export<E>(
    sheets: Vec<calamine::Sheet>,
    read: impl FnMut(&str) -> Result<Sheet, E>,
    numbers: Numbers,
    out: &mut dyn Write,
    stream: bool,
) -> Result<()> {
    if stream {
        let mut text = Text::stream(out);
        export_rows(sheets, read, numbers, &mut text);
        return text.finish_stream();
    }
    let mut text = Text::default();
    export_rows(sheets, read, numbers, &mut text);
    text.finish(out)
}

fn export_rows<E>(
    sheets: Vec<calamine::Sheet>,
    mut read: impl FnMut(&str) -> Result<Sheet, E>,
    numbers: Numbers,
    text: &mut Text<'_>,
) {
    let mut unsupported = Vec::new();
    let mut lost_formulas = Vec::new();
    let mut approximate = false;
    'sheets: for sheet in sheets {
        let visibility = match sheet.visible {
            SheetVisible::Visible => "",
            SheetVisible::Hidden => "[Hidden sheet] ",
            SheetVisible::VeryHidden => "[Very hidden sheet] ",
        };
        if sheet.typ != SheetType::WorkSheet {
            unsupported.push(sheet.name);
            continue;
        }
        let Ok(Sheet { cells, partial, lost_formulas: lost }) = read(&sheet.name) else {
            text.incomplete(sheet.name);
            continue;
        };
        for ((row, col), (value, formula)) in cells {
            let mut shown = value.map(|value| saved(&value, numbers)).unwrap_or_default();
            if let Some(formula) = formula {
                if shown.is_empty() {
                    shown = "[result unresolved]".into();
                }
                shown.push_str(&if formula.is_empty() {
                    " [formula not readable; verify result]".into()
                } else {
                    approximate = true;
                    format!(" [approximate formula ={formula}; verify result]")
                });
            }
            if !text.push(format!("{visibility}{}!{}{}", sheet.name, column(col), row + 1), shown) {
                break 'sheets;
            }
        }
        if lost {
            lost_formulas.push(sheet.name.clone());
        }
        if partial {
            text.incomplete(sheet.name);
        }
    }
    // Every sheet is named, in few notes: Core shows only the first ones.
    if !unsupported.is_empty() {
        text.note(format!("Unsupported sheets, such as charts and macros: {}", unsupported.join(", ")));
    }
    if !lost_formulas.is_empty() {
        text.note(format!(
            "Some formulas could not be read, so a number shown without a formula can still be calculated, on: {}",
            lost_formulas.join(", ")
        ));
    }
    text.note("Values are Excel's saved results, not recalculated".into());
    if approximate {
        text.note("Formula text is approximate: a link to another workbook can look like one inside this workbook, a sum across sheets can show only the first sheet, and a table or array can be missing".into());
    }
    text.note("Number formats are not applied; hidden rows and columns are not marked; comments are omitted".into());
}

fn xls(workbook: &mut Xls<Cursor<&[u8]>>, name: &str) -> Result<Sheet, XlsError> {
    let (values, formulas) = (workbook.worksheet_range(name)?, workbook.worksheet_formula(name)?);
    let mut sheet = Sheet::default();
    // Used cells are relative to each range's first cell.
    let (row0, col0) = values.start().unwrap_or_default();
    for (row, col, value) in values.used_cells() {
        sheet.cells.entry((row0 + row as u32, col0 + col as u32)).or_default().0 = Some(value.clone());
    }
    let (row0, col0) = formulas.start().unwrap_or_default();
    for (row, col, formula) in formulas.used_cells() {
        // calamine puts its error in the place of a formula it cannot parse, and placeholders in the place of add-in
        // functions, names in other workbooks and array constants.
        let wrong = formula.starts_with("Unrecognised formula ")
            || ["[PtgNameX]", "{PtgArray}"].iter().any(|text| formula.contains(text));
        let formula = if wrong { String::new() } else { formula.clone() };
        sheet.cells.entry((row0 + row as u32, col0 + col as u32)).or_default().1 = Some(formula);
    }
    Ok(sheet)
}

// Reads cell by cell. calamine's whole-sheet readers give up on a sheet at the first formula they cannot parse, such as
// a CHOOSE with any number of choices but three.
fn xlsb(workbook: &mut Xlsb<Cursor<&[u8]>>, name: &str) -> Result<Sheet, XlsbError> {
    let mut sheet = Sheet::default();
    let mut values = workbook.worksheet_cells_reader(name)?;
    sheet.partial = !each(
        || values.next_cell(),
        |cell| {
            sheet.cells.insert(cell.get_position(), (Some(cell.get_value().clone().into()), None));
        },
    );
    drop(values);
    let mut filled = false;
    let mut formulas = workbook.worksheet_cells_reader(name)?;
    sheet.lost_formulas = !each(
        || formulas.next_formula(),
        |cell| {
            filled |= cell.get_value().is_empty();
            sheet.cells.entry(cell.get_position()).or_default().1 = Some(cell.get_value().clone());
        },
    );
    drop(formulas);
    // A filled-down formula is stored once and comes empty above. Only this call gives it to each cell, and only on a
    // sheet whose own formulas all parse.
    if filled
        && !sheet.lost_formulas
        && let Ok(formulas) = workbook.worksheet_cells_reader(name)?.formulas()
    {
        for cell in formulas {
            sheet.cells.entry(cell.get_position()).or_default().1 = Some(cell.get_value().clone());
        }
    }
    for formula in sheet.cells.values_mut().filter_map(|(_, formula)| formula.as_mut()) {
        if incomplete(formula) {
            formula.clear();
        }
    }
    Ok(sheet)
}

// Whether a formula is missing something. calamine leaves table references and array constants out of an .xlsb formula,
// so SUM(Table[Debt]) comes as SUM(). An argument left empty on purpose looks the same and counts too.
fn incomplete(formula: &str) -> bool {
    // Functions that take no arguments.
    const BARE: [&str; 11] = ["NOW", "TODAY", "RAND", "PI", "NA", "TRUE", "FALSE", "ROW", "COLUMN", "SHEET", "SHEETS"];
    let wants_operand = |last: char| "(,:*/^&=<>+-".contains(last);
    let mut quote = None;
    let mut last = '(';
    for (at, c) in formula.char_indices() {
        if let Some(open) = quote {
            quote = (c != open).then_some(open);
            continue;
        }
        let missing = match c {
            ' ' => continue,
            ')' if last == '(' => {
                let name = formula[..at].trim_end().trim_end_matches('(');
                !BARE.contains(&name.rsplit(|c: char| !c.is_alphanumeric()).next().unwrap_or_default())
            }
            // <=, >= and <>
            '=' | '>' if matches!(last, '<' | '>') => false,
            ')' | ',' | ':' | '*' | '/' | '^' | '&' | '%' | '=' | '<' | '>' => wants_operand(last),
            _ => false,
        };
        if missing {
            return true;
        }
        if matches!(c, '"' | '\'') {
            quote = Some(c);
        }
        last = c;
    }
    wants_operand(last) || ["EXTERNAL_WB_NAME", "#Unknown!"].iter().any(|text| formula.contains(text))
}

// Reads records to the end of a sheet, past those calamine cannot use. False if there were any.
fn each<T>(mut next: impl FnMut() -> Result<Option<T>, XlsbError>, mut found: impl FnMut(T)) -> bool {
    let mut complete = true;
    loop {
        match next() {
            Ok(Some(cell)) => found(cell),
            Ok(None) => return complete,
            // The file ends early or is damaged.
            Err(XlsbError::Io(_)) => return false,
            // Any other error is about one record, and the reader is past it.
            Err(_) => complete = false,
        }
    }
}

// The saved value as stored. Full precision keeps every digit and a date's serial number.
fn saved(value: &Data, numbers: Numbers) -> String {
    match value {
        Data::Int(value) => value.to_string(),
        Data::Float(value) => number(*value, numbers),
        Data::String(text) | Data::DateTimeIso(text) | Data::DurationIso(text) => text.clone(),
        Data::Bool(value) => if *value { "TRUE" } else { "FALSE" }.into(),
        // Excel shows a negative date or duration as ####.
        Data::DateTime(date) if date.as_f64() < 0.0 => number(date.as_f64(), numbers),
        Data::DateTime(date) => {
            let (year, month, day, hour, minute, second, _) = date.to_ymd_hms_milli();
            let shown = if date.is_duration() {
                let seconds = (date.as_f64() * 86_400.0).round() as i64;
                format!(
                    "{}:{:02}:{:02}",
                    seconds / 3600,
                    seconds % 3600 / 60,
                    seconds % 60
                )
            } else if (hour, minute, second) == (0, 0, 0) {
                format!("{year:04}-{month:02}-{day:02}")
            } else {
                format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}")
            };
            match numbers {
                Numbers::FullPrecision => format!("{} [display: {shown}]", date.as_f64()),
                Numbers::Display => shown,
            }
        }
        Data::Error(error) => error.to_string(),
        Data::Empty => String::new(),
    }
}

fn number(value: f64, numbers: Numbers) -> String {
    match numbers {
        Numbers::FullPrecision => value.to_string(),
        // Excel shows at most 15 significant digits.
        Numbers::Display => format!("{value:.14e}").parse::<f64>().map_or_else(|_| value.to_string(), |v| v.to_string()),
    }
}

// Zero-based column index to letters: 0 is A, 26 is AA.
fn column(mut index: u32) -> String {
    let mut letters = Vec::new();
    loop {
        letters.push(b'A' + (index % 26) as u8);
        if index < 26 {
            break;
        }
        index = index / 26 - 1;
    }
    letters.reverse();
    String::from_utf8_lossy(&letters).into_owned()
}
