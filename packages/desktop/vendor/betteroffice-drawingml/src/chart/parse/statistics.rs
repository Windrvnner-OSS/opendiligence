//! Trend lines and error bars, from the values of the series that they belong to.

use super::super::model::{DateUnit, ErrorBars, Trend};
use super::*;
use crate::fmath;

/// Into how many pieces a trend line is cut, so that it looks round.
const TREND_STEPS: usize = 64;
/// The width of a line that names none, in EMU.
const THIN: f64 = 9525.0;

/// The trend lines and the error bars of the series in a chart, those of each series as they are kept with its colour.
pub(super) fn statistics<E: ChartXml>(
    chart: &E,
    group: &ChartPlotGroup,
    budget: &mut Budget,
) -> (Vec<ChartSeries>, Vec<String>) {
    let stacked = matches!(
        group.grouping.as_deref(),
        Some("stacked" | "percentStacked")
    );
    let trends = match group.chart_type.as_deref() {
        Some("scatter" | "bubble") => true,
        Some("column" | "bar" | "line" | "area") => !stacked,
        _ => false,
    };
    let first = group.series.first();
    let dates = first.and_then(|first| {
        let steps = Paint::read(&first.color).dates?;
        Some((steps.unit, first.x_values.as_deref()?))
    });
    let (mut lines, mut bars) = (Vec::new(), Vec::new());
    for (position, (element, series)) in children(chart, "ser").zip(&group.series).enumerate() {
        if trends {
            let along = match (&dates, child(element, "yVal")) {
                (Some((unit, x)), None) => Along::Dates(*unit, x),
                (_, Some(_)) => Along::Values(series.x_values.as_deref().unwrap_or_default()),
                _ => Along::Categories,
            };
            lines.extend(trend_lines(element, series, position, along, budget));
        }
        let own = error_bars(element, series, budget);
        bars.push(own.iter().map(ErrorBars::write).collect());
    }
    (lines, bars)
}

