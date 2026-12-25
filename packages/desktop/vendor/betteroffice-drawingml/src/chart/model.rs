use serde::{Deserialize, Serialize};
use xlsx_model::DateSystem;

/// Stands among the values of a series for one that is missing but that a line goes on past. Other missing ones are NaN.
pub(super) const CONNECTED: f64 = f64::INFINITY;

/// Between the levels of a category's name, from the one next to the axis outwards. No XML can hold this character.
pub(super) const LEVELS: char = '\u{1f}';

/// Before the unit that an axis shows its numbers in, at the start of its number format. No format starts like this.
pub(super) const DISPLAY_UNIT: &str = "unit=";

/// A fill that is switched off, as the colour of a series or point.
pub(super) const CLEAR: &str = "#00000000";

/// How a series or point is painted. It is written into its colour, the only one of these that all hosts pass on.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Paint {
    pub fill: String,
    /// The outline of an area, or the line itself.
    pub line: Option<ChartLine>,
    /// The fill of its markers, if they have their own.
    pub marker: Option<String>,
    pub marker_line: Option<ChartLine>,
    /// The bars from the first line of a line chart to the last, if that is higher, and if it is lower. The first series
    /// has these, and the lines below.
    pub up: Option<(String, ChartLine)>,
    pub down: Option<(String, ChartLine)>,
    /// From the highest line to the lowest.
    pub high_low: Option<ChartLine>,
    /// From the highest line to the axis.
    pub drop: Option<ChartLine>,
    /// From each stacked bar to the next.
    pub joined: Option<ChartLine>,
    /// The table below the chart. The first series of the chart has it.
    pub table: Option<DataTable>,
    /// The axis goes along dates. The first series of a plot group has it, with the dates as its x values.
    pub dates: Option<DateSteps>,
    /// The series is a trend line.
    pub trend: Option<Trend>,
    /// The legend leaves it out.
    pub unlisted: bool,
}

impl Paint {
    pub fn read(color: &str) -> Self {
        let mut parts = color.split(ERRORS).next().unwrap_or_default().split(';');
        let mut paint = Self {
            fill: parts.next().unwrap_or_default().to_owned(),
            ..Self::default()
        };
        let bar = |bar: &str| {
            let (fill, line) = bar.split_once('|')?;
            Some((fill.to_owned(), ChartLine::read(line)))
        };
        for part in parts {
            match part.split_once('=') {
                Some(("line", line)) => paint.line = Some(ChartLine::read(line)),
                Some(("marker", fill)) => paint.marker = Some(fill.to_owned()),
                Some(("marker line", line)) => paint.marker_line = Some(ChartLine::read(line)),
                Some(("up", up)) => paint.up = bar(up),
                Some(("down", down)) => paint.down = bar(down),
                Some(("high low", line)) => paint.high_low = Some(ChartLine::read(line)),
                Some(("drop", line)) => paint.drop = Some(ChartLine::read(line)),
                Some(("joined", line)) => paint.joined = Some(ChartLine::read(line)),
                Some(("table", table)) => paint.table = DataTable::read(table),
                Some(("dates", dates)) => paint.dates = DateSteps::read(dates),
                Some(("trend", trend)) => paint.trend = Some(Trend::read(trend)),
                _ => paint.unlisted = true,
            }
        }
        paint
    }

    pub fn write(&self) -> String {
        let line = |name: &str, line: &Option<ChartLine>| {
            line.as_ref()
                .map(|line| format!(";{name}={}", line.write()))
                .unwrap_or_default()
        };
        let marker = self.marker.as_ref().map(|fill| format!(";marker={fill}"));
        let table = self.table.as_ref();
        let table = table.map(|table| format!(";table={}", table.write()));
        let dates = self.dates.map(|dates| format!(";dates={}", dates.write()));
        let trend = self.trend.as_ref();
        let trend = trend.map(|trend| format!(";trend={}", trend.write()));
        let bar = |name: &str, bar: &Option<(String, ChartLine)>| {
            bar.as_ref()
                .map(|(fill, line)| format!(";{name}={fill}|{}", line.write()))
                .unwrap_or_default()
        };
        format!(
            "{}{}{}{}{}{}{}{}{}{}{}{}{}",
            self.fill,
            line("line", &self.line),
            marker.unwrap_or_default(),
            line("marker line", &self.marker_line),
            bar("up", &self.up),
            bar("down", &self.down),
            line("high low", &self.high_low),
            line("drop", &self.drop),
            line("joined", &self.joined),
            table.unwrap_or_default(),
            dates.unwrap_or_default(),
            trend.unwrap_or_default(),
            if self.unlisted { ";unlisted" } else { "" },
        )
    }
}

