//! Which axes go along dates, as in Excel: there, a category stands where its date is, and not just after the one before.

use super::super::model::{DateSteps, DateUnit, LAST_DATE};
use super::*;

/// An axis along dates.
pub(super) struct Dated<'a> {
    pub id: &'a str,
    /// The number format of its labels.
    pub format: Option<String>,
    /// How many days later the dates of the workbook begin than Excel's usual ones.
    pub shift: f64,
}

/// Finds those axes, and gives the first series in each plot group along them the dates as x values.
pub(super) fn place_by_date<'a, E: ChartXml>(
    plot_area: &'a E,
    charts: &[&E],
    groups: &mut [ChartPlotGroup],
    system: DateSystem,
    budget: &mut Budget,
) -> Vec<Dated<'a>> {
    // Over a table with the values, each category keeps its column.
    if child(plot_area, "dTable").is_some() {
        return Vec::new();
    }
    let mut found = Vec::new();
    let axes = plot_area.child_elements();
    for axis in axes
        .filter(|axis| matches!(axis.local_name(), "catAx" | "dateAx"))
        .take(MAX_AXES)
    {
        let Some(id) = val_attr(child(axis, "axId")) else {
            continue;
        };
        let along = |group: &ChartPlotGroup| {
            let kind = group.chart_type.as_deref();
            matches!(kind, Some("bar" | "column" | "line" | "area" | "stock"))
                && group.axis_ids.iter().any(|own| own == id)
        };
        // The first series has the dates for all.
        let Some(place) = groups.iter().position(along) else {
            continue;
        };
        let Some(element) = child(charts[place], "ser") else {
            continue;
        };
        let kept = || kept_format(element, "cat");
        // Excel leaves out `c:auto` where the user has chosen a text axis.
        let automatic = child(axis, "auto")
            .is_some_and(|set| !matches!(val_attr(Some(set)), Some("0" | "false")));
        if axis.local_name() == "catAx" && !(automatic && kept().as_deref().is_some_and(is_date)) {
            continue;
        }
        if child(element, "cat").and_then(number_cache).is_none() {
            continue;
        }
        let format = axis_format(axis, kept);
        // Numbers without a date format, such as years, are shown as they are.
        let shift = match system {
            DateSystem::V1904 if format.as_deref().is_some_and(is_date) => 1462.0,
            _ => 0.0,
        };
        let first = groups[place].series.first();
        let Some(dates) = first.and_then(|series| dates(&series.categories, shift)) else {
            continue;
        };
        let unit = val_attr(child(axis, "baseTimeUnit"))
            .and_then(DateUnit::read)
            .unwrap_or_else(|| widest_unit(&dates));
        let number = parse_number(val_attr(child(axis, "majorUnit")));
        let steps = DateSteps {
            unit,
            step: number
                .filter(|number| (1.0..=LAST_DATE).contains(number))
                .map(|number| {
                    let own = val_attr(child(axis, "majorTimeUnit")).and_then(DateUnit::read);
                    (number as i64, own.unwrap_or(unit).max(unit))
                }),
        };
        // All days of a month are at the same place on an axis of months.
        let places: Vec<f64> = dates
            .iter()
            .map(|date| unit.number(*date).map_or(f64::NAN, |own| unit.date(own)))
            .collect();
        for group in groups.iter_mut().filter(|group| along(group)) {
            let Some(series) = group.series.first_mut() else {
                continue;
            };
            let kept = budget.point_cap(places.len());
            budget.spend_points(kept);
            series.x_values = Some(places[..kept].to_vec());
            series.color = Paint {
                dates: Some(steps),
                ..Paint::read(&series.color)
            }
            .write();
        }
        found.push(Dated {
            id,
            format,
            shift,
        });
    }
    found
}

/// The dates of the categories, if each has one or is empty.
fn dates(categories: &[String], shift: f64) -> Option<Vec<f64>> {
    let date = |name: &String| {
        if name.is_empty() {
            return Some(f64::NAN);
        }
        let date = name.parse::<f64>().ok()? + shift;
        (1.0..=LAST_DATE).contains(&date).then_some(date.floor())
    };
    let dates: Vec<f64> = categories.iter().map(date).collect::<Option<_>>()?;
    dates.iter().any(|date| date.is_finite()).then_some(dates)
}

/// Excel counts in months where no two dates are closer than a month, and in years where none are closer than a year.
fn widest_unit(dates: &[f64]) -> DateUnit {
    let mut sorted: Vec<f64> = dates.iter().copied().filter(|d| d.is_finite()).collect();
    sorted.sort_by(f64::total_cmp);
    let apart = sorted.windows(2).map(|pair| pair[1] - pair[0]);
    match apart.reduce(f64::min) {
        Some(365.0..) => DateUnit::Years,
        Some(28.0..) => DateUnit::Months,
        _ => DateUnit::Days,
    }
}

/// Whether a number format shows a day, a month or a year. A time alone is no date.
fn is_date(code: &str) -> bool {
    let mut plain = String::new();
    let mut chars = code.chars();
    while let Some(next) = chars.next() {
        match next {
            '"' => while chars.next().is_some_and(|next| next != '"') {},
            '[' => while chars.next().is_some_and(|next| next != ']') {},
            '\\' | '_' | '*' => {
                chars.next();
            }
            _ => plain.extend(next.to_lowercase()),
        }
    }
    plain.contains(['d', 'y']) || plain.contains('m') && !plain.contains(['h', 's'])
}