/// What the values of a series are measured along.
#[derive(Clone, Copy)]
enum Along<'a> {
    Categories,
    Dates(DateUnit, &'a [f64]),
    Values(&'a [f64]),
}

/// The trend lines of `series`, each a series of points along it.
fn trend_lines<E: ChartXml>(
    element: &E,
    series: &ChartSeries,
    position: usize,
    along: Along<'_>,
    budget: &mut Budget,
) -> Vec<ChartSeries> {
    let mut points: Vec<(f64, f64)> = series
        .values
        .iter()
        .enumerate()
        .map(|(index, value)| {
            let x = match along {
                Along::Categories => index as f64 + 1.0,
                Along::Dates(_, x) | Along::Values(x) => x.get(index).copied().unwrap_or(f64::NAN),
            };
            (x, *value)
        })
        .filter(|(x, y)| x.is_finite() && y.is_finite())
        .collect();
    let mut period = 1.0;
    if let Along::Dates(unit, _) = along {
        points.sort_by(|(a, _), (b, _)| a.total_cmp(b));
        period = unit.days();
    }
    let cap = budget.series_cap();
    let lines: Vec<_> = children(element, "trendline")
        .take(cap)
        .filter_map(|line| trend_line(line, series, position, &points, period, budget))
        .collect();
    budget.spend_series(lines.len());
    lines
}

fn trend_line<E: ChartXml>(
    line: &E,
    series: &ChartSeries,
    position: usize,
    points: &[(f64, f64)],
    unit: f64,
    budget: &mut Budget,
) -> Option<ChartSeries> {
    let number = |name: &str| parse_number(val_attr(child(line, name)));
    let kind = val_attr(child(line, "trendlineType")).unwrap_or("linear");
    let period = number("period").unwrap_or(2.0).max(2.0) as usize;
    let fit = Fit::new(
        kind,
        points,
        number("order").unwrap_or(2.0).clamp(2.0, 6.0) as usize,
        number("intercept"),
    );
    let mut along: Vec<(f64, f64)> = if kind == "movingAvg" {
        points
            .windows(period)
            .map(|window| {
                let sum: f64 = window.iter().map(|(_, y)| y).sum();
                (window[period - 1].0, sum / period as f64)
            })
            .collect()
    } else {
        let fit = fit.as_ref()?;
        let ends = |pick: fn(f64, f64) -> f64| points.iter().map(|(x, _)| *x).reduce(pick);
        let from = ends(f64::min)? - unit * number("backward").unwrap_or(0.0).max(0.0);
        let to = ends(f64::max)? + unit * number("forward").unwrap_or(0.0).max(0.0);
        (0..=TREND_STEPS)
            .map(|step| from + (to - from) * step as f64 / TREND_STEPS as f64)
            .map(|x| (x, fit.at(x)))
            .collect()
    };
    along.retain(|(x, y)| x.is_finite() && y.is_finite());
    along.truncate(budget.point_cap(along.len()));
    budget.spend_points(along.len());
    if along.is_empty() {
        return None;
    }
    let of = series
        .name
        .clone()
        .unwrap_or_else(|| format!("Series {}", position + 1));
    let name = child(line, "name").map(E::descendant_text);
    let label = child(line, "trendlineLbl");
    let offset = |axis: &str| {
        let layout = first_deep(label?, "manualLayout", 0)?;
        parse_number(val_attr(child(layout, axis)))
    };
    let written = label.and_then(|label| text_from_rich_text(child(label, "tx")));
    let code = label
        .and_then(|label| child(label, "numFmt"))
        .and_then(|format| format.attribute(None, "formatCode"))
        .map(decode_xstring);
    let shown = |name: &str| {
        child(line, name).is_some_and(|set| !matches!(val_attr(Some(set)), Some("0" | "false")))
    };
    let told = fit.map(|fit| {
        let mut lines = Vec::new();
        if shown("dispEq") {
            lines.push(fit.equation(code.as_deref()));
        }
        if shown("dispRSqr") {
            lines.push(format!("R² = {}", rounded(fit.fits, code.as_deref())));
        }
        lines.join("\n")
    });
    let own = line_or_black(line);
    let own = ChartLine {
        width_emu: own.width_emu.or(Some(THIN)),
        ..own
    };
    Some(ChartSeries {
        name: name.filter(|name| !name.is_empty()).or_else(|| {
            Some(match kind {
                "exp" => format!("Expon. ({of})"),
                "log" => format!("Log. ({of})"),
                "poly" => format!("Poly. ({of})"),
                "power" => format!("Power ({of})"),
                "movingAvg" => format!("{period} per. Mov. Avg. ({of})"),
                _ => format!("Linear ({of})"),
            })
        }),
        x_values: Some(along.iter().map(|(x, _)| *x).collect()),
        values: along.iter().map(|(_, y)| *y).collect(),
        color: Paint {
            fill: own.color.clone().unwrap_or_default(),
            line: Some(own),
            trend: Some(Trend {
                label: told
                    .filter(|told| !told.is_empty())
                    .map(|told| written.unwrap_or(told)),
                x: offset("x").unwrap_or(0.0),
                y: offset("y").unwrap_or(0.0),
            }),
            ..Paint::default()
        }
        .write(),
        data_labels: label.map(label_switches),
        ..ChartSeries::default()
    })
}

/// The curve with the least squares to some points. Each kind is a polynomial, some of them of logarithms.
struct Fit {
    /// The factors of the polynomial, that of the highest power last.
    factors: Vec<f64>,
    /// The same for x between -1 and 1: its middle, and the half of its range.
    scaled: Vec<f64>,
    middle: f64,
    half: f64,
    log_x: bool,
    log_y: bool,
    /// R².
    fits: f64,
}

impl Fit {
    fn new(
        kind: &str,
        points: &[(f64, f64)],
        order: usize,
        intercept: Option<f64>,
    ) -> Option<Self> {
        let log_x = matches!(kind, "log" | "power");
        let log_y = matches!(kind, "exp" | "power");
        let order = if kind == "poly" { order } else { 1 };
        let start = intercept
            .filter(|_| !log_x)
            .map(|start| if log_y { natural_log(start) } else { start });
        let points: Vec<(f64, f64)> = points
            .iter()
            .map(|(x, y)| {
                (
                    if log_x { natural_log(*x) } else { *x },
                    if log_y { natural_log(*y) } else { *y },
                )
            })
            .collect();
        if points.iter().any(|(x, y)| !x.is_finite() || !y.is_finite())
            || start.is_some_and(|start| !start.is_finite())
        {
            return None;
        }
        // Between -1 and 1, where high powers can be told apart.
        let low = points.iter().map(|(x, _)| *x).reduce(f64::min)?;
        let high = points.iter().map(|(x, _)| *x).reduce(f64::max)?;
        let (middle, half) = match start {
            Some(_) => (0.0, low.abs().max(high.abs())),
            None => ((low + high) / 2.0, (high - low) / 2.0),
        };
        if half <= 0.0 {
            return None;
        }
        // The factors that are free, and the equations for them.
        let first = usize::from(start.is_some());
        let size = order + 1 - first;
        let mut sums = vec![vec![0.0; size + 1]; size];
        for (x, y) in &points {
            let x = (x - middle) / half;
            let powers: Vec<f64> = (first..=order).map(|power| x.powi(power as i32)).collect();
            for (row, by) in sums.iter_mut().zip(&powers) {
                for (sum, power) in row.iter_mut().zip(&powers) {
                    *sum += by * power;
                }
                row[size] += by * (y - start.unwrap_or(0.0));
            }
        }
        let mut scaled = solve(sums)?;
        if let Some(start) = start {
            scaled.insert(0, start);
        }
        let mut factors = vec![0.0; order + 1];
        for factor in scaled.iter().rev() {
            for power in (0..=order).rev() {
                let lower = if power > 0 { factors[power - 1] } else { 0.0 };
                factors[power] = (lower - factors[power] * middle) / half;
            }
            factors[0] += factor;
        }
        let mut fit = Self {
            factors,
            scaled,
            middle,
            half,
            log_x,
            log_y,
            fits: 0.0,
        };
        let mean = points.iter().map(|(_, y)| y).sum::<f64>() / points.len() as f64;
        let around = start.unwrap_or(mean);
        let square = |value: f64| value * value;
        let missed: f64 = points.iter().map(|(x, y)| square(y - fit.near(*x))).sum();
        let spread: f64 = points.iter().map(|(_, y)| square(y - around)).sum();
        fit.fits = 1.0 - missed / spread;
        Some(fit)
    }

    fn near(&self, x: f64) -> f64 {
        let x = (x - self.middle) / self.half;
        self.scaled.iter().rev().fold(0.0, |sum, by| sum * x + by)
    }

    fn at(&self, x: f64) -> f64 {
        let y = self.near(if self.log_x { natural_log(x) } else { x });
        if self.log_y {
            fmath::pow(std::f64::consts::E, y)
        } else {
            y
        }
    }

    fn equation(&self, code: Option<&str>) -> String {
        let number = |value: f64| rounded(value, code);
        let (start, by) = (self.factors[0], self.factors[1]);
        if self.log_y {
            let start = number(fmath::pow(std::f64::consts::E, start));
            return match self.log_x {
                true => format!("y = {start}x^{}", number(by)),
                false => format!("y = {start}e^{}x", number(by)),
            };
        }
        let mut equation = String::new();
        for (power, factor) in self.factors.iter().enumerate().rev() {
            let size = number(factor.abs());
            if size == "0" {
                continue;
            }
            equation += match (equation.is_empty(), *factor < 0.0) {
                (true, false) => "",
                (true, true) => "-",
                (false, false) => " + ",
                (false, true) => " - ",
            };
            if power == 0 || size != "1" {
                equation += &size;
            }
            equation += match power {
                0 => "",
                1 if self.log_x => "ln(x)",
                1 => "x",
                2 => "x²",
                3 => "x³",
                4 => "x⁴",
                5 => "x⁵",
                _ => "x⁶",
            };
        }
        if equation.is_empty() {
            equation += "0";
        }
        format!("y = {equation}")
    }
}

/// As Excel has the numbers of an equation: five digits, and no more than four decimals.
fn rounded(value: f64, code: Option<&str>) -> String {
    if !value.is_finite() {
        return "#N/A".to_owned();
    }
    if let Some(code) = code.filter(|code| !code.eq_ignore_ascii_case("general")) {
        return format_as_cell(value, code, DateSystem::V1900);
    }
    let size = value.abs();
    let code = match size {
        _ if size != 0.0 && !(1e-4..1e6).contains(&size) => "0E+00",
        ..10.0 => "0.####",
        ..100.0 => "0.###",
        ..1000.0 => "0.##",
        ..10000.0 => "0.#",
        _ => "0",
    };
    let text = format_as_cell(value, code, DateSystem::V1900);
    text.trim_end_matches('.').to_owned()
}

fn natural_log(value: f64) -> f64 {
    fmath::log(value, std::f64::consts::E)
}

/// The unknowns of as many equations, each with its result last.
fn solve(mut rows: Vec<Vec<f64>>) -> Option<Vec<f64>> {
    let size = rows.len();
    for column in 0..size {
        let largest = (column..size)
            .max_by(|a, b| rows[*a][column].abs().total_cmp(&rows[*b][column].abs()))?;
        rows.swap(column, largest);
        // Fewer points than a curve of this order takes.
        if rows[column][column].abs() < 1e-9 {
            return None;
        }
        let pivot = rows[column].clone();
        for (index, row) in rows.iter_mut().enumerate() {
            if index != column {
                let by = row[column] / pivot[column];
                for (value, taken) in row.iter_mut().zip(&pivot) {
                    *value -= by * taken;
                }
            }
        }
    }
    Some(
        (0..size)
            .map(|row| rows[row][size] / rows[row][row])
            .collect(),
    )
}

/// The error bars of a series, upright and across.
fn error_bars<E: ChartXml>(
    element: &E,
    series: &ChartSeries,
    budget: &mut Budget,
) -> Vec<ErrorBars> {
    children(element, "errBars")
        .take(2)
        .filter_map(|bars| {
            let across = val_attr(child(bars, "errDir")) == Some("x");
            let values: Vec<f64> = match across {
                true => series.x_values.as_ref()?,
                false => &series.values,
            }
            .iter()
            .copied()
            .filter(|value| value.is_finite())
            .collect();
            let count = values.len() as f64;
            let mean = values.iter().sum::<f64>() / count;
            let squares: f64 = values.iter().map(|value| (value - mean).powi(2)).sum();
            let deviation = (squares / (count - 1.0)).sqrt();
            let amount = parse_number(val_attr(child(bars, "val")));
            let kind = val_attr(child(bars, "errValType")).unwrap_or("fixedVal");
            let mut amounts = |own: &str| match kind {
                "cust" => parse_num_cache(child(bars, own), budget),
                "stdErr" => vec![deviation / count.sqrt()],
                "stdDev" => vec![deviation * amount.unwrap_or(1.0)],
                "percentage" => vec![amount.unwrap_or(0.0) / 100.0],
                _ => vec![amount.unwrap_or(0.0)],
            };
            let sides = val_attr(child(bars, "errBarType"));
            Some(ErrorBars {
                across,
                line: line_or_black(bars),
                capped: child(bars, "noEndCap")
                    .is_none_or(|set| matches!(val_attr(Some(set)), Some("0" | "false"))),
                around: (kind == "stdDev").then_some(mean),
                relative: kind == "percentage",
                plus: if sides == Some("minus") {
                    Vec::new()
                } else {
                    amounts("plus")
                },
                minus: if sides == Some("plus") {
                    Vec::new()
                } else {
                    amounts("minus")
                },
            })
        })
        .collect()
}