/// The table with the values of all series below a chart, and which of its lines it has.
#[derive(Clone, Debug, PartialEq)]
pub struct DataTable {
    pub across: bool,
    pub upright: bool,
    pub outline: bool,
    /// The colours of the series stand beside their names.
    pub keys: bool,
    pub line: ChartLine,
    pub text: ChartTextProperties,
}

impl DataTable {
    fn read(table: &str) -> Option<Self> {
        let mut parts = table.split('|');
        let mut next = || parts.next();
        Some(Self {
            across: next()? == "true",
            upright: next()? == "true",
            outline: next()? == "true",
            keys: next()? == "true",
            line: ChartLine::read(next()?),
            text: ChartTextProperties {
                size_pt: next()?.parse().ok(),
                bold: next()?.parse().ok(),
                color: next().filter(|color| !color.is_empty()).map(str::to_owned),
                font: next().filter(|font| !font.is_empty()).map(str::to_owned),
                ..ChartTextProperties::default()
            },
        })
    }

    fn write(&self) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}",
            self.across,
            self.upright,
            self.outline,
            self.keys,
            self.line.write(),
            self.text
                .size_pt
                .map(|size| size.to_string())
                .unwrap_or_default(),
            self.text
                .bold
                .map(|bold| bold.to_string())
                .unwrap_or_default(),
            self.text.color.as_deref().unwrap_or_default(),
            self.text.font.as_deref().unwrap_or_default(),
        )
    }
}

/// What stands next to a trend line, and how far from its own place, as shares of the chart.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Trend {
    pub label: Option<String>,
    pub x: f64,
    pub y: f64,
}

/// The steps of an axis along dates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct DateSteps {
    /// What it counts in: each day, month or year has the same width.
    pub unit: DateUnit,
    /// From one label to the next, if the file says so.
    pub step: Option<(i64, DateUnit)>,
}

impl DateSteps {
    fn read(steps: &str) -> Option<Self> {
        let mut parts = steps.split(',');
        let unit = DateUnit::read(parts.next()?)?;
        let step = parts.next().and_then(|step| step.parse().ok());
        Some(Self {
            unit,
            step: step.zip(parts.next().and_then(DateUnit::read)),
        })
    }

    fn write(self) -> String {
        let step = self
            .step
            .map(|(step, unit)| format!(",{step},{}", unit.name()));
        format!("{}{}", self.unit.name(), step.unwrap_or_default())
    }
}

/// The last day that Excel knows, 31 December 9999.
pub(super) const LAST_DATE: f64 = 2_958_465.0;
/// 1 January 1970 in Excel, if 1900 had not had a 29 February there.
const UNIX_EPOCH: i64 = 25_568;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum DateUnit {
    Days,
    Months,
    Years,
}

impl DateUnit {
    pub fn read(name: &str) -> Option<Self> {
        [Self::Days, Self::Months, Self::Years]
            .into_iter()
            .find(|unit| unit.name() == name)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Days => "days",
            Self::Months => "months",
            Self::Years => "years",
        }
    }

    /// About how many days it has.
    pub fn days(self) -> f64 {
        match self {
            Self::Days => 1.0,
            Self::Months => 365.25 / 12.0,
            Self::Years => 365.25,
        }
    }

    /// The number of the day, month or year that a date is in.
    pub fn number(self, date: f64) -> Option<i64> {
        if !(1.0..LAST_DATE + 1.0).contains(&date) {
            return None;
        }
        let (year, month, _) = calendar(date);
        Some(match self {
            Self::Days => date as i64,
            Self::Months => year * 12 + month - 1,
            Self::Years => year,
        })
    }

    /// The first day of the day, month or year with that number.
    pub fn date(self, number: i64) -> f64 {
        match self {
            Self::Days => number as f64,
            Self::Months => date(number.div_euclid(12), number.rem_euclid(12) + 1, 1),
            Self::Years => date(number, 1, 1),
        }
    }

    /// The number of the day, month or year `count` times `step` after the one with the number `first`.
    pub fn later(self, first: i64, count: i64, step: Self) -> i64 {
        match (self, step) {
            (Self::Months, Self::Years) => first + 12 * count,
            (Self::Days, Self::Months | Self::Years) => {
                let (year, month, day) = calendar(first as f64);
                let months = if step == Self::Years { 12 } else { 1 };
                let month = Self::Months.date(year * 12 + month - 1 + count * months);
                // A month may not have that day.
                let days = calendar(month + 31.0).2;
                month as i64 + day.min(32 - days).max(1) - 1
            }
            _ => first + count,
        }
    }
}

