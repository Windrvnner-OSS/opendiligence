//! Core's text export for binary workbooks (`.xls`, `.xlsb`), which BetterOffice cannot open.
//! calamine reads the values Excel last saved and the formulas behind them. Nothing is
//! recalculated, no number format is applied, no macro runs, and these files get no preview.
//! The output matches `office_preview::extract::write`: JSON `(rows, coverage)` with `Sheet!A1`
//! labels and the same sheet visibility markers.
use std::collections::BTreeMap;
use std::io::{Cursor, Write};

use anyhow::Result;
use calamine::{Data, Reader, SheetType, SheetVisible, Sheets, Xls, Xlsb};
use office_preview::extract::Numbers;

// A cell's saved value and formula. A formula can come without a saved value.
type Cell<'a> = (Option<&'a Data>, Option<&'a str>);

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

pub fn write(format: Format, bytes: &[u8], numbers: Numbers, out: &mut dyn Write) -> Result<()> {
    let input = Cursor::new(bytes);
    let mut workbook = match format {
        Format::Xls => Sheets::Xls(Xls::new(input)?),
        Format::Xlsb => Sheets::Xlsb(Xlsb::new(input)?),
    };
    let mut rows = Vec::new();
    let mut coverage = vec![
        "Values are Excel's saved results, not recalculated".to_owned(),
        "Number formats are not applied".to_owned(),
        "Hidden rows and columns are not marked".to_owned(),
        "Comments are omitted".to_owned(),
    ];
    for sheet in workbook.sheets_metadata().to_vec() {
        let visibility = match sheet.visible {
            SheetVisible::Visible => "",
            SheetVisible::Hidden => "[Hidden sheet] ",
            SheetVisible::VeryHidden => "[Very hidden sheet] ",
        };
        if sheet.typ != SheetType::WorkSheet {
            coverage.push(format!("{}: Unsupported sheet", sheet.name));
            continue;
        }
        let (Ok(values), Ok(formulas)) = (
            workbook.worksheet_range(&sheet.name),
            workbook.worksheet_formula(&sheet.name),
        ) else {
            coverage.push(format!("{}: Sheet could not be read", sheet.name));
            continue;
        };
        // Used cells are relative to each range's first cell. Key both by absolute (row, column).
        let mut cells: BTreeMap<(u32, u32), Cell<'_>> = BTreeMap::new();
        let (row0, col0) = values.start().unwrap_or_default();
        for (row, col, value) in values.used_cells() {
            cells
                .entry((row0 + row as u32, col0 + col as u32))
                .or_default()
                .0 = Some(value);
        }
        let (row0, col0) = formulas.start().unwrap_or_default();
        for (row, col, formula) in formulas.used_cells() {
            cells
                .entry((row0 + row as u32, col0 + col as u32))
                .or_default()
                .1 = Some(formula.as_str());
        }
        for ((row, col), (value, formula)) in cells {
            let mut text = value.map(|value| saved(value, numbers)).unwrap_or_default();
            if let Some(formula) = formula.filter(|formula| !formula.is_empty()) {
                if text.is_empty() {
                    text = "[result unresolved]".into();
                }
                text.push_str(&format!(" [formula ={formula}; verify result]"));
            }
            if !text.trim().is_empty() {
                rows.push((
                    format!("{visibility}{}!{}{}", sheet.name, column(col), row + 1),
                    text,
                ));
            }
        }
    }
    serde_json::to_writer(out, &(&rows, &coverage))?;
    Ok(())
}

// The saved value as stored. Full precision keeps every digit and a date's serial number.
fn saved(value: &Data, numbers: Numbers) -> String {
    match value {
        Data::Int(value) => value.to_string(),
        Data::Float(value) => match numbers {
            Numbers::FullPrecision => value.to_string(),
            // Excel shows at most 15 significant digits.
            Numbers::Display => format!("{value:.14e}")
                .parse::<f64>()
                .map_or_else(|_| value.to_string(), |v| v.to_string()),
        },
        Data::String(text) | Data::DateTimeIso(text) | Data::DurationIso(text) => text.clone(),
        Data::Bool(value) => if *value { "TRUE" } else { "FALSE" }.into(),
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
