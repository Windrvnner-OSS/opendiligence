use betteroffice_xlsx::{CellValue, DateSystem, XlsxExportValue};
use office_protocol::Results;
use xlsx_model::numfmt::format_value;

use super::Numbers;

// The length of `text` as a JSON string, quotes included: serde_json escapes quotes, backslashes and control
// characters, with a short form for the common ones.
pub(super) fn json_len(text: &str) -> usize {
    text.len()
        + 2
        + text.bytes().map(|byte| match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 1,
            0..=0x1f => 5,
            _ => 0,
        }).sum::<usize>()
}

pub(super) fn uses_date(formula: &str) -> bool {
    let calls = |function: &[u8]| formula.as_bytes().windows(function.len()).any(|at| at.eq_ignore_ascii_case(function));
    calls(b"TODAY(") || calls(b"NOW(")
}

/// A formatted number, with the precise one beside it if the text has other digits or no sign: the format rounds, scales
/// or hides it, or only shows it in red.
pub(super) fn unrounded(value: f64, display_text: String, format: &str, source: Results) -> String {
    let same = |number: f64| number.abs() == value.abs();
    let exact = display_text.parse().is_ok_and(same) || display_text.split(|c: char| !c.is_ascii_digit() && c != ',' && c != '.').any(|digits| {
        digits.replace(',', "").parse().is_ok_and(|number: f64| same(number) || display_text.contains('%') && same(number / 100.0))
    });
    let text = |format, dates| format_value(&CellValue::Number { value }, format, dates).text;
    // Only a date depends on the year that a workbook counts from.
    let date = || text(format, DateSystem::V1900) != text(format, DateSystem::V1904);
    if exact && (value >= 0.0 || display_text.contains(['-', '('])) || date() {
        return display_text;
    }
    let label = if source == Results::Calculated { "calculated" } else { "stored" };
    format!("{display_text} [{label}: {value}]").trim_start().to_owned()
}

// A cell's text: the formatted value, or with full precision the raw number beside it.
pub(super) fn shown(numbers: Numbers, value: XlsxExportValue, display_text: String, format: &str, source: Results) -> String {
    match (numbers, value) {
        (Numbers::Display, XlsxExportValue::Number { value }) => unrounded(value, display_text, format, source),
        (Numbers::FullPrecision, XlsxExportValue::Number { value }) => {
            // A date is also a number. Keep the formatted date, units or scale alongside it.
            let mut raw = value.to_string();
            if !display_text.is_empty() && raw != display_text {
                raw.push_str(" [display: ");
                raw.push_str(&display_text);
                raw.push(']');
            }
            raw
        }
        (Numbers::FullPrecision, XlsxExportValue::Unavailable { .. }) => "[value unavailable]".into(),
        _ => display_text,
    }
}