/// The year, month and day of a date.
fn calendar(date: f64) -> (i64, i64, i64) {
    // Excel has a 29 February 1900, which there was not.
    let days = DateSystem::V1900.serial_to_unix_days(date);
    let day = days.unwrap_or(date as i64 - 1 - UNIX_EPOCH) + 719_468;
    let era = day.div_euclid(146_097);
    let day = day.rem_euclid(146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let day = day - (365 * year + year / 4 - year / 100);
    let month = (5 * day + 2) / 153;
    (
        year + era * 400 + i64::from(month >= 10),
        (month + 2) % 12 + 1,
        day - (153 * month + 2) / 5 + 1,
    )
}

/// The date of a year, month and day.
fn date(year: i64, month: i64, day: i64) -> f64 {
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let year = year.rem_euclid(400);
    let day = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day = era * 146_097 + year * 365 + year / 4 - year / 100 + day - 719_468 + UNIX_EPOCH;
    (day + i64::from(day >= 60)) as f64
}

impl Trend {
    fn read(trend: &str) -> Self {
        let mut parts = trend.splitn(3, ',');
        let mut number = || parts.next()?.parse().ok();
        Self {
            x: number().unwrap_or(0.0),
            y: number().unwrap_or(0.0),
            label: parts.next().map(str::to_owned),
        }
    }

    fn write(&self) -> String {
        let label = self.label.as_ref();
        let label = label.map(|label| format!(",{}", label.replace(';', ",")));
        format!("{},{}{}", self.x, self.y, label.unwrap_or_default())
    }
}

/// Error bars are the last thing after the colour of a series, as there may be a number for each of its points.
const ERRORS: &str = ";errors=";

#[derive(Clone, Debug, PartialEq)]
pub struct ErrorBars {
    /// From left to right in a scatter chart.
    pub across: bool,
    pub capped: bool,
    /// The amounts are shares of the values.
    pub relative: bool,
    pub line: ChartLine,
    /// All bars are around this value, not each around its own.
    pub around: Option<f64>,
    /// For each point, or one for all.
    pub plus: Vec<f64>,
    pub minus: Vec<f64>,
}

impl ErrorBars {
    pub fn read(color: &str) -> Vec<Self> {
        let numbers = |list: &str| list.split(',').filter_map(|n| n.parse().ok()).collect();
        color
            .split(ERRORS)
            .skip(1)
            .filter_map(|bars| {
                let mut parts = bars.split('|');
                let mut next = || parts.next();
                Some(Self {
                    across: next()? == "true",
                    capped: next()? == "true",
                    relative: next()? == "true",
                    line: ChartLine::read(next()?),
                    around: next()?.parse().ok(),
                    plus: numbers(next()?),
                    minus: numbers(next()?),
                })
            })
            .collect()
    }

    pub fn write(&self) -> String {
        let numbers = |list: &[f64]| {
            let list: Vec<_> = list.iter().map(f64::to_string).collect();
            list.join(",")
        };
        format!(
            "{ERRORS}{}|{}|{}|{}|{}|{}|{}",
            self.across,
            self.capped,
            self.relative,
            self.line.write(),
            self.around
                .map(|value| value.to_string())
                .unwrap_or_default(),
            numbers(&self.plus),
            numbers(&self.minus),
        )
    }
}

impl ChartLine {
    fn read(line: &str) -> Self {
        let mut parts = line.split(',');
        let color = parts.next().unwrap_or_default();
        Self {
            none: color == "none",
            color: color.starts_with('#').then(|| color.to_owned()),
            width_emu: parts.next().and_then(|width| width.parse().ok()),
            dash: parts.next().map(str::to_owned),
        }
    }

    fn write(&self) -> String {
        if self.none {
            return "none".to_owned();
        }
        let width = self.width_emu.map(|width| width.to_string());
        let dash = self.dash.as_ref().map(|dash| format!(",{dash}"));
        format!(
            "{},{}{}",
            self.color.as_deref().unwrap_or_default(),
            width.unwrap_or_default(),
            dash.unwrap_or_default(),
        )
    }
}

/// A parsed `c:chartSpace`, free of any host-package metadata.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartSpace {
    pub chart_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legend: Option<ChartLegend>,
    pub series: Vec<ChartSeries>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub axes: Option<ChartAxes>,
    pub plot_groups: Vec<ChartPlotGroup>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub axis_list: Option<Vec<ChartAxis>>,
    /// `c:txPr` on `c:chartSpace`: the root of chart text inheritance.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<ChartTextProperties>,
    /// `c:txPr` on `c:title`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_text: Option<ChartTextProperties>,
    /// `c:chartSpace/c:spPr`: the chart's own background paint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill: Option<ChartFill>,
    /// The border of the chart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<ChartLine>,
    /// `c:plotArea/c:spPr`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plot_fill: Option<ChartFill>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plot_line: Option<ChartLine>,
    /// `c:plotArea/c:layout/c:manualLayout`, when it places the inner plot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plot_layout: Option<ChartManualLayout>,
}

/// A `c:manualLayout` that places a chart part as fractions of the frame.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartManualLayout {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The fill of a `c:spPr`. Absent means the host paints its own default.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ChartFill {
    /// `a:noFill`: nothing is painted, so whatever sits behind shows through.
    None,
    Solid {
        color: String,
    },
    /// `a:pattFill`, kept as its two colours: no host paints a hatch yet.
    Pattern {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        foreground: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        background: Option<String>,
    },
    /// `a:gradFill`, kept as its stop colours.
    Gradient {
        colors: Vec<String>,
    },
    /// Another fill, such as `a:blipFill`, painted in the host's default.
    Unsupported,
}

/// The `a:ln` of a `c:spPr`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartLine {
    /// `a:ln/a:noFill`: the outline is declared and switched off.
    pub none: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// `a:ln/@w`, in EMU.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width_emu: Option<f64>,
    /// `a:ln/a:prstDash`, unless the line is solid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dash: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChartLegend {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<String>,
    pub visible: bool,
    /// `c:overlay`: the legend sits on the plot instead of taking a band of it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub overlay: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<ChartTextProperties>,
}

/// Run properties read off a `c:txPr`, all optional so an absent one inherits.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartTextProperties {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_pt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// `a:defRPr/@spc`, in points: tracking added after every cluster.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spacing_pt: Option<f64>,
}

impl ChartTextProperties {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// `self` over `base`, field by field.
    pub fn over(self, base: &Self) -> Self {
        Self {
            font: self.font.or_else(|| base.font.clone()),
            size_pt: self.size_pt.or(base.size_pt),
            bold: self.bold.or(base.bold),
            italic: self.italic.or(base.italic),
            color: self.color.or_else(|| base.color.clone()),
            spacing_pt: self.spacing_pt.or(base.spacing_pt),
        }
    }
}

/// A cell the sheet left blank has no number. It travels as `null`, because
/// JSON has no NaN and the plot has to keep the blank in place to line the
/// values up with their categories.
pub mod blank_numbers {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S: Serializer>(values: &[f64], serializer: S) -> Result<S::Ok, S::Error> {
        values
            .iter()
            .map(|value| value.is_finite().then_some(*value))
            .collect::<Vec<_>>()
            .serialize(serializer)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<f64>, D::Error> {
        Ok(Vec::<Option<f64>>::deserialize(deserializer)?
            .into_iter()
            .map(|value| value.unwrap_or(f64::NAN))
            .collect())
    }

    pub mod optional {
        use serde::{Deserialize, Deserializer, Serialize, Serializer};

        pub fn serialize<S: Serializer>(
            values: &Option<Vec<f64>>,
            serializer: S,
        ) -> Result<S::Ok, S::Error> {
            values
                .as_ref()
                .map(|values| {
                    values
                        .iter()
                        .map(|value| value.is_finite().then_some(*value))
                        .collect::<Vec<_>>()
                })
                .serialize(serializer)
        }

        pub fn deserialize<'de, D: Deserializer<'de>>(
            deserializer: D,
        ) -> Result<Option<Vec<f64>>, D::Error> {
            Ok(
                Option::<Vec<Option<f64>>>::deserialize(deserializer)?.map(|values| {
                    values
                        .into_iter()
                        .map(|value| value.unwrap_or(f64::NAN))
                        .collect()
                }),
            )
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartSeries {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub categories: Vec<String>,
    #[serde(with = "blank_numbers")]
    pub values: Vec<f64>,
    pub color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category_formula: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_formula: Option<String>,
    /// `c:val/c:numRef/c:numCache/c:formatCode`: the format the values were
    /// cached with, which source-linked data labels read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub axis_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub points: Option<Vec<ChartPoint>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grouping: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<ChartMarker>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub smooth: Option<bool>,
    /// `c:xVal` of a scatter or bubble series.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "blank_numbers::optional"
    )]
    pub x_values: Option<Vec<f64>>,
    /// `c:bubbleSize` of a bubble series.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "blank_numbers::optional"
    )]
    pub bubble_sizes: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_labels: Option<ChartDataLabels>,
    /// `c:ser/c:spPr/a:ln`: the stroke of this series' own line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<ChartLine>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChartMarker {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChartPoint {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explosion: Option<f64>,
    pub color: String,
}

/// A `c:dLbls`, every switch optional so an unset one inherits its parent.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartDataLabels {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_value: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_category_name: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_series_name: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_percent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_legend_key: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_bubble_size: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub separator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<ChartTextProperties>,
    /// Per-point `c:dLbl` overrides; never nested further.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub points: Option<Vec<ChartPointLabel>>,
}

/// One `c:dLbl`: an index plus the switches that override the series default.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartPointLabel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<f64>,
    /// Literal `c:tx` text, which replaces every composed field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// `c:tx` split at its `a:fld` boundaries, when it has any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs: Option<Vec<ChartLabelRun>>,
    pub labels: ChartDataLabels,
}

/// A piece of a `c:tx` label: text the deck wrote, or a field PowerPoint
/// recomputes from the point every time it draws.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChartLabelRun {
    Text(String),
    /// `a:fld/@type`, e.g. `VALUE` or `CATEGORYNAME`.
    Field(String),
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartPlotGroup {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chart_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grouping: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overlap: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gap_width: Option<f64>,
    pub axis_ids: Vec<String>,
    pub series: Vec<ChartSeries>,
    pub vary_colors: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_slice_angle: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hole_size: Option<f64>,
    pub show_data_labels: bool,
    /// `c:scatterStyle`: `lineMarker`, `marker`, `smoothMarker`, `line`, `smooth`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scatter_style: Option<String>,
    /// `c:radarStyle`: `standard`, `marker`, `filled`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub radar_style: Option<String>,
    /// `c:bubbleScale`, a percentage of the default bubble size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bubble_scale: Option<f64>,
    /// `c:sizeRepresents`: `area` or `w`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_represents: Option<String>,
    /// `c:wireframe` of a surface chart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wireframe: Option<bool>,
    /// `c:hiLowLines` of a stock or line chart.
    #[serde(default)]
    pub hi_low_lines: bool,
    /// `c:upDownBars` of a stock or line chart.
    #[serde(default)]
    pub up_down_bars: bool,
    /// `c:marker` of a line chart, which switches every series marker off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marker: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_labels: Option<ChartDataLabels>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChartAxes {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<ChartAxis>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<ChartAxis>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChartAxis {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    pub axis_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cross_axis_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crosses: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crosses_at: Option<f64>,
    /// `c:crossBetween`: `midCat` puts the points on the category ticks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cross_between: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub major_unit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minor_unit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logarithmic_base: Option<f64>,
    pub reversed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub major_tick_mark: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minor_tick_mark: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tick_label_position: Option<String>,
    pub hidden: bool,
    #[serde(default)]
    pub major_gridlines: bool,
    #[serde(default)]
    pub minor_gridlines: bool,
    /// `c:majorGridlines/c:spPr/a:ln`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub major_gridline_line: Option<ChartLine>,
    /// `c:minorGridlines/c:spPr/a:ln`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minor_gridline_line: Option<ChartLine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<ChartTextProperties>,
    /// `c:spPr/a:ln` of this axis: the rule drawn along the plot's edge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<ChartLine>,
}
