//! Format-neutral chart geometry: a chart plus a rectangle in, an ordered
//! [`PlotOp`] stream out. Hosts translate the ops into their own primitives.

mod dates;
mod table;

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::GeometryPathCommand;
use crate::fmath;

use super::model::{
    CLEAR, CONNECTED, ChartLine, ChartSpace, DISPLAY_UNIT, ErrorBars, LEVELS, Paint,
};
use dates::{DateAxis, emit_date_labels};
use table::TableFit;
use xlsx_model::{CellValue, DateSystem};

pub const CHART_AXIS_COLOR: &str = "#666666";
pub const CHART_GRID_COLOR: &str = "#D9D9D9";
pub const CHART_TEXT_COLOR: &str = "#222222";
pub const CHART_BACKGROUND_COLOR: &str = "#FFFFFF";
/// The size Office gives a marker whose `c:marker` names none, in points.
const DEFAULT_MARKER_PT: f64 = 7.0;
const EMU_PER_PIXEL: f64 = 9525.0;
/// Keeps a nonsense `a:ln/@w` from drawing a rule across the whole chart.
const MAX_LINE_PX: f64 = 16.0;
/// The width a series line is drawn at when its `c:spPr` declares none.
const DEFAULT_SERIES_LINE_PX: f64 = 2.0;
pub const CHART_SERIES_COLORS: [&str; 8] = [
    "#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5", "#70AD47", "#264478", "#9E480E",
];
/// The font family every chart text falls back to when `c:txPr` names none.
pub const CHART_FONT_FAMILY: &str = "Calibri, sans-serif";
pub const CHART_LABEL_SIZE_PX: f64 = 10.0;
pub const CHART_TITLE_SIZE_PX: f64 = 13.0;

/// The label font of a chart whose `c:txPr` says nothing.
pub fn chart_label_font() -> PlotFont {
    PlotFont {
        weight: 400,
        size_px: CHART_LABEL_SIZE_PX,
        family: CHART_FONT_FAMILY.to_owned(),
        italic: false,
        letter_spacing_px: 0.0,
    }
}

/// The title font of a chart whose `c:txPr` says nothing.
pub fn chart_title_font() -> PlotFont {
    PlotFont {
        weight: 600,
        size_px: CHART_TITLE_SIZE_PX,
        family: CHART_FONT_FAMILY.to_owned(),
        italic: false,
        letter_spacing_px: 0.0,
    }
}

/// Hard ceiling on the ops one chart may emit, whatever its data length.
pub const MAX_PLOT_OPS: usize = 100_000;
/// Hard ceiling on the data points one chart may index or scan for its range.
pub const MAX_PLOT_DATA_SCAN: usize = 200_000;
/// Hard ceiling on the plot groups one chart may draw.
pub const MAX_PLOT_GROUPS: usize = 64;
/// Hard ceiling on the series one chart may draw, across all its plot groups.
pub const MAX_PLOT_SERIES: usize = 1_024;
/// Hard ceiling on the ticks one axis may place, whatever unit it asks for.
pub const MAX_PLOT_AXIS_TICKS: usize = 64;
/// Hard ceiling on the cells one surface chart may band.
pub const MAX_PLOT_SURFACE_CELLS: usize = 16_384;
/// Hard ceiling on the per-point `c:dLbl` overrides one series may carry.
pub const MAX_PLOT_DATA_LABELS: usize = 4_096;
/// Hard ceiling on the vertices one area or radar polygon may carry.
pub const MAX_PLOT_POLYGON_POINTS: usize = 8_192;
/// Coordinates are clamped here so every emitted op stays finite.
pub const MAX_PLOT_COORD: f64 = 1e9;

const MAX_LABEL_CHARS: usize = 120;
const MAX_LEGEND_ENTRIES: usize = 8;
const AXIS_HEADER: f64 = 18.0;
/// A side legend's swatch edge, the gap after it, and its row pitch, in ems
/// of the legend text, as PowerPoint draws them.
const LEGEND_KEY_EM: f64 = 0.53;
const LEGEND_KEY_GAP_EM: f64 = 0.32;
const LEGEND_PITCH_EM: f64 = 1.53;
/// How far a text row's baseline sits below the middle of its swatch, in ems.
const LEGEND_BASELINE_EM: f64 = 0.24;
/// The gap between a side legend and the plot, in ems of the legend text.
const LEGEND_PLOT_GAP_EM: f64 = 1.0;
/// The chart area's inner margin, plus the legend's own inset inside it.
const LEGEND_EDGE: f64 = 13.0;
/// A top or bottom legend's row height and the gap between its entries, in
/// ems of the legend text.
const LEGEND_ROW_EM: f64 = 1.4;
const LEGEND_ENTRY_GAP_EM: f64 = 0.65;
/// The smallest plot an automatic layout leaves room for.
const MIN_PLOT: f64 = 24.0;
/// Room for wider fallback fonts in unmeasured label boxes.
const LABEL_TEXT_SLACK: f64 = LEGEND_EDGE;
/// The space a title or a top or bottom legend keeps from the plot's labels.
const BAND_GAP: f64 = 12.0;
/// A title's line height and the depth of its baseline below the line's top,
/// in ems.
const TITLE_LINE_EM: f64 = 1.22;
const TITLE_ASCENT_EM: f64 = 0.95;
const MAX_TITLE_LINES: usize = 12;
const MAX_DASHES: usize = 20_000;
/// How far the end of an error bar reaches to each side.
const ERROR_CAP: f64 = 3.5;

#[derive(Clone, Debug, PartialEq)]
pub struct PlotFont {
    pub weight: u16,
    pub size_px: f64,
    pub family: String,
    pub italic: bool,
    /// `a:defRPr/@spc` in pixels, added after every cluster.
    pub letter_spacing_px: f64,
}

impl PlotFont {
    /// CSS `font` shorthand, for hosts that paint through a browser.
    pub fn css(&self) -> String {
        let style = if self.italic { "italic " } else { "" };
        format!("{style}{} {}px {}", self.weight, self.size_px, self.family)
    }
}

/// One `c:txPr`, every field optional so an unset one inherits.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotTextStyle<'a> {
    pub font: Option<&'a str>,
    pub size_pt: Option<f64>,
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub color: Option<&'a str>,
    pub spacing_pt: Option<f64>,
}

impl<'a> PlotTextStyle<'a> {
    /// `self` over `base`, for the chart-scope style a scoped one inherits.
    fn over(self, base: PlotTextStyle<'a>) -> Self {
        Self {
            font: self.font.or(base.font),
            size_pt: self.size_pt.or(base.size_pt),
            bold: self.bold.or(base.bold),
            italic: self.italic.or(base.italic),
            color: self.color.or(base.color),
            spacing_pt: self.spacing_pt.or(base.spacing_pt),
        }
    }

    /// The style resolved against a default size and weight.
    fn resolve(self, size_px: f64, weight: u16) -> ResolvedText {
        ResolvedText {
            font: PlotFont {
                weight: match self.bold {
                    Some(true) => 700,
                    Some(false) => 400,
                    None => weight,
                },
                size_px: self
                    .size_pt
                    .filter(|size| size.is_finite() && *size > 0.0)
                    .map(|size| (size * 4.0 / 3.0).clamp(1.0, 400.0))
                    .unwrap_or(size_px),
                family: self
                    .font
                    .filter(|font| !font.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| CHART_FONT_FAMILY.to_owned()),
                italic: self.italic.unwrap_or(false),
                letter_spacing_px: self
                    .spacing_pt
                    .filter(|spacing| spacing.is_finite())
                    .map(|spacing| (spacing * 4.0 / 3.0).clamp(-400.0, 400.0))
                    .unwrap_or(0.0),
            },
            color: self
                .color
                .filter(|color| !color.is_empty())
                .map(hex)
                .unwrap_or_else(|| CHART_TEXT_COLOR.to_owned()),
        }
    }
}

/// What one text op paints with.
#[derive(Clone, Debug, PartialEq)]
struct ResolvedText {
    font: PlotFont,
    color: String,
}

/// Chart-scope `c:txPr` plus the scopes that inherit from it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotChartText<'a> {
    pub chart: PlotTextStyle<'a>,
    pub title: PlotTextStyle<'a>,
    pub legend: PlotTextStyle<'a>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PlotStroke {
    pub color: String,
    pub width: f64,
}

/// Text alignment within the op's box.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PlotTextAlign {
    /// `x` is the left edge of the run.
    #[default]
    Start,
    /// The run is centred in `x .. x + width`.
    Center,
}

/// One draw instruction, in the same coordinate space as the input rectangle.
#[derive(Clone, Debug, PartialEq)]
pub enum PlotOp {
    Rect {
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        fill: String,
    },
    Text {
        text: String,
        x: f64,
        baseline_y: f64,
        width: f64,
        font: PlotFont,
        color: String,
        align: PlotTextAlign,
        /// Clockwise turn about the text box's own centre. `0.0` for all but a
        /// value-axis title, which PowerPoint stands on its side.
        rotation_deg: f64,
    },
    Line {
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        color: String,
        width: f64,
    },
    Path {
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        commands: Vec<GeometryPathCommand>,
        fill: String,
        stroke: Option<PlotStroke>,
    },
}

/// Receives plot ops in order and returns whether plotting may continue.
pub trait PlotSink {
    fn accepts_more(&mut self) -> bool {
        true
    }

    fn measure_text(&mut self, _text: &str, _font: &PlotFont) -> Option<f64> {
        None
    }

    fn push_op(&mut self, op: PlotOp) -> bool;

    /// Whether the sink anchors text at its exact right edge, consulted before layout.
    fn anchors_text_end(&self) -> bool {
        false
    }

    /// Draws Start text with exact right edge `x + width` and an estimated left edge.
    fn push_end_aligned_text(&mut self, op: PlotOp) -> bool {
        self.push_op(op)
    }

    /// Whether the host draws a text op at its `rotation_deg`. One that keeps
    /// every label flat gets a turned title laid out flat instead.
    fn turns_text(&self) -> bool {
        false
    }
}

impl PlotSink for Vec<PlotOp> {
    fn push_op(&mut self, op: PlotOp) -> bool {
        self.push(op);
        true
    }

    fn turns_text(&self) -> bool {
        true
    }
}

/// What the geometry reads off a chart. Distinct from [`ChartSpace`], which is
/// the parse-fidelity model: hosts may inject per-point values and labels that
/// never appear in the chart part. Borrows its host's strings and data.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlotChart<'a> {
    pub chart_type: &'a str,
    pub title: Option<&'a str>,
    pub legend: Option<PlotLegend<'a>>,
    pub value_axis: Option<PlotAxisRange>,
    pub axis_titles: PlotAxisTitles<'a>,
    pub series: Vec<PlotSeries<'a>>,
    pub plot_groups: Vec<PlotGroup<'a>>,
    /// `c:txPr` at chart, title and legend scope.
    pub text: PlotChartText<'a>,
    /// Every `c:catAx`, `c:valAx`, `c:dateAx` and `c:serAx` of the plot area,
    /// in document order, so a plot group can find the axis it names.
    pub axes: Vec<PlotAxis<'a>>,
    /// `c:chartSpace/c:spPr`: the chart's own ground.
    pub fill: Option<PlotFill<'a>>,
    /// The chart as parsed, for its layout and what lies behind the plot. A host without it has neither.
    pub plot_layout: Option<&'a ChartSpace>,
}

/// The paint of a `c:spPr`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PlotFill<'a> {
    None,
    Solid(&'a str),
    Pattern {
        foreground: Option<&'a str>,
        background: Option<&'a str>,
    },
    Gradient(&'a [String]),
    /// A fill the geometry cannot paint: the chart's default ground stands in.
    Unsupported,
}

/// The `a:ln` of a `c:spPr`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotLine<'a> {
    pub none: bool,
    pub color: Option<&'a str>,
    pub width_emu: Option<f64>,
}

/// Axis titles, drawn horizontally because [`PlotOp::Text`] has no rotation.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotAxisTitles<'a> {
    pub category: Option<&'a str>,
    pub value: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotLegend<'a> {
    pub position: Option<&'a str>,
    pub visible: Option<bool>,
    /// `c:overlay`: the legend sits on the plot instead of taking a band of it.
    pub overlay: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotAxisRange {
    pub min: Option<f64>,
    pub max: Option<f64>,
}

/// Which family of values an axis carries; charts key their scales off it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PlotAxisKind {
    #[default]
    Category,
    Value,
    Date,
    Series,
}

impl PlotAxisKind {
    pub fn from_name(name: &str) -> Self {
        match name {
            "value" => Self::Value,
            "date" => Self::Date,
            "series" => Self::Series,
            _ => Self::Category,
        }
    }
}

/// One `c:catAx`, `c:valAx`, `c:dateAx` or `c:serAx`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotAxis<'a> {
    pub id: Option<&'a str>,
    pub kind: PlotAxisKind,
    pub range: PlotAxisRange,
    pub log_base: Option<f64>,
    pub reversed: bool,
    pub major_unit: Option<f64>,
    pub minor_unit: Option<f64>,
    pub major_tick_mark: Option<&'a str>,
    pub minor_tick_mark: Option<&'a str>,
    /// `c:tickLblPos`.
    pub tick_label_position: Option<&'a str>,
    pub major_gridlines: bool,
    pub minor_gridlines: bool,
    /// `c:majorGridlines/c:spPr/a:ln`.
    pub major_gridline: Option<PlotLine<'a>>,
    /// `c:minorGridlines/c:spPr/a:ln`.
    pub minor_gridline: Option<PlotLine<'a>>,
    /// `c:crossBetween`: `midCat` puts the points on the category ticks.
    pub cross_between: Option<&'a str>,
    pub number_format: Option<&'a str>,
    pub position: Option<&'a str>,
    pub title: Option<&'a str>,
    pub hidden: bool,
    /// `c:txPr` on this axis.
    pub text: PlotTextStyle<'a>,
    /// `c:spPr/a:ln` on this axis.
    pub line: Option<PlotLine<'a>>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlotGroup<'a> {
    pub chart_type: Option<&'a str>,
    pub grouping: Option<&'a str>,
    pub series: Vec<PlotSeries<'a>>,
    pub overlap: Option<f64>,
    pub gap_width: Option<f64>,
    pub hole_size: Option<f64>,
    pub first_slice_angle: Option<f64>,
    pub vary_colors: bool,
    pub scatter_style: Option<&'a str>,
    pub radar_style: Option<&'a str>,
    pub bubble_scale: Option<f64>,
    pub size_represents: Option<&'a str>,
    pub wireframe: Option<bool>,
    pub hi_low_lines: bool,
    pub up_down_bars: bool,
    /// `c:marker` of a line chart: `Some(false)` switches every marker off.
    pub markers: Option<bool>,
    pub axis_ids: Vec<&'a str>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlotSeries<'a> {
    pub name: Option<&'a str>,
    pub categories: &'a [String],
    pub values: &'a [f64],
    pub color: Option<&'a str>,
    pub points: Vec<PlotPoint<'a>>,
    pub grouping: Option<&'a str>,
    pub marker: Option<PlotMarker>,
    /// `c:xVal` of a scatter or bubble series; empty means categorical x.
    pub x_values: &'a [f64],
    /// `c:bubbleSize` of a bubble series.
    pub bubble_sizes: &'a [f64],
    pub smooth: bool,
    /// This series' `c:dLbls`, already merged over its plot group's.
    pub labels: Option<PlotDataLabels<'a>>,
    /// This series' own `c:spPr/a:ln`.
    pub line: Option<PlotLine<'a>>,
    /// `c:val/c:numRef/c:numCache/c:formatCode`: the format the values were
    /// cached with.
    pub value_format: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotPoint<'a> {
    pub index: Option<usize>,
    pub value: Option<f64>,
    pub color: Option<&'a str>,
    pub marker: Option<PlotMarker>,
    /// Literal label text, which wins over anything [`PlotDataLabels`] would
    /// compose.
    pub label: Option<&'a str>,
    /// The same `c:tx` split at its fields, when it holds any.
    pub label_runs: Option<&'a [super::model::ChartLabelRun]>,
    /// `c:explosion`, a percentage of the pie radius.
    pub explosion: Option<f64>,
    /// This point's cascade-resolved `c:dLbl`.
    pub labels: Option<PlotDataLabels<'a>>,
}

/// A resolved `c:dLbls`: which fields a label shows and where it sits.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotDataLabels<'a> {
    pub show_value: bool,
    pub show_category_name: bool,
    pub show_series_name: bool,
    pub show_percent: bool,
    pub show_legend_key: bool,
    pub show_bubble_size: bool,
    pub separator: Option<&'a str>,
    /// `c:dLblPos`: `ctr`, `inEnd`, `inBase`, `outEnd`, `bestFit`, `l`, `r`,
    /// `t` or `b`.
    pub position: Option<&'a str>,
    pub number_format: Option<&'a str>,
    /// `c:txPr` on this `c:dLbls`.
    pub text: PlotTextStyle<'a>,
}

impl PlotDataLabels<'_> {
    /// Whether any field would compose into text.
    pub fn shows_anything(&self) -> bool {
        self.show_value
            || self.show_category_name
            || self.show_series_name
            || self.show_percent
            || self.show_bubble_size
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlotMarker {
    pub size: Option<f64>,
    pub symbol: Option<PlotMarkerSymbol>,
}

/// A `c:symbol`. An unset symbol keeps the square the geometry has always
/// drawn; `Auto` cycles Excel's automatic sequence by series index.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlotMarkerSymbol {
    Auto,
    None,
    Circle,
    Dash,
    Diamond,
    Dot,
    Plus,
    Square,
    Star,
    Triangle,
    X,
}

impl PlotMarkerSymbol {
    pub fn from_name(name: &str) -> Option<Self> {
        Some(match name {
            "auto" => Self::Auto,
            "none" => Self::None,
            "circle" => Self::Circle,
            "dash" => Self::Dash,
            "diamond" => Self::Diamond,
            "dot" => Self::Dot,
            "plus" => Self::Plus,
            "square" => Self::Square,
            "star" => Self::Star,
            "triangle" => Self::Triangle,
            "x" => Self::X,
            _ => return None,
        })
    }

    /// What `auto` resolves to for the `index`th series.
    fn resolved(self, index: usize) -> Self {
        const CYCLE: [PlotMarkerSymbol; 8] = [
            PlotMarkerSymbol::Diamond,
            PlotMarkerSymbol::Square,
            PlotMarkerSymbol::Triangle,
            PlotMarkerSymbol::X,
            PlotMarkerSymbol::Star,
            PlotMarkerSymbol::Dot,
            PlotMarkerSymbol::Plus,
            PlotMarkerSymbol::Dash,
        ];
        match self {
            Self::Auto => CYCLE[index % CYCLE.len()],
            symbol => symbol,
        }
    }
}

impl<'a> From<&'a ChartSpace> for PlotChart<'a> {
    fn from(space: &'a ChartSpace) -> Self {
        Self {
            chart_type: &space.chart_type,
            title: space.title.as_deref(),
            // A chart draws a legend only where it carries a `c:legend`;
            // without one PowerPoint gives the plot the whole frame.
            legend: Some(space.legend.as_ref().map_or(
                PlotLegend {
                    position: None,
                    visible: Some(false),
                    overlay: false,
                },
                |legend| PlotLegend {
                    position: legend.position.as_deref(),
                    visible: Some(legend.visible),
                    overlay: legend.overlay,
                },
            )),
            value_axis: space
                .axes
                .as_ref()
                .and_then(|axes| axes.value.as_ref())
                .map(|axis| PlotAxisRange {
                    min: axis.min,
                    max: axis.max,
                }),
            axis_titles: PlotAxisTitles {
                category: space
                    .axes
                    .as_ref()
                    .and_then(|axes| axes.category.as_ref())
                    .and_then(|axis| axis.title.as_deref()),
                value: space
                    .axes
                    .as_ref()
                    .and_then(|axes| axes.value.as_ref())
                    .and_then(|axis| axis.title.as_deref()),
            },
            series: space
                .series
                .iter()
                .map(|series| plot_series_from_model(series, None))
                .collect(),
            plot_groups: space
                .plot_groups
                .iter()
                .map(|group| PlotGroup {
                    chart_type: group.chart_type.as_deref(),
                    grouping: group.grouping.as_deref(),
                    series: group
                        .series
                        .iter()
                        .map(|series| plot_series_from_model(series, group.data_labels.as_ref()))
                        .collect(),
                    overlap: group.overlap,
                    gap_width: group.gap_width,
                    hole_size: group.hole_size,
                    first_slice_angle: group.first_slice_angle,
                    vary_colors: group.vary_colors,
                    scatter_style: group.scatter_style.as_deref(),
                    radar_style: group.radar_style.as_deref(),
                    bubble_scale: group.bubble_scale,
                    size_represents: group.size_represents.as_deref(),
                    wireframe: group.wireframe,
                    hi_low_lines: group.hi_low_lines,
                    up_down_bars: group.up_down_bars,
                    markers: group.marker,
                    axis_ids: group.axis_ids.iter().map(String::as_str).collect(),
                })
                .collect(),
            axes: space
                .axis_list
                .iter()
                .flatten()
                .map(plot_axis_from_model)
                .collect(),
            text: PlotChartText {
                chart: plot_text_from_model(space.text.as_ref()),
                title: plot_text_from_model(space.title_text.as_ref()),
                legend: plot_text_from_model(
                    space
                        .legend
                        .as_ref()
                        .and_then(|legend| legend.text.as_ref()),
                ),
            },
            fill: space.fill.as_ref().map(plot_fill_from_model),
            plot_layout: Some(space),
        }
    }
}

pub(super) fn plot_fill_from_model(fill: &super::model::ChartFill) -> PlotFill<'_> {
    match fill {
        super::model::ChartFill::None => PlotFill::None,
        super::model::ChartFill::Solid { color } => PlotFill::Solid(color),
        super::model::ChartFill::Pattern {
            foreground,
            background,
        } => PlotFill::Pattern {
            foreground: foreground.as_deref(),
            background: background.as_deref(),
        },
        super::model::ChartFill::Gradient { colors } => PlotFill::Gradient(colors),
        super::model::ChartFill::Unsupported => PlotFill::Unsupported,
    }
}

fn plot_text_from_model(text: Option<&super::model::ChartTextProperties>) -> PlotTextStyle<'_> {
    text.map(|text| PlotTextStyle {
        font: text.font.as_deref(),
        size_pt: text.size_pt,
        bold: text.bold,
        italic: text.italic,
        color: text.color.as_deref(),
        spacing_pt: text.spacing_pt,
    })
    .unwrap_or_default()
}

fn plot_axis_from_model(axis: &super::model::ChartAxis) -> PlotAxis<'_> {
    PlotAxis {
        id: axis.id.as_deref(),
        kind: PlotAxisKind::from_name(&axis.axis_type),
        range: PlotAxisRange {
            min: axis.min,
            max: axis.max,
        },
        log_base: axis.logarithmic_base,
        reversed: axis.reversed,
        major_unit: axis.major_unit,
        minor_unit: axis.minor_unit,
        major_tick_mark: axis.major_tick_mark.as_deref(),
        minor_tick_mark: axis.minor_tick_mark.as_deref(),
        tick_label_position: axis.tick_label_position.as_deref(),
        major_gridlines: axis.major_gridlines,
        minor_gridlines: axis.minor_gridlines,
        major_gridline: axis.major_gridline_line.as_ref().map(plot_line_from_model),
        minor_gridline: axis.minor_gridline_line.as_ref().map(plot_line_from_model),
        cross_between: axis.cross_between.as_deref(),
        number_format: axis.number_format.as_deref(),
        position: axis.position.as_deref(),
        title: axis.title.as_deref(),
        hidden: axis.hidden,
        text: plot_text_from_model(axis.text.as_ref()),
        line: axis.line.as_ref().map(plot_line_from_model),
    }
}

fn plot_line_from_model(line: &ChartLine) -> PlotLine<'_> {
    PlotLine {
        none: line.none,
        color: line.color.as_deref(),
        width_emu: line.width_emu,
    }
}

fn plot_series_from_model<'a>(
    series: &'a super::model::ChartSeries,
    group_labels: Option<&'a super::model::ChartDataLabels>,
) -> PlotSeries<'a> {
    let mut labels = plot_labels_from_model(None, series.data_labels.as_ref(), None, group_labels);
    // A label that names no format is source-linked, so it reads the one the
    // values were cached with — that is what makes 0.86 read as 86% (#797).
    let cached = series.value_format.as_deref();
    if let Some(spec) = labels.as_mut()
        && spec.number_format.is_none()
    {
        spec.number_format = cached;
    }
    let mut points: Vec<PlotPoint<'a>> = series
        .points
        .iter()
        .flatten()
        .filter_map(|point| {
            Some(PlotPoint {
                index: match point.index {
                    Some(index) => Some(point_index(index)?),
                    None => None,
                },
                color: Some(&point.color),
                explosion: point.explosion,
                labels,
                ..PlotPoint::default()
            })
        })
        .collect();
    merge_point_labels(&mut points, group_labels, series.data_labels.as_ref());
    for point in &mut points {
        if let Some(spec) = point.labels.as_mut()
            && spec.number_format.is_none()
        {
            spec.number_format = cached;
        }
    }
    PlotSeries {
        name: series.name.as_deref(),
        categories: &series.categories,
        values: &series.values,
        color: Some(&series.color),
        points,
        grouping: series.grouping.as_deref(),
        marker: series.marker.as_ref().map(plot_marker_from_model),
        x_values: series.x_values.as_deref().unwrap_or_default(),
        bubble_sizes: series.bubble_sizes.as_deref().unwrap_or_default(),
        smooth: series.smooth.unwrap_or(false),
        labels,
        line: series.line.as_ref().map(|line| PlotLine {
            none: line.none,
            color: line.color.as_deref(),
            width_emu: line.width_emu,
        }),
        value_format: cached,
    }
}

/// Resolves the four-level `c:dLbls` cascade.
fn plot_labels_from_model<'a>(
    series_point: Option<&'a super::model::ChartDataLabels>,
    series: Option<&'a super::model::ChartDataLabels>,
    group_point: Option<&'a super::model::ChartDataLabels>,
    group: Option<&'a super::model::ChartDataLabels>,
) -> Option<PlotDataLabels<'a>> {
    let levels = [series_point, series, group_point, group];
    levels.iter().copied().flatten().next()?;
    let flag = |read: fn(&super::model::ChartDataLabels) -> Option<bool>| {
        levels
            .iter()
            .copied()
            .find_map(|labels| labels.and_then(read))
    };
    if flag(|labels| labels.delete) == Some(true) {
        return None;
    }
    let switch =
        |read: fn(&super::model::ChartDataLabels) -> Option<bool>| flag(read).unwrap_or(false);
    let text = |read: fn(&super::model::ChartDataLabels) -> Option<&str>| {
        levels
            .iter()
            .copied()
            .find_map(|labels| labels.and_then(read))
    };
    let mut style = PlotTextStyle::default();
    for labels in levels.iter().rev().flatten() {
        style = plot_text_from_model(labels.text.as_ref()).over(style);
    }
    Some(PlotDataLabels {
        show_value: switch(|labels| labels.show_value),
        show_category_name: switch(|labels| labels.show_category_name),
        show_series_name: switch(|labels| labels.show_series_name),
        show_percent: switch(|labels| labels.show_percent),
        show_legend_key: switch(|labels| labels.show_legend_key),
        show_bubble_size: switch(|labels| labels.show_bubble_size),
        separator: text(|labels| labels.separator.as_deref()),
        position: text(|labels| labels.position.as_deref()),
        number_format: text(|labels| labels.number_format.as_deref()),
        text: style,
    })
}

/// Folds cascade-resolved `c:dLbl` overrides into `points`.
fn merge_point_labels<'a>(
    points: &mut Vec<PlotPoint<'a>>,
    group: Option<&'a super::model::ChartDataLabels>,
    series: Option<&'a super::model::ChartDataLabels>,
) {
    let group_overrides = group
        .and_then(|labels| labels.points.as_deref())
        .unwrap_or_default();
    let series_overrides = series
        .and_then(|labels| labels.points.as_deref())
        .unwrap_or_default();
    let mut group_points = HashMap::new();
    for over in group_overrides.iter().take(MAX_PLOT_DATA_LABELS) {
        if let Some(index) = over.index.and_then(point_index) {
            group_points.entry(index).or_insert(over);
        }
    }
    let mut series_points = HashSet::new();
    let wildcard = points.iter().position(|point| point.index.is_none());
    for over in series_overrides.iter().take(MAX_PLOT_DATA_LABELS) {
        let Some(index) = over.index.and_then(point_index) else {
            continue;
        };
        series_points.insert(index);
        merge_point_label(
            points,
            wildcard,
            index,
            group_points.get(&index).copied(),
            Some(over),
            group,
            series,
        );
    }
    let mut merged_group_points = HashSet::new();
    for over in group_overrides.iter().take(MAX_PLOT_DATA_LABELS) {
        let Some(index) = over.index.and_then(point_index) else {
            continue;
        };
        if !series_points.contains(&index) && merged_group_points.insert(index) {
            merge_point_label(points, wildcard, index, Some(over), None, group, series);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn merge_point_label<'a>(
    points: &mut Vec<PlotPoint<'a>>,
    wildcard: Option<usize>,
    index: usize,
    group_point: Option<&'a super::model::ChartPointLabel>,
    series_point: Option<&'a super::model::ChartPointLabel>,
    group: Option<&'a super::model::ChartDataLabels>,
    series: Option<&'a super::model::ChartDataLabels>,
) {
    let resolved = plot_labels_from_model(
        series_point.map(|point| &point.labels),
        series,
        group_point.map(|point| &point.labels),
        group,
    );
    let label = resolved.and_then(|_| {
        series_point
            .and_then(|point| point.text.as_deref())
            .or_else(|| group_point.and_then(|point| point.text.as_deref()))
    });
    let label_runs = resolved.and_then(|_| {
        series_point
            .and_then(|point| point.runs.as_deref())
            .or_else(|| group_point.and_then(|point| point.runs.as_deref()))
    });
    let labels = Some(resolved.unwrap_or_default());
    if let Some(slot) = points
        .iter()
        .position(|point| point.index == Some(index))
        .filter(|slot| wildcard.is_none_or(|wildcard| *slot <= wildcard))
    {
        points[slot].label = label;
        points[slot].label_runs = label_runs;
        points[slot].labels = labels;
        return;
    }
    let mut point = PlotPoint {
        index: Some(index),
        label,
        label_runs,
        labels,
        ..PlotPoint::default()
    };
    match wildcard {
        Some(wildcard) => {
            point.color = points[wildcard].color;
            point.marker = points[wildcard].marker;
            points.insert(wildcard, point);
        }
        None => points.push(point),
    }
}

fn plot_marker_from_model(marker: &super::model::ChartMarker) -> PlotMarker {
    PlotMarker {
        size: marker.size,
        symbol: marker
            .symbol
            .as_deref()
            .and_then(PlotMarkerSymbol::from_name),
    }
}

/// A `c:idx` that is a usable point index: an in-range non-negative integer.
/// Anything else is dropped rather than coerced, which would silently alias
/// point 0 or match every point.
fn point_index(index: f64) -> Option<usize> {
    (index.is_finite() && index >= 0.0 && index.fract() == 0.0 && index <= f64::from(u32::MAX))
        .then_some(index as usize)
}

/// Non-finite coordinates become zero and finite ones are clamped, so a
/// degenerate rectangle cannot produce NaN or infinite output.
fn finite(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(-MAX_PLOT_COORD, MAX_PLOT_COORD)
    } else {
        0.0
    }
}

/// Draw ops for `chart` inside `rect`, back to front, into `sink`.
pub fn plot_chart_into<S: PlotSink + ?Sized>(chart: &PlotChart<'_>, rect: PlotRect, sink: &mut S) {
    let (x, y, width, height) = (
        finite(rect.x),
        finite(rect.y),
        finite(rect.w),
        finite(rect.h),
    );
    let ops = &mut Emitter {
        sink,
        remaining: MAX_PLOT_OPS,
        estimated_text: false,
    };
    let scan = &mut ScanBudget::new();
    let chart_text = chart.text.chart;
    let label_style = &chart_text.resolve(CHART_LABEL_SIZE_PX, 400);
    let legend_style = &chart
        .text
        .legend
        .over(chart_text)
        .resolve(CHART_LABEL_SIZE_PX, 400);

    match chart.fill {
        Some(PlotFill::None) => {}
        fill => {
            let ground = fill.and_then(plot_fill_color);
            push_rect(
                ops,
                x,
                y,
                width,
                height,
                ground.as_deref().unwrap_or(CHART_BACKGROUND_COLOR),
            );
        }
    }

    let title_h = if let Some(title) = chart.title.filter(|s| !s.is_empty()) {
        let mut style = chart
            .text
            .title
            .over(chart_text)
            .resolve(CHART_TITLE_SIZE_PX, 600);
        let room = (width - 2.0 * CHART_PAD).max(0.0);
        let full = style.font.size_px;
        let mut lines: Vec<String> = Vec::new();
        for count in 1..=MAX_TITLE_LINES {
            // A title never takes more than half the chart: past that its type
            // shrinks to the band.
            let fits = (height / 2.0 - CHART_PAD - BAND_GAP) / (TITLE_LINE_EM * count as f64);
            style.font.size_px = full.min(fits.max(1.0));
            // Bold text is a little wider than the estimate.
            let title = broken(ops, title, room * 0.95, &style);
            lines = title.split('\n').map(str::to_owned).collect();
            if lines.len() <= count {
                break;
            }
        }
        let size = style.font.size_px;
        for (index, line) in lines.iter().enumerate() {
            push_text_aligned(
                ops,
                line,
                x + CHART_PAD,
                y + CHART_PAD + (TITLE_ASCENT_EM + TITLE_LINE_EM * index as f64) * size,
                room,
                &style,
                TextAnchor::Center,
            );
        }
        CHART_PAD + TITLE_LINE_EM * size * lines.len() as f64 + BAND_GAP
    } else {
        CHART_PAD
    };

    let (views, trends): (Vec<_>, Vec<_>) = plotted_views(chart, scan)
        .into_iter()
        .map(|views| {
            let series = |view: &SeriesView<'_>| !is_trend(view.series);
            views.into_iter().partition::<Vec<_>, _>(series)
        })
        .unzip();
    let mut families = plot_families(chart, &views, label_style);
    for (family, trends) in families.iter_mut().zip(&trends) {
        family.trends = trends;
    }
    let primary_category_axis = families
        .iter()
        .filter(|family| !family.secondary)
        .find_map(|family| family.category_axis);
    let category_labels_governed = primary_category_axis.is_some_and(|axis| {
        axis.hidden || matches!(axis.tick_label_position, Some("none" | "low" | "high"))
    });
    for family in &mut families {
        family.suppress_category_labels = family.secondary
            && category_labels_governed
            && family.category_axis.is_none_or(|axis| {
                primary_category_axis.is_some_and(|primary| std::ptr::eq(axis, primary))
            });
    }
    // Secondary values without a category axis of their own have the first one.
    let axis = |family: &PlotFamily<'_>| {
        let own = family.category_axis;
        let axis = own.filter(|axis| !(family.secondary && axis.hidden));
        axis.or(primary_category_axis)
            .map(|axis| std::ptr::from_ref(axis).cast::<()>())
    };
    // Families on the same value axis share its scale, and the first of them draws it.
    for index in 0..families.len() {
        let family = families[index];
        let shares = |other: &&PlotFamily<'_>| {
            (family.stacking() == Stacking::Percent) == (other.stacking() == Stacking::Percent)
                && match (family.axis, other.axis) {
                    (Some(axis), Some(other)) => std::ptr::eq(axis, other),
                    (axis, other) => axis.is_none() && other.is_none(),
                }
        };
        let axis_drawn = families[..index].iter().any(|other| shares(&other));
        let range = families
            .iter()
            .filter(shares)
            .map(|family| data_range(*family))
            .reduce(|a, b| (a.0.min(b.0), a.1.max(b.1)));
        let count = families
            .iter()
            .filter(|other| !other.measured_across() && axis(other) == axis(&family))
            .map(|family| family.count())
            .max();
        families[index].count = count.unwrap_or(0);
        families[index].range = range;
        families[index].axis_drawn = axis_drawn;
        families[index].name_room = width / 2.0 / (outer_levels(family).len() + 1) as f64;
        families[index].suppress_category_labels |= axis_drawn;
    }
    let dates: Vec<_> = families
        .iter()
        .map(|family| {
            let shared = |other: &&PlotFamily<'_>| {
                !family.measured_across() && !other.measured_across() && axis(other) == axis(family)
            };
            DateAxis::new(
                &families
                    .iter()
                    .copied()
                    .filter(|other| shared(&other))
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    for (family, dates) in families.iter_mut().zip(&dates) {
        family.dates = dates.as_ref();
    }
    let table = TableFit::new(ops, &families, width);
    let table_height = table.as_ref().map_or(0.0, |table| table.height);
    for family in &mut families {
        family.below_labels = table_height;
    }
    // Every family on the primary axes hangs its labels off the one plot, so
    // each side takes the widest band any of them needs.
    let mut bands = families
        .iter()
        .copied()
        .filter(|family| has_axes(family.chart_type))
        .filter_map(|family| axis_bands(ops, Some(family), width, primary_category_axis))
        .reduce(|a, b| AxisBands {
            left: a.left.max(b.left),
            top: a.top.max(b.top),
            right: a.right.max(b.right),
            bottom: a.bottom.max(b.bottom),
            overhang: a.overhang.max(b.overhang),
        })
        .unwrap_or_else(|| axis_bands(ops, None, width, None).unwrap());
    if let Some(table) = &table {
        bands.left = bands.left.max(table.names_width + CHART_PAD);
        bands.bottom += table.height;
    }
    // The titles of upright value axes that are not turned lie side by side above the plot.
    let turned = ops.sink.turns_text();
    let flat_titles = families
        .iter()
        .copied()
        .filter(|family| {
            has_axes(family.chart_type)
                && !family.transposed()
                && !family.axis_drawn
                && (family.secondary || !turned)
                && family
                    .axis_titles
                    .value
                    .is_some_and(|title| !title.is_empty())
        })
        .collect::<Vec<_>>();
    let axis_header = if has_transposed_category_title(chart)
        || !flat_titles.is_empty()
        || secondary_value_axis(chart, true).is_some_and(legacy_secondary_labels)
    {
        AXIS_HEADER
    } else {
        0.0
    };
    // A legend `c:overlay` puts on the plot takes no band of its own: the plot
    // keeps the whole frame and the legend is drawn over it.
    let legend_reserves = chart.legend.as_ref().is_none_or(|legend| !legend.overlay);
    // The least height the plot and the labels hung off it take beside a
    // legend that reserves its band.
    let plot_floor = legend_reserves.then(|| {
        if families.iter().any(|family| has_axes(family.chart_type)) {
            MIN_PLOT + axis_header + bands.top + bands.bottom
        } else {
            MIN_PLOT + CHART_PAD
        }
    });
    let legend_position = chart
        .legend
        .as_ref()
        .and_then(|legend| legend.position)
        .unwrap_or("right");
    let legend = legend_band(
        chart,
        legend_position,
        PlotRect {
            x,
            y,
            w: width,
            h: height,
        },
        title_h,
        plot_floor,
        legend_style,
        ops,
    );
    // A side legend keeps an em of its text between itself and the plot.
    let legend_gap = legend_style.font.size_px * LEGEND_PLOT_GAP_EM;
    let (reserve_left, reserve_right) = match &legend {
        Some(band) if !band.horizontal && legend_reserves && !band.rows.is_empty() => {
            if legend_position == "left" {
                (band.x + band.w + legend_gap - x, 0.0)
            } else {
                (0.0, x + width - band.x + legend_gap)
            }
        }
        _ => (0.0, 0.0),
    };
    let legend_h = match &legend {
        Some(band) if band.horizontal && legend_reserves => band.h,
        _ => 0.0,
    };
    let secondary_w = if secondary_value_axis(chart, false).is_some_and(legacy_secondary_labels) {
        if ops.sink.anchors_text_end() {
            families
                .iter()
                .copied()
                .filter(|family| family.secondary && !family.transposed())
                .map(|family| secondary_axis_band(ops, family))
                .fold(38.0, f64::max)
        } else {
            38.0
        }
    } else {
        0.0
    };
    let band_top = if legend_position == "top" && legend_h > 0.0 {
        legend_h + BAND_GAP
    } else {
        0.0
    };
    let right_margin = if reserve_right > 0.0 {
        bands.overhang
    } else {
        CHART_PAD + bands.right
    };
    let top = title_h;
    let region_x = x + reserve_left.min(width);
    let region_w = (width - reserve_left - reserve_right).max(0.0);
    let gutter = if ops.sink.anchors_text_end() && ops.estimated_text {
        bands
            .left
            .min((region_w - right_margin - secondary_w - MIN_PLOT).max(0.0))
    } else {
        bands.left
    };
    let plot_x = x + reserve_left + gutter;
    let region_y = y + top + band_top;
    // A row legend keeps its gap from the region on either edge, and the far
    // edge keeps the chart margin, so the pie is the same size above or below.
    let region_bottom = if legend_h <= 0.0 {
        y + height
    } else if legend_position == "bottom" {
        y + height - CHART_PAD - legend_h - BAND_GAP
    } else {
        y + height - CHART_PAD
    };
    let region_h = (region_bottom - region_y).max(0.0);
    let plot = match chart.plot_layout.and_then(|space| space.plot_layout) {
        // The deck placed the inner plot itself; honouring it is what keeps
        // manually sized charts where PowerPoint draws them (#797).
        Some(manual) => PlotArea {
            x: x + manual.x * width,
            y: y + manual.y * height,
            w: (manual.w * width).max(24.0),
            h: (manual.h * height).max(24.0),
            gutter,
        },
        None => {
            let plot_y = region_y + axis_header + bands.top;
            let bottom = if legend_position == "bottom" && legend_h > 0.0 {
                legend_h + BAND_GAP
            } else {
                0.0
            };
            let plot_y = plot_y.min(y + height);
            let plot_w = (region_w - gutter - right_margin - secondary_w).max(MIN_PLOT);
            let broken = families
                .iter()
                .map(|family| LabelFit::new(ops, *family, plot_w).broken_height)
                .fold(0.0, f64::max);
            PlotArea {
                x: plot_x,
                y: plot_y,
                w: plot_w,
                h: (y + height - bottom - bands.bottom - broken - plot_y).max(0.0),
                gutter,
            }
        }
    };

    if let Some(space) = chart.plot_layout
        && families.iter().any(|family| has_axes(family.chart_type))
    {
        let fill = space.plot_fill.as_ref().map(plot_fill_from_model);
        push_box(
            ops,
            [plot.x, plot.y, plot.w, plot.h],
            &fill.and_then(plot_fill_color).unwrap_or(CLEAR.to_owned()),
            space.plot_line.clone().and_then(outline),
        );
    }
    for family in &flat_titles {
        let style = family.scoped(family.axis.map(|axis| axis.text).unwrap_or_default());
        let left = plot.x - plot.gutter + 4.0;
        let room = (plot.x + plot.w + secondary_w - left).max(0.0);
        let width = room / flat_titles.len() as f64;
        push_text_aligned(
            ops,
            family.axis_titles.value.unwrap_or_default(),
            if family.secondary {
                left + room - width
            } else {
                left
            },
            plot.y - 0.5 * style.font.size_px - 5.0,
            width,
            &style,
            if family.secondary {
                TextAnchor::End
            } else {
                TextAnchor::Start
            },
        );
    }
    for &family in &families {
        if ops.exhausted() {
            break;
        }
        emit_family(ops, family, plot, region_x, region_y, region_w, region_h);
        emit_trends(ops, family, plot, (width, height));
    }
    if let Some(table) = table {
        table.emit(ops, &families, plot);
    }

    if let Some(band) = legend {
        emit_legend(ops, chart, band, legend_style);
    }
    if let Some(stroke) = chart
        .plot_layout
        .and_then(|space| outline(space.line.clone()?))
    {
        let half = stroke.width / 2.0;
        let edges = [
            x + half,
            y + half,
            width - stroke.width,
            height - stroke.width,
        ];
        push_box(ops, edges, CLEAR, Some(stroke));
    }
}

/// Every family the chart plots, in draw order, each over its own views.
fn plot_families<'a>(
    chart: &'a PlotChart<'a>,
    views: &'a [Vec<SeriesView<'a>>],
    label: &'a ResolvedText,
) -> Vec<PlotFamily<'a>> {
    let chart_text = chart.text.chart;
    if chart.plot_groups.is_empty() {
        return views
            .first()
            .map(|series| PlotFamily {
                chart_type: chart.chart_type,
                series,
                value_axis: chart.value_axis,
                axis_titles: chart.axis_titles,
                group: None,
                chart_text,
                label,
                axis: None,
                x_axis: None,
                category_axis: chart
                    .axes
                    .iter()
                    .find(|axis| axis.kind != PlotAxisKind::Value),
                secondary: false,
                suppress_category_labels: false,
                range: None,
                axis_drawn: false,
                name_room: f64::INFINITY,
                trends: &[],
                count: 0,
                below_labels: 0.0,
                dates: None,
            })
            .into_iter()
            .collect();
    }
    let primary = primary_value_axis(chart);
    chart
        .plot_groups
        .iter()
        .zip(views)
        .map(|(group, series)| {
            let (x_axis, axis) = group_value_axes(chart, group);
            let category_axis = group_category_axis(chart, group);
            let legacy_axes = chart.axes.is_empty() && group.axis_ids.is_empty();
            PlotFamily {
                chart_type: group.chart_type.unwrap_or(chart.chart_type),
                series,
                value_axis: legacy_axes.then_some(chart.value_axis).flatten(),
                axis_titles: if legacy_axes {
                    chart.axis_titles
                } else {
                    PlotAxisTitles {
                        category: category_axis.and_then(|axis| axis.title),
                        value: axis.and_then(|axis| axis.title),
                    }
                },
                group: Some(group),
                chart_text,
                label,
                axis,
                x_axis,
                category_axis,
                secondary: match (axis, primary) {
                    (Some(axis), Some(primary)) => axis.id != primary.id,
                    _ => false,
                },
                suppress_category_labels: false,
                range: None,
                axis_drawn: false,
                name_room: f64::INFINITY,
                trends: &[],
                count: 0,
                below_labels: 0.0,
                dates: None,
            }
        })
        .collect()
}

fn has_axes(chart_type: &str) -> bool {
    !matches!(chart_type, "pie" | "doughnut" | "ofPie" | "radar")
}

/// The chart area's inner margin, as PowerPoint leaves it.
const CHART_PAD: f64 = 9.5;
/// How far the plot keeps from an edge nothing hangs over.
const PLOT_INSET: f64 = 4.6;
/// The length of a tick, which the gap between an axis and its labels spans.
const TICK_LEN: f64 = 7.0;
/// The rest of that gap, in ems of the label text.
const LABEL_GAP_EM: f64 = 0.6;
/// The band an axis title takes beside its labels, in ems of its text.
const AXIS_TITLE_EM: f64 = 1.4;
/// Line pitch of a label that wraps onto more lines, in ems.
const LABEL_LINE_EM: f64 = 1.2;
/// Ascent of the line box Office centres a data label by, in ems.
const DATA_LABEL_ASCENT_EM: f64 = 0.95;
/// Descent of the line box Office centres a data label by, in ems.
const DATA_LABEL_DESCENT_EM: f64 = 0.27;
/// How far Office stands a bar's data label off the edge it names (6 pt),
/// measured from the text itself.
const DATA_LABEL_BAR_GAP: f64 = 8.0;
/// How far Office stands a column's data label off the edge it names
/// (4.5 pt), measured from its line box.
const DATA_LABEL_COLUMN_GAP: f64 = 6.0;

/// Space between an axis line and the near edge of its labels.
fn label_gap(style: &ResolvedText) -> f64 {
    TICK_LEN + LABEL_GAP_EM * style.font.size_px
}

/// The first baseline of labels hung below `edge`.
fn baseline_below(edge: f64, style: &ResolvedText) -> f64 {
    edge + label_gap(style) + 0.75 * style.font.size_px
}

/// The baseline that centres one line of `style` on `middle`.
fn baseline_centred(middle: f64, style: &ResolvedText) -> f64 {
    middle + 0.25 * style.font.size_px
}

/// How far the plot sits in from each edge of the space it is given, so its
/// axis labels fit beside it.
struct AxisBands {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    /// How far the last value label hangs past the plot's far end.
    overhang: f64,
}

fn axis_labels_hidden(axis: Option<&PlotAxis<'_>>) -> bool {
    axis.is_some_and(|axis| axis.hidden || axis.tick_label_position == Some("none"))
}

fn axis_labels_far(
    axis: Option<&PlotAxis<'_>>,
    crossing: Option<&PlotAxis<'_>>,
    default: bool,
) -> bool {
    match axis.and_then(|axis| axis.tick_label_position) {
        Some("low") => crossing.is_some_and(|axis| axis.reversed),
        Some("high") => !crossing.is_some_and(|axis| axis.reversed),
        _ => default,
    }
}

fn category_baseline(
    family: PlotFamily<'_>,
    plot: PlotArea,
    style: &ResolvedText,
    lines: usize,
) -> f64 {
    if axis_labels_far(family.category_axis, family.axis, false) {
        plot.y
            - label_gap(style)
            - 0.25 * style.font.size_px
            - LABEL_LINE_EM * style.font.size_px * lines.saturating_sub(1) as f64
    } else {
        baseline_below(plot.y + plot.h, style)
    }
}

/// How the labels under a plot fit side by side, as in Excel: one that is wider
/// than its category continues on the next line, and where that is not enough,
/// only every so manieth category has its label.
struct LabelFit {
    slot: f64,
    every: usize,
    lines: usize,
    /// What the lines that this adds take below the plot.
    broken_height: f64,
}

impl LabelFit {
    fn new<S: PlotSink + ?Sized>(
        ops: &mut Emitter<'_, S>,
        family: PlotFamily<'_>,
        extent: f64,
    ) -> Self {
        let count = family.count().max(1);
        let slot = extent / count as f64;
        let mut fit = LabelFit {
            slot,
            every: 1,
            lines: 1,
            broken_height: 0.0,
        };
        if family.suppress_category_labels
            || matches!(family.chart_type, "scatter" | "bubble")
            || axis_labels_hidden(family.category_axis)
        {
            return fit;
        }
        let style = &family.category_text();
        if let Some(dates) = family.dates {
            let labels = dates.labels(ops, family, extent);
            let lines = labels.iter().map(|(_, label)| label.split('\n').count());
            fit.lines = lines.max().unwrap_or(1);
            fit.broken_height = (fit.lines - 1) as f64 * style.font.size_px * LABEL_LINE_EM;
            return fit;
        }
        if family.transposed() {
            // The names are one above the other.
            fit.lines = (0..count.min(MAX_PLOT_DATA_SCAN))
                .map(|index| bar_name(ops, family, index, style).split('\n').count())
                .max()
                .unwrap_or(1);
            let height = LABEL_LINE_EM * style.font.size_px * fit.lines as f64;
            fit.every = (height * 0.8 / slot).ceil().max(1.0) as usize;
            return fit;
        }
        let (mut widths, mut added) = (Vec::new(), 0);
        // A sample is enough for a chart with thousands of points.
        let sampled = count / 500 + 1;
        for index in (0..count).step_by(sampled) {
            let own = category_label(family.series, index);
            let label = fit.broken(ops, &own, style);
            fit.lines = fit.lines.max(label.split('\n').count());
            added = added.max(label.split('\n').count() - own.split('\n').count());
            widths.push(widest_line(ops, &label, style));
        }
        fit.every = labels_apart(&widths, slot, sampled);
        // In a table, each has a cell.
        if family.below_labels > 0.0 && widths.iter().all(|width| *width <= slot) {
            fit.every = 1;
        }
        fit.broken_height = added as f64 * style.font.size_px * LABEL_LINE_EM;
        fit
    }

    fn broken<S: PlotSink + ?Sized>(
        &self,
        ops: &mut Emitter<'_, S>,
        label: &str,
        style: &ResolvedText,
    ) -> String {
        broken(ops, label, self.slot - LABELS_GAP, style)
    }

    /// The room for a label, centred on its category.
    fn room(&self) -> f64 {
        2.0 * self.slot * self.every as f64
    }
}

const LABELS_GAP: f64 = 4.0;

/// A name on as many lines as it takes to be no wider than this, unless one of its words is.
fn broken<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    label: &str,
    width: f64,
    style: &ResolvedText,
) -> String {
    let mut lines: Vec<String> = Vec::new();
    for own in label.split('\n') {
        let mut line = String::new();
        for word in own.split_whitespace() {
            let longer = format!("{line} {word}").trim().to_owned();
            if line.is_empty() || drawn_width(&longer, style, ops) <= width {
                line = longer;
            } else {
                lines.push(std::mem::replace(&mut line, word.to_owned()));
            }
        }
        lines.push(line);
    }
    lines.join("\n")
}

/// The name beside a category of a bar chart.
fn bar_name<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    index: usize,
    style: &ResolvedText,
) -> String {
    broken(
        ops,
        &category_label(family.series, index),
        family.name_room,
        style,
    )
}

/// How many places of this width to go from one label to the next, so that none touches it.
fn labels_apart(widths: &[f64], slot: f64, sampled: usize) -> usize {
    let fits = |every: &usize| {
        let next = widths.iter().skip((every / sampled).max(1));
        widths
            .iter()
            .zip(next)
            .all(|(a, b)| (a + b) / 2.0 + LABELS_GAP <= slot * *every as f64)
    };
    (1..widths.len() * sampled)
        .find(fits)
        .unwrap_or(widths.len() * sampled)
        .max(1)
}

/// The width of a label as it is drawn, for charts that can't measure it too.
fn drawn_width<S: PlotSink + ?Sized>(
    label: &str,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
) -> f64 {
    let calibri = |c: char| match FALLBACK_ADVANCES.get((c as usize).wrapping_sub(0x20)) {
        Some(advance) => f64::from(*advance) / 1000.0,
        None => fallback_advance(c),
    };
    // Other fonts are mostly wider.
    let advance = if style.font.family.contains("Calibri") {
        calibri
    } else {
        fallback_advance
    };
    measured_text_width(label, style, ops)
        .unwrap_or_else(|| estimated_width(label, &style.font, advance))
}

/// How far the last of the labels below a plot reaches beyond it.
fn last_label_overhang<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    width: f64,
) -> f64 {
    let style = &family.category_text();
    let count = family.count().max(1) - 1;
    let reversed = family.category_axis.is_some_and(|axis| axis.reversed);
    let label = match family.dates {
        Some(dates) if reversed => dates.labels(ops, family, width).into_iter().next(),
        Some(dates) => dates.labels(ops, family, width).pop(),
        None => {
            let fit = LabelFit::new(ops, family, width);
            let last = if reversed {
                0
            } else {
                count - count % fit.every
            };
            let label = fit.broken(ops, &category_label(family.series, last), style);
            Some((last as i64, label))
        }
    };
    let Some((place, label)) = label else {
        return 0.0;
    };
    let half = widest_line(ops, &label, style) / 2.0;
    let at = slot_middle(family, place as f64);
    let beyond = if reversed { at } else { 1.0 - at };
    (half - beyond * width).max(0.0)
}

fn widest_line<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    label: &str,
    style: &ResolvedText,
) -> f64 {
    let widths = label.split('\n').map(|line| drawn_width(line, style, ops));
    widths.fold(0.0, f64::max)
}

/// The bands a family's drawn axis labels need.
fn axis_bands<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: Option<PlotFamily<'_>>,
    width: f64,
    primary_category_axis: Option<&PlotAxis<'_>>,
) -> Option<AxisBands> {
    let empty = AxisBands {
        left: CHART_PAD + PLOT_INSET,
        top: PLOT_INSET,
        right: PLOT_INSET,
        bottom: CHART_PAD + PLOT_INSET,
        overhang: 0.0,
    };
    let Some(family) = family else {
        return Some(empty);
    };
    let scatter = matches!(family.chart_type, "scatter" | "bubble");
    let value_labels = !axis_labels_hidden(family.axis)
        && (!family.secondary
            || family
                .axis
                .is_some_and(|axis| matches!(axis.tick_label_position, Some("low" | "high"))));
    let scatter_x_labels = scatter && !axis_labels_hidden(family.x_axis);
    let category_labels = !scatter
        && !axis_labels_hidden(family.category_axis)
        && (!family.secondary
            || (!family.suppress_category_labels
                && family.category_axis.is_some_and(|axis| {
                    primary_category_axis.is_none_or(|primary| !std::ptr::eq(axis, primary))
                })
                && !family.series.is_empty()
                && category_count(family.series) > 0));
    if family.secondary && !value_labels && !scatter_x_labels && !category_labels {
        return None;
    }
    let value_style = family.scoped(family.axis.map(|axis| axis.text).unwrap_or_default());
    let values: Vec<f64> = if !value_labels {
        Vec::new()
    } else {
        let scale = value_scale(family);
        let format = family.axis.and_then(|axis| axis.number_format);
        axis_ticks(scale, family.axis.and_then(|axis| axis.major_unit))
            .into_iter()
            .map(|value| axis_text_width(&scale.format(value, format), &value_style, ops))
            .collect()
    };
    let category_style = family.category_text();
    let count = family.count().min(MAX_PLOT_DATA_SCAN);
    let category_axis = family.x_axis.or(family.category_axis);
    let categories: Vec<String> = if !category_labels {
        Vec::new()
    } else {
        (0..count)
            .map(|index| match family.transposed() {
                true => bar_name(ops, family, index, &category_style),
                false => category_label(family.series, index),
            })
            .collect()
    };
    let widest = |ops: &mut Emitter<'_, S>| {
        categories
            .iter()
            .flat_map(|label| label.split('\n'))
            .map(|line| axis_text_width(line.trim(), &category_style, ops))
            .fold(0.0, f64::max)
    };
    let lines = categories
        .iter()
        .map(|label| label.split('\n').count())
        .max()
        .unwrap_or(0);
    let hung = |style: &ResolvedText, lines: usize| {
        CHART_PAD
            + label_gap(style)
            + style.font.size_px * (1.0 + LABEL_LINE_EM * lines.saturating_sub(1) as f64)
    };
    let widest_value = values.iter().copied().fold(0.0, f64::max);
    let outer = if category_labels {
        outer_levels(family)
    } else {
        Vec::new()
    };
    let titled = |title: Option<&str>| {
        if title.is_some_and(|title| !title.is_empty()) {
            AXIS_TITLE_EM * value_style.font.size_px
        } else {
            0.0
        }
    };
    let (value_title, category_title) = (
        if family.secondary || !family.transposed() && !ops.sink.turns_text() {
            0.0
        } else {
            titled(family.axis_titles.value)
        },
        if family.secondary {
            0.0
        } else {
            titled(family.axis_titles.category)
        },
    );
    let mut bands = if family.transposed() {
        let overhang = values.last().map_or(0.0, |width| width / 2.0);
        AxisBands {
            left: category_title
                + if categories.is_empty() {
                    empty.left
                } else {
                    CHART_PAD
                        + widest(ops)
                        + label_gap(&category_style)
                        + outer
                            .iter()
                            .map(|level| level_width(ops, family, level, &category_style))
                            .sum::<f64>()
                },
            top: PLOT_INSET,
            right: PLOT_INSET + overhang,
            bottom: value_title
                + if values.is_empty() {
                    empty.bottom
                } else {
                    hung(&value_style, 1)
                },
            overhang,
        }
    } else {
        // A scatter's x labels sit centred on their ticks, so the last one
        // hangs half its width past the plot.
        let x_overhang = if category_labels {
            last_label_overhang(ops, family, width)
        } else if scatter_x_labels {
            let scale = scatter_x_scale(
                family,
                PlotArea {
                    x: 0.0,
                    y: 0.0,
                    w: width,
                    h: 0.0,
                    gutter: 0.0,
                },
            );
            let format = family.x_axis.and_then(|axis| axis.number_format);
            axis_ticks(scale, family.x_axis.and_then(|axis| axis.major_unit))
                .last()
                .map_or(0.0, |value| {
                    axis_text_width(&scale.format(*value, format), family.label(), ops) / 2.0
                })
        } else {
            0.0
        };
        AxisBands {
            left: value_title
                + if values.is_empty() {
                    empty.left
                } else {
                    CHART_PAD + widest_value + label_gap(&value_style)
                },
            top: if values.is_empty() {
                PLOT_INSET
            } else {
                PLOT_INSET.max(0.5 * value_style.font.size_px - 0.7)
            },
            right: PLOT_INSET + x_overhang,
            bottom: category_title
                + if scatter_x_labels {
                    hung(family.label(), 1)
                } else if categories.is_empty() {
                    empty.bottom
                } else {
                    hung(&category_style, lines + outer.len())
                },
            overhang: x_overhang,
        }
    };
    let category_far = axis_labels_far(category_axis, family.axis, false);
    let value_far = axis_labels_far(
        family.axis,
        family.x_axis.or(family.category_axis),
        family.secondary,
    );
    if family.transposed() {
        if category_far && !categories.is_empty() {
            let band = (bands.left - category_title - empty.left).max(0.0);
            bands.left -= band;
            bands.right += band;
            bands.overhang += band;
        }
        if value_far && !values.is_empty() {
            let band = (bands.bottom - value_title - empty.bottom).max(0.0);
            bands.bottom -= band;
            bands.top += band;
        }
    } else {
        if category_far && (!categories.is_empty() || scatter_x_labels) {
            let band = (bands.bottom - category_title - empty.bottom).max(0.0);
            bands.bottom -= band;
            bands.top += band;
        }
        if value_far && !values.is_empty() {
            let band = (bands.left - value_title - empty.left).max(0.0);
            bands.left -= band;
            bands.right += band;
            bands.overhang += band;
        }
    }
    Some(bands)
}

fn legacy_secondary_labels(axis: &PlotAxis<'_>) -> bool {
    !matches!(axis.tick_label_position, Some("none" | "low" | "high"))
}

fn secondary_axis_band<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
) -> f64 {
    if family
        .axis
        .is_some_and(|axis| axis.tick_label_position == Some("none"))
    {
        return 0.0;
    }
    if axis_labels_hidden(family.axis) {
        return 38.0;
    }
    let style = family.scoped(family.axis.map(|axis| axis.text).unwrap_or_default());
    let scale = value_scale(family);
    let format = family.axis.and_then(|axis| axis.number_format);
    axis_ticks(scale, family.axis.and_then(|axis| axis.major_unit))
        .into_iter()
        .map(|value| {
            let text = scale.format(value, format);
            if measured_text_width(&text, &style, ops).is_some() {
                38.0
            } else {
                fallback_font_width(&text, &style.font) + LABEL_TEXT_SLACK + label_gap(&style)
            }
        })
        .fold(38.0, f64::max)
}

/// Draw ops for `chart` inside `rect`, collected into one vector.
pub fn plot_chart(chart: &PlotChart<'_>, rect: PlotRect) -> Vec<PlotOp> {
    let mut ops = Vec::new();
    plot_chart_into(chart, rect, &mut ops);
    ops
}

/// Screen-reader summary of a chart.
pub fn chart_aria_label(chart: &PlotChart<'_>) -> String {
    let kind = if chart.plot_groups.len() > 1 {
        "combo chart"
    } else {
        let family = chart
            .plot_groups
            .first()
            .and_then(|group| group.chart_type)
            .unwrap_or(chart.chart_type);
        match family {
            "bar" => "bar chart",
            "line" => "line chart",
            "pie" | "ofPie" => "pie chart",
            "doughnut" => "doughnut chart",
            "area" => "area chart",
            "scatter" => "scatter chart",
            "bubble" => "bubble chart",
            "radar" => "radar chart",
            "stock" => "stock chart",
            "surface" => "surface chart",
            _ => "column chart",
        }
    };
    let title = chart
        .title
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled chart");
    let series_count = if chart.series.is_empty() {
        chart
            .plot_groups
            .iter()
            .flat_map(|group| &group.series)
            .filter(|series| !is_trend(series))
            .count()
    } else {
        chart.series.len()
    };
    let category_count = if chart.series.is_empty() {
        chart
            .plot_groups
            .iter()
            .flat_map(|group| group.series.iter())
            .map(series_length)
            .max()
            .unwrap_or(0)
    } else {
        chart.series.iter().map(series_length).max().unwrap_or(0)
    };
    format!("{title}, {kind}, {series_count} series, {category_count} categories")
}

/// Op sink plus the remaining chart-wide op budget.
struct Emitter<'s, S: PlotSink + ?Sized> {
    sink: &'s mut S,
    remaining: usize,
    estimated_text: bool,
}

impl<S: PlotSink + ?Sized> Emitter<'_, S> {
    fn push(&mut self, op: PlotOp) {
        self.push_anchored(op, TextAnchor::Start);
    }

    fn push_anchored(&mut self, op: PlotOp, anchor: TextAnchor) {
        let clear = match &op {
            PlotOp::Rect { fill, .. }
            | PlotOp::Path {
                fill, stroke: None, ..
            } => fill == CLEAR,
            PlotOp::Line { color, .. } => color == CLEAR,
            _ => false,
        };
        if clear || self.exhausted() {
            return;
        }
        let accepted = if matches!(anchor, TextAnchor::End) && self.sink.anchors_text_end() {
            self.sink.push_end_aligned_text(op)
        } else {
            self.sink.push_op(op)
        };
        if accepted {
            self.remaining -= 1;
        } else {
            self.remaining = 0;
        }
    }

    fn exhausted(&mut self) -> bool {
        self.remaining == 0 || !self.sink.accepts_more()
    }
}

/// The slice of a chart one plot family draws: a combo chart emits one per
/// plot group, each against whichever value axis its `c:axId` list names.
#[derive(Clone, Copy)]
struct PlotFamily<'a> {
    chart_type: &'a str,
    series: &'a [SeriesView<'a>],
    value_axis: Option<PlotAxisRange>,
    axis_titles: PlotAxisTitles<'a>,
    group: Option<&'a PlotGroup<'a>>,
    /// Chart-scope `c:txPr`, which every scoped style inherits from.
    chart_text: PlotTextStyle<'a>,
    /// Chart-scope text already resolved, for labels with no scope of their own.
    label: &'a ResolvedText,
    axis: Option<&'a PlotAxis<'a>>,
    /// The x value axis of a scatter or bubble group.
    x_axis: Option<&'a PlotAxis<'a>>,
    category_axis: Option<&'a PlotAxis<'a>>,
    /// The group plots against a value axis other than the chart's first.
    secondary: bool,
    /// The primary category axis governs labels for this secondary family.
    suppress_category_labels: bool,
    /// The lowest and highest value on the family's value axis, also those of other families.
    range: Option<(f64, f64)>,
    /// Another family draws the value axis.
    axis_drawn: bool,
    /// How wide the names beside a bar chart may be, for each of their levels. A longer one continues on the next line.
    name_room: f64,
    /// The trend lines of its series.
    trends: &'a [SeriesView<'a>],
    /// The height of the table below the names of the categories.
    below_labels: f64,
    /// Its axis goes along dates.
    dates: Option<&'a DateAxis<'a>>,
    /// How many categories its axis has, also for other families.
    count: usize,
}

impl<'a> PlotFamily<'a> {
    fn label(&self) -> &ResolvedText {
        self.label
    }

    /// `scope` resolved over the chart's own `c:txPr`.
    fn scoped(&self, scope: PlotTextStyle<'a>) -> ResolvedText {
        scope
            .over(self.chart_text)
            .resolve(CHART_LABEL_SIZE_PX, 400)
    }

    /// The style the category axis gives its own tick labels.
    fn category_text(&self) -> ResolvedText {
        self.scoped(self.category_axis.map(|axis| axis.text).unwrap_or_default())
    }

    fn grouping(&self) -> &'a str {
        self.group
            .and_then(|group| group.grouping)
            .or_else(|| {
                self.series
                    .first()
                    .and_then(|series| series.series.grouping)
            })
            .unwrap_or("clustered")
    }

    fn stacking(&self) -> Stacking {
        match self.grouping() {
            "stacked" => Stacking::Stacked,
            "percentStacked" => Stacking::Percent,
            _ => Stacking::None,
        }
    }

    /// How many places its axis has.
    fn slots(&self) -> usize {
        self.dates.map_or_else(|| self.count(), |dates| dates.slots)
    }

    /// The first `count` categories, in the order in which a line goes through them.
    fn order(&self, count: usize) -> Vec<usize> {
        match self.dates {
            Some(dates) => {
                let order = dates.order().iter().copied();
                order.filter(|index| *index < count).collect()
            }
            None => (0..count).collect(),
        }
    }

    /// Its axis reaches to the category.
    fn shows(&self, index: usize) -> bool {
        self.dates.is_none_or(|dates| {
            let place = dates.place(index);
            place.is_some_and(|place| (0..dates.slots as i64).contains(&place))
        })
    }

    fn count(&self) -> usize {
        // A point may sit on the end of the axis, or half a category before it.
        let beyond = match self.axis.and_then(|axis| axis.cross_between) {
            Some("midCat") => 0.0,
            _ => 0.5,
        };
        let by_place = !self.measured_across() && self.dates.is_none();
        let trends = self.trends.iter().filter(|_| by_place);
        trends
            .flat_map(|trend| trend.series.x_values)
            .map(|x| (x - beyond).ceil().min(MAX_PLOT_DATA_SCAN as f64) as usize)
            .chain([self.count, category_count(self.series)])
            .max()
            .unwrap_or(0)
    }

    fn measured_across(&self) -> bool {
        matches!(self.chart_type, "scatter" | "bubble")
    }

    /// Values run horizontally.
    fn transposed(&self) -> bool {
        self.chart_type == "bar"
    }
}

/// How a family piles its series onto one another.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Stacking {
    None,
    Stacked,
    Percent,
}

fn unique_axis_by_id<'a>(chart: &'a PlotChart<'a>, id: &str) -> Option<&'a PlotAxis<'a>> {
    let mut matches = chart.axes.iter().filter(|axis| axis.id == Some(id));
    let axis = matches.next()?;
    matches.next().is_none().then_some(axis)
}

fn referenced_axis<'a>(
    chart: &'a PlotChart<'a>,
    id: &str,
    kind: PlotAxisKind,
) -> Option<&'a PlotAxis<'a>> {
    unique_axis_by_id(chart, id).filter(|axis| axis.kind == kind)
}

/// Resolves a group's value-axis references as `(x, y)`.
fn group_value_axes<'a>(
    chart: &'a PlotChart<'a>,
    group: &PlotGroup<'a>,
) -> (Option<&'a PlotAxis<'a>>, Option<&'a PlotAxis<'a>>) {
    if matches!(
        group.chart_type.unwrap_or(chart.chart_type),
        "scatter" | "bubble"
    ) {
        let x_id = group.axis_ids.first().copied();
        let y_id = group.axis_ids.get(1).copied();
        if x_id.is_some() && x_id == y_id {
            return (None, None);
        }
        return (
            x_id.and_then(|id| referenced_axis(chart, id, PlotAxisKind::Value)),
            y_id.and_then(|id| referenced_axis(chart, id, PlotAxisKind::Value)),
        );
    }
    let mut named = group
        .axis_ids
        .iter()
        .filter_map(|id| referenced_axis(chart, id, PlotAxisKind::Value));
    match (named.next(), named.next()) {
        (Some(axis), None) => (None, Some(axis)),
        _ => (None, None),
    }
}

/// The value axis the chart's first plot group measures against.
fn primary_value_axis<'a>(chart: &'a PlotChart<'a>) -> Option<&'a PlotAxis<'a>> {
    chart
        .plot_groups
        .first()
        .and_then(|group| group_value_axes(chart, group).1)
}

fn group_category_axis<'a>(
    chart: &'a PlotChart<'a>,
    group: &PlotGroup<'a>,
) -> Option<&'a PlotAxis<'a>> {
    let mut named = group
        .axis_ids
        .iter()
        .filter_map(|id| unique_axis_by_id(chart, id))
        .filter(|axis| matches!(axis.kind, PlotAxisKind::Category | PlotAxisKind::Date));
    match (named.next(), named.next()) {
        (Some(axis), None) => Some(axis),
        _ => None,
    }
}

fn has_transposed_category_title(chart: &PlotChart<'_>) -> bool {
    let has_title = |title: Option<&str>| title.is_some_and(|title| !title.is_empty());
    if chart.plot_groups.is_empty() {
        return chart.chart_type == "bar" && has_title(chart.axis_titles.category);
    }
    chart.plot_groups.iter().take(MAX_PLOT_GROUPS).any(|group| {
        group.chart_type.unwrap_or(chart.chart_type) == "bar"
            && has_title(if chart.axes.is_empty() && group.axis_ids.is_empty() {
                chart.axis_titles.category
            } else {
                group_category_axis(chart, group).and_then(|axis| axis.title)
            })
    })
}

fn secondary_value_axis<'a>(
    chart: &'a PlotChart<'a>,
    transposed: bool,
) -> Option<&'a PlotAxis<'a>> {
    let primary = primary_value_axis(chart)?;
    chart.plot_groups.iter().find_map(|group| {
        if (group.chart_type.unwrap_or(chart.chart_type) == "bar") != transposed {
            return None;
        }
        let axis = group_value_axes(chart, group).1?;
        (axis.id != primary.id).then_some(axis)
    })
}

/// A series plus a first-match index over its points, so a lookup costs a
/// binary search instead of a rescan.
struct SeriesView<'a> {
    series: &'a PlotSeries<'a>,
    /// Position of the first point without an index, which matches every query.
    wildcard: Option<usize>,
    /// `(point index, first position)`, sorted by point index.
    indexed: Vec<(usize, usize)>,
}

/// What one chart may still index, shared across its plot groups so a
/// per-series limit cannot multiply by the series count.
struct ScanBudget {
    series: usize,
    points: usize,
}

impl ScanBudget {
    fn new() -> Self {
        Self {
            series: MAX_PLOT_SERIES,
            points: MAX_PLOT_DATA_SCAN,
        }
    }

    fn take_series(&mut self, requested: usize) -> usize {
        let allowed = requested.min(self.series);
        self.series -= allowed;
        allowed
    }

    fn take_points(&mut self, requested: usize) -> usize {
        let allowed = requested.min(self.points);
        self.points -= allowed;
        allowed
    }
}

fn series_views<'a>(series: &'a [PlotSeries<'a>], budget: &mut ScanBudget) -> Vec<SeriesView<'a>> {
    let allowed = budget.take_series(series.len());
    series
        .iter()
        .take(allowed)
        .map(|series| SeriesView::new(series, budget))
        .collect()
}

impl<'a> SeriesView<'a> {
    fn new(series: &'a PlotSeries<'a>, budget: &mut ScanBudget) -> Self {
        let mut wildcard = None;
        let scanned = budget.take_points(series.points.len());
        let mut indexed = Vec::with_capacity(scanned);
        for (position, point) in series.points.iter().take(scanned).enumerate() {
            match point.index {
                Some(index) => indexed.push((index, position)),
                None if wildcard.is_none() => wildcard = Some(position),
                None => {}
            }
        }
        indexed.sort_unstable();
        indexed.dedup_by_key(|(index, _)| *index);
        Self {
            series,
            wildcard,
            indexed,
        }
    }

    fn point(&self, index: usize) -> Option<&PlotPoint<'a>> {
        let exact = self
            .indexed
            .binary_search_by_key(&index, |(key, _)| *key)
            .ok()
            .map(|slot| self.indexed[slot].1);
        let position = match (self.wildcard, exact) {
            (Some(wildcard), Some(exact)) => Some(wildcard.min(exact)),
            (wildcard, exact) => wildcard.or(exact),
        };
        position.map(|position| &self.series.points[position])
    }

    /// The outline of a column, slice or bubble, if the file says anything about it.
    fn line(&self, index: usize) -> Option<ChartLine> {
        self.paint(index).line
    }

    fn paint(&self, index: usize) -> Paint {
        let own = self.point(index).and_then(|point| point.color);
        Paint::read(own.or(self.series.color).unwrap_or_default())
    }

    /// The colour of a marker, and its outline.
    fn marker_paint(&self, index: usize, series_index: usize) -> (String, Option<PlotStroke>) {
        let paint = self.paint(index);
        let color = paint
            .marker
            .unwrap_or_else(|| self.point_color(index, series_index));
        (color, paint.marker_line.and_then(outline))
    }

    fn value(&self, index: usize) -> f64 {
        self.data_value(index).unwrap_or(0.0)
    }

    /// Whether a line goes on past the value that is missing here.
    fn connects(&self, index: usize) -> bool {
        self.data_value(index).is_none() && self.series.values.get(index) == Some(&CONNECTED)
    }

    fn data_value(&self, index: usize) -> Option<f64> {
        self.point(index)
            .and_then(|point| point.value)
            .or_else(|| self.series.values.get(index).copied())
            .filter(|value| value.is_finite())
    }

    fn point_color(&self, point_index: usize, series_index: usize) -> String {
        self.point(point_index)
            .and_then(|point| point.color)
            .map(hex)
            .unwrap_or_else(|| series_color(Some(self.series), series_index))
    }

    /// `c:marker/c:size` in pixels. The schema counts points, 2 to 72.
    fn marker_size(&self, index: usize) -> f64 {
        self.point(index)
            .and_then(|point| point.marker.as_ref())
            .or(self.series.marker.as_ref())
            .and_then(|marker| marker.size)
            .unwrap_or(DEFAULT_MARKER_PT)
            .clamp(2.0, 72.0)
            * 4.0
            / 3.0
    }

    /// The symbol to draw at `index`, or `None` for a point that draws none.
    fn marker_symbol(&self, index: usize, series_index: usize) -> Option<PlotMarkerSymbol> {
        let symbol = self
            .point(index)
            .and_then(|point| point.marker.as_ref())
            .or(self.series.marker.as_ref())
            .and_then(|marker| marker.symbol)
            .unwrap_or(PlotMarkerSymbol::Auto)
            .resolved(series_index);
        (symbol != PlotMarkerSymbol::None).then_some(symbol)
    }

    fn x_value(&self, index: usize) -> Option<f64> {
        self.series
            .x_values
            .get(index)
            .copied()
            .filter(|value| value.is_finite())
    }

    fn xy_value(&self, index: usize) -> Option<(f64, f64)> {
        Some((self.x_value(index)?, self.data_value(index)?))
    }

    fn xy_indices(&self) -> impl Iterator<Item = usize> + '_ {
        let length = self.series.x_values.len().min(MAX_PLOT_DATA_SCAN);
        let dense = if self.wildcard.is_some_and(|position| {
            self.series.points[position]
                .value
                .is_some_and(f64::is_finite)
        }) {
            length
        } else {
            length.min(self.series.values.len())
        };
        (0..dense).chain(self.indexed.iter().filter_map(move |&(index, position)| {
            (index >= dense
                && index < length
                && self.series.points[position]
                    .value
                    .is_some_and(f64::is_finite))
            .then_some(index)
        }))
    }

    fn bubble_size(&self, index: usize) -> f64 {
        self.series
            .bubble_sizes
            .get(index)
            .copied()
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or(0.0)
    }

    fn explosion(&self, index: usize) -> f64 {
        self.point(index)
            .and_then(|point| point.explosion)
            .filter(|value| value.is_finite())
            .unwrap_or(0.0)
            .clamp(0.0, 400.0)
    }

    fn length(&self) -> usize {
        series_length(self.series)
    }
}

#[derive(Clone, Copy)]
struct PlotArea {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    gutter: f64,
}

fn emit_family<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) {
    match family.chart_type {
        "pie" | "doughnut" | "ofPie" => emit_pie(ops, family, x, y, width, height),
        "line" => emit_line(ops, family, plot),
        "area" => emit_area(ops, family, plot),
        "scatter" => emit_scatter(ops, family, plot),
        "bubble" => emit_bubble(ops, family, plot),
        "radar" => emit_radar(ops, family, plot, x, y, width, height),
        "stock" => emit_stock(ops, family, plot),
        "surface" => emit_surface(ops, family, plot),
        _ => emit_bar(ops, family, plot),
    }
}

/// The one colour a fill paints as, or `None` for `a:noFill` and for a fill
/// whose colours did not resolve. A pattern averages its two and a gradient its
/// stops: no host carries either paint, and over a whole chart space the mean
/// reads far closer than any one colour on its own.
pub(super) fn plot_fill_color(fill: PlotFill<'_>) -> Option<String> {
    match fill {
        PlotFill::None => None,
        PlotFill::Solid(color) => Some(color.to_owned()),
        PlotFill::Pattern {
            foreground,
            background,
        } => match (foreground, background) {
            (Some(foreground), Some(background)) => {
                Some(blend_hex(foreground, background).unwrap_or_else(|| foreground.to_owned()))
            }
            (foreground, background) => foreground.or(background).map(str::to_owned),
        },
        PlotFill::Gradient(colors) => mean_hex(colors),
        PlotFill::Unsupported => None,
    }
}

/// The mean of `#RRGGBB` or `#RRGGBBAA` colours, or `None` when there are
/// none or any fails to parse. Each colour weighs by its opacity, so a clear
/// stop lends no hue, and the mean alpha stays in the result while it is below
/// opaque.
fn mean_hex(colors: &[String]) -> Option<String> {
    let parsed = colors
        .iter()
        .map(|color| parse_rgba(color))
        .collect::<Option<Vec<[u8; 4]>>>()
        .filter(|parsed| !parsed.is_empty())?;
    let count = parsed.len() as u64;
    let weight: u64 = parsed.iter().map(|rgba| u64::from(rgba[3])).sum();
    let channel = |index: usize| {
        parsed
            .iter()
            .map(|rgba| u64::from(rgba[index]) * u64::from(rgba[3]))
            .sum::<u64>()
            .checked_div(weight)
            .unwrap_or_else(|| {
                parsed
                    .iter()
                    .map(|rgba| u64::from(rgba[index]))
                    .sum::<u64>()
                    / count
            })
    };
    let rgb = format!("#{:02X}{:02X}{:02X}", channel(0), channel(1), channel(2));
    Some(match weight / count {
        255 => rgb,
        alpha => format!("{rgb}{alpha:02X}"),
    })
}

fn parse_rgba(color: &str) -> Option<[u8; 4]> {
    let hex = color.strip_prefix('#').unwrap_or(color);
    let alpha = match hex.len() {
        6 => 255,
        8 => u8::from_str_radix(hex.get(6..8)?, 16).ok()?,
        _ => return None,
    };
    let [red, green, blue] = parse_hex(hex.get(..6)?)?;
    Some([red, green, blue, alpha])
}

/// The midpoint of two `#RRGGBB` colours.
fn blend_hex(first: &str, second: &str) -> Option<String> {
    let (first, second) = (parse_hex(first)?, parse_hex(second)?);
    let mix = |index: usize| (u16::from(first[index]) + u16::from(second[index])) / 2;
    Some(format!("#{:02X}{:02X}{:02X}", mix(0), mix(1), mix(2)))
}

fn parse_hex(color: &str) -> Option<[u8; 3]> {
    let hex = color.strip_prefix('#').unwrap_or(color);
    if hex.len() != 6 || !hex.is_ascii() {
        return None;
    }
    let channel = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).ok();
    Some([channel(0)?, channel(2)?, channel(4)?])
}

fn push_rect<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    fill: &str,
) {
    if w <= 0.0 || h <= 0.0 || ops.exhausted() {
        return;
    }
    ops.push(PlotOp::Rect {
        x,
        y,
        w,
        h,
        fill: fill.to_owned(),
    });
}

#[derive(Clone, Copy)]
enum TextAnchor {
    Start,
    Center,
    End,
}

fn push_text<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    text: &str,
    x: f64,
    baseline_y: f64,
    width: f64,
    style: &ResolvedText,
) {
    push_text_aligned(ops, text, x, baseline_y, width, style, TextAnchor::Start);
}

fn push_text_aligned<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    text: &str,
    x: f64,
    baseline_y: f64,
    width: f64,
    style: &ResolvedText,
    align: TextAnchor,
) {
    if width <= 0.0 {
        return;
    }
    // A host can cut text at the width it is given.
    let room = width.max(axis_text_width(text, style, ops));
    let x = match align {
        TextAnchor::Start => x,
        TextAnchor::Center => x + (width - room) / 2.0,
        TextAnchor::End => x + width - room,
    };
    push_text_turned(ops, text, x, baseline_y, room, style, align, 0.0);
}

#[allow(clippy::too_many_arguments)]
fn push_text_turned<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    text: &str,
    x: f64,
    baseline_y: f64,
    width: f64,
    style: &ResolvedText,
    align: TextAnchor,
    rotation_deg: f64,
) {
    if text.is_empty() || width <= 0.0 || ops.exhausted() {
        return;
    }
    ops.push_anchored(
        PlotOp::Text {
            text: text.chars().take(MAX_LABEL_CHARS).collect(),
            x,
            baseline_y,
            width,
            font: style.font.clone(),
            color: style.color.clone(),
            align: match align {
                TextAnchor::Start | TextAnchor::End => PlotTextAlign::Start,
                TextAnchor::Center => PlotTextAlign::Center,
            },
            rotation_deg,
        },
        align,
    );
}

fn push_line<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    color: &str,
    width: f64,
) {
    if ops.exhausted() {
        return;
    }
    ops.push(PlotOp::Line {
        x1,
        y1,
        x2,
        y2,
        color: color.to_owned(),
        width,
    });
}

/// The points of a line, each with its place in the series. One that is missing leaves a gap.
type LinePoints = Vec<Option<(usize, (f64, f64))>>;

/// The line of a series through `points`.
fn push_runs<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    points: &LinePoints,
    series: &PlotSeries<'_>,
    series_index: usize,
) {
    let Some(width) = series_line_width(series) else {
        return;
    };
    let color = series_color(Some(series), series_index);
    let line = Paint::read(series.color.unwrap_or_default()).line;
    let dash = line.and_then(|line| line.dash);
    for run in points.split(Option::is_none) {
        let mut run: Vec<_> = run.iter().flatten().map(|(_, point)| *point).collect();
        if series.smooth {
            run = smoothed(&run);
        }
        push_dashes(ops, &run, &color, width, dash.as_deref());
    }
}

/// Points along the curve through `points`. At each point it runs parallel to the line between its neighbours.
fn smoothed(points: &[(f64, f64)]) -> Vec<(f64, f64)> {
    let mut curve: Vec<_> = points.first().copied().into_iter().collect();
    for index in 1..points.len() {
        let (from, to) = (points[index - 1], points[index]);
        let before = points[index.saturating_sub(2)];
        let after = points[(index + 1).min(points.len() - 1)];
        let steps = ((to.0 - from.0).abs().max((to.1 - from.1).abs()) / 4.0).ceil();
        for step in 1..=steps.clamp(1.0, 32.0) as usize {
            let at = step as f64 / steps.clamp(1.0, 32.0);
            let along = |before: f64, from: f64, to: f64, after: f64| {
                let (near, far) = (from + (to - before) / 6.0, to - (after - from) / 6.0);
                let back = 1.0 - at;
                from * back * back * back
                    + 3.0 * near * back * back * at
                    + 3.0 * far * back * at * at
                    + to * at * at * at
            };
            curve.push((
                along(before.0, from.0, to.0, after.0),
                along(before.1, from.1, to.1, after.1),
            ));
        }
    }
    curve
}

/// The lengths of the dashes of `a:prstDash` and of the gaps after them, in line widths.
fn dash_lengths(name: Option<&str>) -> &'static [f64] {
    match name {
        Some("dot") => &[1.0, 3.0],
        Some("dash") => &[4.0, 3.0],
        Some("lgDash") => &[8.0, 3.0],
        Some("dashDot") => &[4.0, 3.0, 1.0, 3.0],
        Some("lgDashDot") => &[8.0, 3.0, 1.0, 3.0],
        Some("lgDashDotDot") => &[8.0, 3.0, 1.0, 3.0, 1.0, 3.0],
        Some("sysDash") => &[3.0, 1.0],
        Some("sysDot") => &[1.0, 1.0],
        Some("sysDashDot") => &[3.0, 1.0, 1.0, 1.0],
        Some("sysDashDotDot") => &[3.0, 1.0, 1.0, 1.0, 1.0, 1.0],
        _ => &[],
    }
}

/// A line through `points`, dashed unless there are too many dashes to tell apart.
fn push_dashes<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    points: &[(f64, f64)],
    color: &str,
    width: f64,
    dash: Option<&str>,
) {
    let dashes = dash_lengths(dash);
    if dashes.is_empty() {
        return push_polyline(ops, points, color, width);
    }
    let mut commands = Vec::new();
    let (mut dash, mut left) = (0, dashes[0] * width);
    for (index, &(x, y)) in points.iter().enumerate() {
        let from = points[index.saturating_sub(1)];
        let length = (x - from.0).hypot(y - from.1);
        let mut done = 0.0;
        if index == 0 {
            commands.push(GeometryPathCommand::Move { x, y });
        }
        while length - done > left {
            done += left;
            let at = done / length;
            let (x, y) = (from.0 + (x - from.0) * at, from.1 + (y - from.1) * at);
            commands.push(match dash % 2 {
                0 => GeometryPathCommand::Line { x, y },
                _ => GeometryPathCommand::Move { x, y },
            });
            dash = (dash + 1) % dashes.len();
            left = dashes[dash] * width;
            if commands.len() > MAX_DASHES {
                return push_polyline(ops, points, color, width);
            }
        }
        left -= length - done;
        if dash % 2 == 0 && index > 0 {
            commands.push(GeometryPathCommand::Line { x, y });
        }
    }
    let ends = |at: fn(&(f64, f64)) -> f64| {
        let values = || points.iter().map(at);
        let low = values().fold(f64::INFINITY, f64::min);
        (low, values().fold(f64::NEG_INFINITY, f64::max) - low)
    };
    if points.len() < 2 {
        return;
    }
    let ((x, w), (y, h)) = (ends(|point| point.0), ends(|point| point.1));
    ops.push(PlotOp::Path {
        x,
        y,
        w,
        h,
        commands,
        fill: CLEAR.to_owned(),
        stroke: Some(PlotStroke {
            color: color.to_owned(),
            width,
        }),
    });
}

/// The error bars of a series. Its `points` are the ends of its columns, or those of its line.
fn push_errors<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    series_index: usize,
    points: &LinePoints,
) {
    let spans = &mut Vec::new();
    let color = family.series[series_index].series.color;
    for bars in ErrorBars::read(color.unwrap_or_default()) {
        let Some(stroke) = outline(bars.line.clone()) else {
            continue;
        };
        let scale = match bars.across {
            true => scatter_x_scale(family, plot),
            false => value_scale(family),
        };
        let flat = bars.across || family.transposed();
        for &(index, (x, y)) in points.iter().flatten() {
            let Some((low, high)) = error_ends(family, series_index, index, &bars, spans) else {
                continue;
            };
            let place = |value: f64, aside: f64| match flat {
                true => (scale.x(plot, value), y + aside),
                false => (x + aside, scale.y(plot, value)),
            };
            let mut lines = vec![[place(low, 0.0), place(high, 0.0)]];
            // One side only has a cap at its own end only.
            let caps = [(low, &bars.minus), (high, &bars.plus)];
            let caps = caps
                .iter()
                .filter(|(_, own)| bars.capped && !own.is_empty());
            lines.extend(caps.map(|(end, _)| [place(*end, -ERROR_CAP), place(*end, ERROR_CAP)]));
            for line in lines.iter().filter(|_| low != high) {
                let dash = bars.line.dash.as_deref();
                push_dashes(ops, line, &stroke.color, stroke.width, dash);
            }
        }
    }
}

/// The trend lines of a family, over it.
fn emit_trends<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    (width, height): (f64, f64),
) {
    if family.trends.is_empty() {
        return;
    }
    let scale = value_scale(family);
    let along = family
        .measured_across()
        .then(|| scatter_x_scale(family, plot));
    let turned = family.category_axis.is_some_and(|axis| axis.reversed) != family.transposed();
    // How far a point is along its axis, from 0 to 1.
    let position = |x: f64| {
        if let Some(along) = &along {
            return (along.fraction(x), along.reversed);
        }
        let place = match family.dates {
            Some(dates) => dates.along(x).unwrap_or(f64::NAN),
            None => x - 1.0,
        };
        (slot_middle(family, place), turned)
    };
    for (index, series) in family.trends.iter().enumerate() {
        let points: LinePoints = (0..series.length())
            .map(|index| {
                let (x, value) = series.xy_value(index)?;
                let (at, turned) = position(x);
                let inside = |at: f64| (-1e-9..=1.0 + 1e-9).contains(&at);
                if !inside(at) || !inside(scale.fraction(value)) {
                    return None;
                }
                let at = if turned { 1.0 - at } else { at };
                let point = match family.transposed() {
                    true => (scale.x(plot, value), plot.y + at * plot.h),
                    false => (plot.x + at * plot.w, scale.y(plot, value)),
                };
                Some((index, point))
            })
            .collect();
        push_runs(ops, &points, series.series, index);
        let trend = Paint::read(series.series.color.unwrap_or_default()).trend;
        let end = points.iter().flatten().last();
        if let Some((trend, (_, (x, y)))) = trend.zip(end)
            && let Some(label) = trend.label
        {
            let style = family.scoped(point_label_spec(series, 0).unwrap_or_default().text);
            let lines = label.split('\n').count() as f64;
            let room = plot.w / 2.0;
            let half = style.font.size_px * LABEL_LINE_EM * lines / 2.0;
            // Off the line, which comes from below or from above.
            let before = points.iter().flatten().rev().nth(points.len() / 4);
            let rises = before.is_none_or(|(_, (_, before))| before >= y);
            let middle = if rises { y - half } else { y + half };
            let last = (plot.y + plot.h - half).max(plot.y + half);
            let middle = middle.clamp(plot.y + half, last);
            push_point_label_text(
                ops,
                family,
                series,
                index,
                0,
                &label,
                x - room + trend.x * width,
                middle + style.font.size_px * 0.35 + trend.y * height,
                room,
                TextAnchor::End,
            );
        }
    }
}

/// The high-low lines and the drop lines between `lines` and below them.
fn emit_verticals<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    lines: &[LinePoints],
) {
    let paint = Paint::read(family.series[0].series.color.unwrap_or_default());
    if paint.high_low.is_none() && paint.drop.is_none() {
        return;
    }
    let mut ends: BTreeMap<usize, (f64, f64, f64)> = BTreeMap::new();
    for (index, (x, y)) in lines.iter().flatten().flatten() {
        let (_, high, low) = ends.entry(*index).or_insert((*x, *y, *y));
        (*high, *low) = (high.min(*y), low.max(*y));
    }
    let scale = value_scale(family);
    let axis = scale.y(plot, scale.baseline());
    for (x, high, low) in ends.into_values() {
        if let Some(stroke) = paint.high_low.clone().and_then(outline) {
            push_line(ops, x, high, x, low, &stroke.color, stroke.width);
        }
        if let Some(stroke) = paint.drop.clone().and_then(outline) {
            let from = if (high - axis).abs() > (low - axis).abs() {
                high
            } else {
                low
            };
            push_line(ops, x, from, x, axis, &stroke.color, stroke.width);
        }
    }
}

/// The bars from the first line to the last.
fn emit_up_down_bars<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    lines: &[LinePoints],
    paint: &Paint,
) {
    let ends = |line: Option<&LinePoints>| -> BTreeMap<usize, (f64, f64)> {
        line.into_iter().flatten().flatten().copied().collect()
    };
    let (first, last) = (ends(lines.first()), ends(lines.last()));
    let gap = family.group.and_then(|group| group.gap_width);
    let slot = plot.w / family.slots().max(1) as f64;
    let width = slot / (1.0 + gap.unwrap_or(150.0).clamp(0.0, 500.0) / 100.0);
    let reversed = value_scale(family).reversed;
    for (index, (x, from)) in first {
        let Some((_, to)) = last.get(&index) else {
            continue;
        };
        let rises = (*to < from) != reversed;
        if let Some((fill, line)) = if rises { &paint.up } else { &paint.down } {
            let edges = [
                x - width / 2.0,
                from.min(*to),
                width,
                (from - to).abs().max(1.0),
            ];
            push_box(ops, edges, fill, outline(line.clone()));
        }
    }
}

/// A line through `points`. Of those within the same half pixel across, only the first, the lowest, the highest and the
/// last show, so years of daily prices don't use up the lines a frame can have.
fn push_polyline<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    points: &[(f64, f64)],
    color: &str,
    width: f64,
) {
    let mut shown = Vec::with_capacity(points.len());
    for column in points.chunk_by(|a, b| (a.0 * 2.0).floor() == (b.0 * 2.0).floor()) {
        let by_height = |a: &usize, b: &usize| column[*a].1.total_cmp(&column[*b].1);
        let low = (0..column.len()).min_by(by_height).unwrap_or(0);
        let high = (0..column.len()).max_by(by_height).unwrap_or(0);
        let mut kept = vec![0, low.min(high), low.max(high), column.len() - 1];
        kept.dedup();
        shown.extend(kept.into_iter().map(|index| column[index]));
    }
    for pair in shown.windows(2) {
        push_line(
            ops, pair[0].0, pair[0].1, pair[1].0, pair[1].1, color, width,
        );
    }
}

fn has_legend(chart: &PlotChart<'_>) -> bool {
    chart
        .legend
        .as_ref()
        .and_then(|legend| legend.visible)
        .unwrap_or(true)
}

struct LegendBand {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    horizontal: bool,
    rows: Vec<LegendRow>,
}

#[derive(Default)]
struct LegendRow {
    entries: Vec<LegendEntry>,
    width: f64,
    height: f64,
}

struct LegendEntry {
    lines: Vec<String>,
    color: String,
    stroke: Option<PlotStroke>,
    width: f64,
}

fn legend_band<S: PlotSink + ?Sized>(
    chart: &PlotChart<'_>,
    position: &str,
    rect: PlotRect,
    title_h: f64,
    plot_floor: Option<f64>,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
) -> Option<LegendBand> {
    if !has_legend(chart) {
        return None;
    }
    let PlotRect {
        x,
        y,
        w: width,
        h: height,
    } = rect;
    let horizontal = matches!(position, "top" | "bottom");
    if !horizontal {
        return Some(side_legend_band(chart, position, rect, title_h, style, ops));
    }
    let w = (width - 2.0 * CHART_PAD).max(0.0);
    let mut rows = legend_rows(chart, w, style, ops);
    // Rows that would crowd out the plot are left out, as a side legend's are;
    // an overlay legend only has to stay inside the frame.
    let room = match plot_floor {
        Some(floor) => height - title_h - BAND_GAP - floor,
        None => height - title_h - CHART_PAD,
    }
    .max(0.0);
    let mut used = 0.0;
    rows.retain(|row| {
        used += row.height;
        used <= room
    });
    let h = rows.iter().map(|row| row.height).sum::<f64>();
    Some(LegendBand {
        x: x + CHART_PAD,
        y: if position == "bottom" {
            y + height - CHART_PAD - h
        } else {
            y + title_h
        },
        w,
        h,
        horizontal,
        rows,
    })
}

/// PowerPoint lists a vertical stack top down, so the entries of a stacked
/// group read in the order its series pile up, and those of bars side by side
/// in the order of the bars; other groups keep theirs.
fn reverse_stacked_rows<T>(chart: &PlotChart<'_>, rows: &mut [T]) {
    let mut start = 0;
    for group in &chart.plot_groups {
        let own = group
            .series
            .iter()
            .filter(|series| !is_trend(series))
            .count();
        let end = (start + own).min(rows.len());
        let stacked = matches!(group.grouping, Some("stacked" | "percentStacked"));
        if match group.chart_type.unwrap_or(chart.chart_type) {
            "column" | "area" | "line" => stacked,
            "bar" => {
                !stacked && !group_category_axis(chart, group).is_some_and(|axis| axis.reversed)
            }
            _ => false,
        } {
            rows[start..end].reverse();
        }
        start = end;
    }
}

/// A `left`, `right` or `topRight` legend: one entry per row, as wide as its
/// longest label up to a third of the chart, held against that edge and centred
/// on the space below the title.
fn side_legend_band<S: PlotSink + ?Sized>(
    chart: &PlotChart<'_>,
    position: &str,
    rect: PlotRect,
    title_h: f64,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
) -> LegendBand {
    let size = style.font.size_px;
    let lead = size * (LEGEND_KEY_EM + LEGEND_KEY_GAP_EM);
    let limit = (rect.w / 3.0).max(lead + size);
    let mut rows = Vec::new();
    for (label, color, stroke) in legend_entries(chart, true, &mut ScanBudget::new()) {
        let lines = wrap_legend_label(&label, limit - lead, style, ops);
        let width = lead
            + lines
                .iter()
                .map(|line| text_width_with_slack(line, style, ops, 0.0))
                .fold(0.0, f64::max);
        let height = size * LEGEND_PITCH_EM + size * 1.22 * lines.len().saturating_sub(1) as f64;
        rows.push(LegendRow {
            entries: vec![LegendEntry {
                lines,
                color,
                stroke,
                width,
            }],
            width,
            height,
        });
    }
    let top = if chart.title.is_some_and(|title| !title.is_empty()) {
        rect.y + title_h
    } else {
        rect.y
    };
    let first = if position == "topRight" {
        top + LEGEND_EDGE
    } else {
        top
    };
    // Entries that would run past the chart's foot are left out, as PowerPoint
    // leaves them.
    let room = (rect.y + rect.h - first).max(0.0);
    let mut used = 0.0;
    rows.retain(|row| {
        used += row.height;
        used <= room
    });
    let w = rows
        .iter()
        .map(|row| row.width)
        .fold(0.0, f64::max)
        .min(limit);
    let h = rows.iter().map(|row| row.height).sum::<f64>();
    LegendBand {
        x: if position == "left" {
            rect.x + LEGEND_EDGE
        } else {
            rect.x + rect.w - LEGEND_EDGE - w
        },
        y: if position == "topRight" {
            first
        } else {
            ((top + rect.y + rect.h) / 2.0 - h / 2.0).max(top)
        },
        w,
        h,
        horizontal: false,
        rows,
    }
}

fn legend_rows<S: PlotSink + ?Sized>(
    chart: &PlotChart<'_>,
    width: f64,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
) -> Vec<LegendRow> {
    let size = style.font.size_px;
    let lead = size * (LEGEND_KEY_EM + LEGEND_KEY_GAP_EM);
    let gap = size * LEGEND_ENTRY_GAP_EM;
    if width <= lead {
        return Vec::new();
    }
    let mut rows = vec![LegendRow::default()];
    for (label, color, stroke) in legend_entries(chart, false, &mut ScanBudget::new()) {
        let lines = wrap_legend_label(&label, width - lead, style, ops);
        let entry_width = lead
            + lines
                .iter()
                .map(|line| text_width_with_slack(line, style, ops, LABEL_TEXT_SLACK))
                .fold(0.0, f64::max);
        let row = rows.last().unwrap();
        if !row.entries.is_empty() && row.width + gap + entry_width > width {
            rows.push(LegendRow::default());
        }
        let row = rows.last_mut().unwrap();
        if !row.entries.is_empty() {
            row.width += gap;
        }
        row.width += entry_width;
        row.height = row
            .height
            .max(size * (LEGEND_ROW_EM + TITLE_LINE_EM * (lines.len() - 1) as f64));
        row.entries.push(LegendEntry {
            lines,
            color,
            stroke,
            width: entry_width,
        });
    }
    rows
}

/// Measured advance, or fallback font advances plus slack.
fn text_width_with_slack<S: PlotSink + ?Sized>(
    label: &str,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
    slack: f64,
) -> f64 {
    measured_text_width(label, style, ops)
        .unwrap_or_else(|| fallback_font_width(label, &style.font) + slack)
}

fn axis_text_width<S: PlotSink + ?Sized>(
    label: &str,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
) -> f64 {
    if ops.sink.anchors_text_end() {
        text_width_with_slack(label, style, ops, LABEL_TEXT_SLACK)
    } else {
        text_width(label, style, ops)
    }
}

fn measured_text_width<S: PlotSink + ?Sized>(
    label: &str,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
) -> Option<f64> {
    let width = ops
        .sink
        .measure_text(label, &style.font)
        .filter(|width| width.is_finite() && *width >= 0.0);
    ops.estimated_text |= width.is_none();
    width
}

/// A label's advance in `style`, measured by the sink where it can.
fn text_width<S: PlotSink + ?Sized>(
    label: &str,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
) -> f64 {
    measured_text_width(label, style, ops)
        .unwrap_or_else(|| fallback_label_width(label, &style.font))
}

/// A label's width when the sink cannot measure text: half an em a character,
/// plus n - 1 tracked gaps as a measured line has.
pub fn fallback_label_width(label: &str, font: &PlotFont) -> f64 {
    estimated_width(label, font, |_| 0.5)
}

/// Calibri advances and a full em for East Asian wide characters.
fn fallback_font_width(label: &str, font: &PlotFont) -> f64 {
    estimated_width(label, font, fallback_advance)
}

fn estimated_width(label: &str, font: &PlotFont, advance: fn(char) -> f64) -> f64 {
    let count = label.chars().count() as f64;
    let ems: f64 = label.chars().map(advance).sum();
    (ems * font.size_px + (count - 1.0).max(0.0) * font.letter_spacing_px).max(0.0)
}

/// Carlito's advances for `U+0020..=U+007E` in thousandths of an em: Calibri's
/// widths, which the chart default font falls back on.
const FALLBACK_ADVANCES: [u16; 95] = [
    226, 326, 401, 498, 507, 715, 682, 220, 303, 303, 498, 498, 250, 306, 252, 386, 507, 507, 507,
    507, 507, 507, 507, 507, 507, 507, 268, 268, 498, 498, 498, 464, 894, 578, 544, 533, 615, 488,
    460, 631, 623, 252, 319, 520, 420, 855, 646, 662, 516, 673, 543, 460, 488, 642, 568, 890, 519,
    488, 468, 306, 386, 306, 498, 498, 291, 479, 526, 423, 526, 498, 305, 470, 526, 230, 240, 454,
    230, 799, 526, 528, 526, 526, 348, 391, 335, 526, 452, 715, 433, 452, 395, 314, 460, 314, 498,
];

fn fallback_advance(character: char) -> f64 {
    match character as u32 {
        code @ 0x20..=0x7E => {
            (f64::from(FALLBACK_ADVANCES[(code - 0x20) as usize]) / 1000.0).max(0.5)
        }
        0x1100..=0x115F
        | 0x2E80..=0xA4CF
        | 0xAC00..=0xD7A3
        | 0xF900..=0xFAFF
        | 0xFE30..=0xFE4F
        | 0xFF00..=0xFF60
        | 0xFFE0..=0xFFE6
        | 0x20000..=0x3FFFD => 1.0,
        _ => 0.5,
    }
}

fn wrap_legend_label<S: PlotSink + ?Sized>(
    label: &str,
    width: f64,
    style: &ResolvedText,
    ops: &mut Emitter<'_, S>,
) -> Vec<String> {
    let mut remaining: String = label.chars().take(MAX_LABEL_CHARS).collect();
    let mut lines = Vec::new();
    while !remaining.is_empty() && text_width(&remaining, style, ops) > width {
        let mut end = 0;
        for (index, ch) in remaining.char_indices() {
            let next = index + ch.len_utf8();
            if end > 0 && text_width(&remaining[..next], style, ops) > width {
                break;
            }
            end = next;
        }
        let split = remaining[..end]
            .rfind(char::is_whitespace)
            .map(|index| index + remaining[index..].chars().next().unwrap().len_utf8())
            .unwrap_or(end);
        lines.push(remaining[..split].to_owned());
        remaining = remaining[split..].to_owned();
    }
    if !remaining.is_empty() || lines.is_empty() {
        lines.push(remaining);
    }
    lines
}

fn hex(color: &str) -> String {
    let color = color.split(';').next().unwrap_or_default();
    if color.starts_with('#') {
        color.to_owned()
    } else {
        format!("#{color}")
    }
}

fn series_color(series: Option<&PlotSeries<'_>>, index: usize) -> String {
    series
        .and_then(|series| series.color)
        .filter(|color| !color.is_empty())
        .map(hex)
        .unwrap_or_else(|| CHART_SERIES_COLORS[index % CHART_SERIES_COLORS.len()].to_owned())
}

/// How many points the series plots. `c:dPt` and `c:dLbl` overrides are
/// deliberately not counted: PowerPoint keeps an entry for a point the sheet
/// no longer has, and counting those drew empty categories past the data.
fn is_trend(series: &PlotSeries<'_>) -> bool {
    Paint::read(series.color.unwrap_or_default())
        .trend
        .is_some()
}

fn series_length(series: &PlotSeries<'_>) -> usize {
    series
        .categories
        .len()
        .max(series.values.len())
        .max(series.x_values.len())
        .max(series.bubble_sizes.len())
}

fn category_count(series: &[SeriesView<'_>]) -> usize {
    series.iter().map(SeriesView::length).max().unwrap_or(0)
}

/// What stands next to the axis for a category. Its outer levels are apart. A trend line may go on past the last one.
fn category_label(series: &[SeriesView<'_>], index: usize) -> String {
    if index >= category_count(series) {
        return String::new();
    }
    series
        .iter()
        .find_map(|series| series.series.categories.get(index))
        .and_then(|name| name.split(LEVELS).next())
        .map(str::to_owned)
        .unwrap_or_else(|| (index + 1).to_string())
}

/// The whole name of a category, such as `2024 Q1`.
fn category_name(levels: &str) -> String {
    levels.rsplit(LEVELS).collect::<Vec<_>>().join(" ")
}

/// The outer levels of the categories, such as the years over their quarters: the names from the axis outwards, each with
/// the categories that share it.
fn outer_levels(family: PlotFamily<'_>) -> Vec<Vec<(std::ops::Range<usize>, String)>> {
    let names = family
        .series
        .iter()
        .map(|series| series.series.categories)
        .find(|names| !names.is_empty())
        .unwrap_or_default();
    let depth = names
        .iter()
        .map(|name| name.matches(LEVELS).count())
        .max()
        .unwrap_or(0);
    (1..=depth)
        .map(|level| {
            let mut groups: Vec<(std::ops::Range<usize>, &str)> = Vec::new();
            for (index, name) in names.iter().enumerate() {
                // With what lies further out, as each year has its own first half.
                let own = name
                    .splitn(level + 1, LEVELS)
                    .nth(level)
                    .unwrap_or_default();
                match groups.last_mut() {
                    Some((range, same)) if *same == own => range.end = index + 1,
                    _ => groups.push((index..index + 1, own)),
                }
            }
            groups
                .into_iter()
                .map(|(range, own)| {
                    let name = own.split(LEVELS).next().unwrap_or_default();
                    (range, name.to_owned())
                })
                .collect()
        })
        .collect()
}

/// What an outer level takes beside the bars of a bar chart.
fn level_width<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    level: &[(std::ops::Range<usize>, String)],
    style: &ResolvedText,
) -> f64 {
    level
        .iter()
        .map(|(_, name)| {
            broken(ops, name, family.name_room, style)
                .split('\n')
                .map(|line| drawn_width(line, style, ops))
                .fold(0.0, f64::max)
        })
        .fold(0.0, f64::max)
        + 3.0 * LABELS_GAP
}

/// Maps a value onto the plot area, honouring log bases and reversed axes.
#[derive(Clone, Copy, Debug, PartialEq)]
struct ValueScale {
    min: f64,
    max: f64,
    /// `c:majorUnit`, or the rounded step the auto bounds were widened to.
    unit: f64,
    log_base: Option<f64>,
    reversed: bool,
    percent: bool,
}

impl ValueScale {
    /// Where `value` sits between the bounds, 0 at the axis start and 1 at its
    /// end, before any reversal.
    fn fraction(&self, value: f64) -> f64 {
        let raw = match self.log_base {
            Some(base) if base > 1.0 && self.min > 0.0 && self.max > self.min => {
                let log = |value: f64| fmath::log(value.max(f64::MIN_POSITIVE), base);
                (log(value.max(self.min)) - log(self.min)) / (log(self.max) - log(self.min))
            }
            _ if !(self.max - self.min).is_finite() => {
                (value * 0.5 - self.min * 0.5) / (self.max * 0.5 - self.min * 0.5)
            }
            _ => (value - self.min) / (self.max - self.min),
        };
        if raw.is_finite() { raw } else { 0.0 }
    }

    fn ratio(&self, value: f64) -> f64 {
        let fraction = self.fraction(value).clamp(0.0, 1.0);
        if self.reversed {
            1.0 - fraction
        } else {
            fraction
        }
    }

    fn y(&self, plot: PlotArea, value: f64) -> f64 {
        plot.y + (1.0 - self.ratio(value)) * plot.h
    }

    fn x(&self, plot: PlotArea, value: f64) -> f64 {
        plot.x + self.ratio(value) * plot.w
    }

    fn tick(&self, plot: PlotArea, transposed: bool, value: f64) -> f64 {
        if transposed {
            self.x(plot, value)
        } else {
            self.y(plot, value)
        }
    }

    /// The value the axis carries zero at, pulled inside the bounds.
    fn baseline(&self) -> f64 {
        0.0_f64.clamp(self.min, self.max)
    }

    fn format(&self, value: f64, code: Option<&str>) -> String {
        let unit = code
            .and_then(|code| code.strip_prefix(DISPLAY_UNIT))
            .and_then(|code| code.split_once(';'));
        let (value, code) = match unit {
            Some((unit, code)) => (value / unit.parse().unwrap_or(1.0), Some(code)),
            None => (value, code),
        };
        if let Some(formatted) = code.and_then(|code| format_with_code(value, code)) {
            return formatted;
        }
        if self.percent {
            return format_percent(value);
        }
        format_number(value)
    }
}

/// Positive and negative running totals per category, for a stacked family.
fn stacked_totals(family: PlotFamily<'_>) -> (f64, f64) {
    let (mut low, mut high) = (0.0_f64, 0.0_f64);
    let categories = category_count(family.series).min(MAX_PLOT_DATA_SCAN);
    for index in 0..categories {
        let (mut negative, mut positive) = (0.0_f64, 0.0_f64);
        for series in family.series {
            let value = series.value(index);
            if !value.is_finite() {
                continue;
            }
            if value < 0.0 {
                negative += value;
            } else {
                positive += value;
            }
        }
        low = low.min(negative);
        high = high.max(positive);
    }
    (low, high)
}

/// A percent-stacked family reaches 100% upward and, when a category carries
/// negative values, their share downward.
fn percent_range(family: PlotFamily<'_>) -> (f64, f64) {
    let (mut low, mut high) = (0.0_f64, 0.0_f64);
    let categories = category_count(family.series).min(MAX_PLOT_DATA_SCAN);
    for index in 0..categories {
        let (mut negative, mut total) = (0.0_f64, 0.0_f64);
        for series in family.series {
            let value = series.value(index);
            if !value.is_finite() {
                continue;
            }
            total += value.abs();
            if value < 0.0 {
                negative += value;
            }
        }
        if total > 0.0 {
            low = low.min(negative / total);
            high = high.max(1.0 + negative / total);
        }
    }
    (low, if high > 0.0 { high } else { 1.0 })
}

fn plain_range(family: PlotFamily<'_>) -> (f64, f64) {
    let (mut min, mut max) = (f64::INFINITY, f64::NEG_INFINITY);
    let mut remaining = MAX_PLOT_DATA_SCAN;
    for series in family.series {
        let samples = series
            .series
            .values
            .len()
            .max(series.series.points.len())
            .min(remaining);
        remaining -= samples;
        for index in 0..samples {
            // An area falls to 0 at an empty cell.
            let blank = (family.chart_type == "area").then_some(0.0);
            if let Some(value) = series.data_value(index).or(blank) {
                min = min.min(value);
                max = max.max(value);
            }
        }
    }
    (min, max)
}

fn data_range(family: PlotFamily<'_>) -> (f64, f64) {
    let (min, max) = match family.stacking() {
        Stacking::Percent => return percent_range(family),
        Stacking::Stacked => stacked_totals(family),
        Stacking::None => plain_range(family),
    };
    let trends = family.trends.iter().flat_map(|trend| trend.series.values);
    trends
        .map(|value| (*value, *value))
        .chain(error_range(family, false))
        .fold((min, max), |(min, max), (low, high)| {
            (min.min(low), max.max(high))
        })
}

/// The ends of an error bar, if the point has a value.
fn error_ends(
    family: PlotFamily<'_>,
    series_index: usize,
    index: usize,
    bars: &ErrorBars,
    spans: &mut Vec<(f64, f64)>,
) -> Option<(f64, f64)> {
    let series = &family.series[series_index];
    let own = match bars.across {
        true => series.x_value(index)?,
        false => series.data_value(index)?,
    };
    let (mut end, mut share) = (own, 1.0);
    if !bars.across && family.stacking() != Stacking::None {
        stacked_spans(family, index, spans);
        end = spans.get(series_index)?.1;
        if family.stacking() == Stacking::Percent {
            share = 1.0 / category_total(family, index);
        }
    }
    if bars.relative {
        share *= own.abs();
    }
    let amount = |amounts: &[f64]| match amounts {
        [one] => one * share,
        _ => amounts.get(index).map_or(0.0, |amount| amount * share),
    };
    let middle = bars.around.unwrap_or(end);
    let ends = (middle - amount(&bars.minus), middle + amount(&bars.plus));
    (ends.0.is_finite() && ends.1.is_finite()).then_some(ends)
}

/// The lowest and highest values that the error bars reach.
fn error_range(family: PlotFamily<'_>, across: bool) -> Option<(f64, f64)> {
    let spans = &mut Vec::new();
    let mut range = None;
    for (position, series) in family.series.iter().enumerate() {
        for bars in ErrorBars::read(series.series.color.unwrap_or_default()) {
            if bars.across != across {
                continue;
            }
            for index in 0..series.length().min(MAX_PLOT_DATA_SCAN) {
                if let Some((low, high)) = error_ends(family, position, index, &bars, spans) {
                    let (min, max) = range.unwrap_or((low, high));
                    range = Some((min.min(low).min(high), max.max(low).max(high)));
                }
            }
        }
    }
    range
}

/// Where the value axis has to start and end.
fn automatic_range(family: PlotFamily<'_>) -> (f64, f64) {
    let (min, max) = family.range.unwrap_or_else(|| data_range(family));
    let log = family.axis.is_some_and(|axis| axis.log_base.is_some());
    if family.chart_type == "radar" || log {
        return (min.min(0.0), max.max(0.0));
    }
    from_zero(min, max)
}

/// Excel begins an axis at 0, unless the smallest value is at least five sixths of the largest, and the same the other
/// way round for negative values.
fn from_zero(min: f64, max: f64) -> (f64, f64) {
    let (near, far) = if min > 0.0 { (min, max) } else { (max, min) };
    if min < max && near / far >= 5.0 / 6.0 {
        return (min, max);
    }
    (min.min(0.0), max.max(0.0))
}

/// The smallest `{1, 2, 5} x 10^k` at or above `rough`.
fn nice_unit(rough: f64) -> f64 {
    if rough <= 0.0 || !rough.is_finite() {
        return 1.0;
    }
    let decade = fmath::pow(10.0, fmath::log10(rough).floor());
    // 0.5 / 0.1 is 5.000000000000001.
    let scaled = rough / decade * (1.0 - 1e-9);
    let nice = if scaled <= 1.0 {
        1.0
    } else if scaled <= 2.0 {
        2.0
    } else if scaled <= 5.0 {
        5.0
    } else {
        10.0
    };
    let unit = nice * decade;
    if unit > 0.0 && unit.is_finite() {
        unit
    } else {
        1.0
    }
}

/// Excel's automatic major unit, which PowerPoint inherits and which does not
/// depend on how large the chart is drawn: the decade below the range, stepped
/// up to 2 or 5 decades once it would otherwise draw ten or twenty gridlines.
/// Measured against PowerPoint: a stacked column topping out at 60 is drawn
/// 0..70 in tens, never 0..60 in fives (#797).
fn excel_unit(range: f64) -> f64 {
    if !range.is_finite() || range <= 0.0 {
        return 1.0;
    }
    let major = fmath::pow(10.0, fmath::log10(range).round() - 1.0);
    let steps = range / major;
    if steps >= 20.0 {
        major * 5.0
    } else if steps >= 10.0 {
        major * 2.0
    } else {
        major
    }
}

/// Major intervals to aim for along `extent` px: one label per 20px, clamped to `2..=12`.
fn target_intervals(extent: f64) -> f64 {
    const LABEL_PITCH_PX: f64 = 20.0;
    let target = extent / LABEL_PITCH_PX;
    if target.is_finite() {
        target.clamp(2.0, 12.0)
    } else {
        4.0
    }
}

/// `value` moved outward to a multiple of `unit`.
fn round_to_unit(value: f64, unit: f64, up: bool) -> f64 {
    let steps = value / unit;
    if !steps.is_finite() {
        return value;
    }
    let rounded = if up {
        (steps - 1e-9).ceil()
    } else {
        (steps + 1e-9).floor()
    } * unit;
    if !rounded.is_finite() {
        return value;
    }
    // `(-1e-9).ceil() * unit` is -0.0, which formats as "-0".
    if rounded == 0.0 { 0.0 } else { rounded }
}

#[cfg(test)]
fn value_range(family: PlotFamily<'_>) -> (f64, f64) {
    let scale = value_scale(family);
    (scale.min, scale.max)
}

#[derive(Clone, Copy)]
enum ValueRangeRule {
    Scatter { intervals: f64 },
    Value,
}

/// Ignores non-finite pins; reversed pins collapse to min, equal pins and exhausted edges stay equal.
fn normalize_value_range(
    data: Option<(f64, f64)>,
    pins: PlotAxisRange,
    rule: ValueRangeRule,
    log_base: Option<f64>,
    major_unit: Option<f64>,
) -> (f64, f64, f64, Option<f64>) {
    let (mut min, mut max) = data
        .filter(|(min, max)| !min.is_nan() && !max.is_nan())
        .map(|(min, max)| (min.clamp(f64::MIN, f64::MAX), max.clamp(f64::MIN, f64::MAX)))
        .unwrap_or((0.0, 1.0));
    let pinned_min = pins.min.filter(|value| value.is_finite());
    let pinned_max = pins.max.filter(|value| value.is_finite());
    if let Some(value) = pinned_min {
        min = value;
    }
    if let Some(value) = pinned_max {
        max = value;
    }
    if max <= min {
        let expansion = |edge: f64, up: bool| match rule {
            ValueRangeRule::Scatter { .. } => edge.abs().max(1.0) * 0.05,
            ValueRangeRule::Value => {
                let shifted = if up { edge + 1.0 } else { edge - 1.0 };
                if shifted != edge {
                    1.0
                } else {
                    edge.abs().max(1.0) * 0.05
                }
            }
        };
        match (pinned_min, pinned_max) {
            (Some(_), None) => max = (min + expansion(min, true)).min(f64::MAX),
            (None, Some(_)) => min = (max - expansion(max, false)).max(f64::MIN),
            (Some(_), Some(_)) => max = min,
            (None, None) => {
                if matches!(rule, ValueRangeRule::Value)
                    && (min + 1.0).is_finite()
                    && min + 1.0 > min
                {
                    max = min + 1.0;
                } else {
                    let low = min.min(0.0);
                    let high = max.max(0.0);
                    (min, max) = if high > low {
                        (low, high)
                    } else {
                        (low, low + 1.0)
                    };
                }
            }
        }
    }
    let log_base = log_base.filter(|base| *base > 1.0 && base.is_finite() && min > 0.0);
    if matches!(rule, ValueRangeRule::Value) && log_base.is_none() {
        let span = max - min;
        let padding = if span.is_finite() {
            span * 0.05
        } else {
            (max * 0.5 - min * 0.5) * 0.1
        };
        if pinned_max.is_none() && max > 0.0 {
            max = (max + padding).min(f64::MAX);
        }
        if pinned_min.is_none() && min < 0.0 {
            min = (min - padding).max(f64::MIN);
        }
    }
    let unit = major_unit
        .filter(|unit| unit.is_finite() && *unit > 0.0)
        .unwrap_or_else(|| {
            let span = max - min;
            if span.is_finite() {
                match rule {
                    ValueRangeRule::Scatter { intervals } => nice_unit(span / intervals),
                    ValueRangeRule::Value => excel_unit(span),
                }
            } else {
                let span = max * 0.5 - min * 0.5;
                let half_unit = match rule {
                    ValueRangeRule::Scatter { intervals } => nice_unit(span / intervals),
                    ValueRangeRule::Value => excel_unit(span),
                };
                (half_unit * 2.0).min(f64::MAX)
            }
        });
    let unrounded = (min, max);
    if log_base.is_none() {
        if pinned_min.is_none() {
            min = round_to_unit(min, unit, false);
        }
        if pinned_max.is_none() {
            max = round_to_unit(max, unit, true);
        }
    }
    if max <= min && unrounded.1 > unrounded.0 {
        (min, max) = unrounded;
    }
    (min, max, unit, log_base)
}

fn value_scale(family: PlotFamily<'_>) -> ValueScale {
    let stacking = family.stacking();
    let (mut min, mut max) = automatic_range(family);
    let bounds = family
        .axis
        .map(|axis| axis.range)
        .or(family.value_axis)
        .unwrap_or_default();
    let data = (min, max);
    let overflow_scale = || {
        let (min, max, unit, log_base) = normalize_value_range(
            Some(data),
            bounds,
            ValueRangeRule::Value,
            family.axis.and_then(|axis| axis.log_base),
            family.axis.and_then(|axis| axis.major_unit),
        );
        ValueScale {
            min,
            max,
            unit,
            log_base,
            reversed: family.axis.is_some_and(|axis| axis.reversed),
            percent: stacking == Stacking::Percent,
        }
    };
    let pinned_min = bounds.min.filter(|value| value.is_finite());
    let pinned_max = bounds.max.filter(|value| value.is_finite());
    if let Some(value) = pinned_min {
        min = value;
    }
    if let Some(value) = pinned_max {
        max = value;
    }
    if !(max - min).is_finite() {
        return overflow_scale();
    }
    if max <= min {
        max = min + 1.0;
    }
    if !(max - min).is_finite() || max <= min {
        (min, max) = (0.0, 1.0);
    }
    let log_base = family
        .axis
        .and_then(|axis| axis.log_base)
        .filter(|base| *base > 1.0 && base.is_finite() && min > 0.0);
    // Excel pads an automatic bound by a twentieth of the data's own span
    // before rounding it out, which is what lifts a chart whose tallest bar
    // lands exactly on a gridline clear of the plot's top edge.
    let padding = (max - min) * 0.05;
    if log_base.is_none() && stacking != Stacking::Percent {
        if pinned_max.is_none() && max != 0.0 {
            max += padding;
        }
        if pinned_min.is_none() && min != 0.0 {
            min -= padding;
        }
    }
    if !(max - min).is_finite() {
        return overflow_scale();
    }
    let unit = family
        .axis
        .and_then(|axis| axis.major_unit)
        .filter(|unit| unit.is_finite() && *unit > 0.0)
        .unwrap_or_else(|| excel_unit(max - min));
    if log_base.is_none() {
        if pinned_min.is_none() {
            min = round_to_unit(min, unit, false);
        }
        if pinned_max.is_none() {
            max = round_to_unit(max, unit, true);
        }
    }

    ValueScale {
        min,
        max,
        unit,
        log_base,
        reversed: family.axis.is_some_and(|axis| axis.reversed),
        percent: stacking == Stacking::Percent,
    }
}

/// Tick values: powers of the base on a log axis, else a walk in `unit` or the scale's own.
fn axis_ticks(scale: ValueScale, unit: Option<f64>) -> Vec<f64> {
    let span = scale.max - scale.min;
    if !span.is_finite() {
        return overflow_axis_ticks(scale, unit);
    }
    if let Some(base) = scale.log_base {
        let first = fmath::log(scale.min, base).ceil();
        let last = fmath::log(scale.max, base).floor();
        if last >= first && (last - first) < MAX_PLOT_AXIS_TICKS as f64 {
            let ticks: Vec<f64> = (0..=(last - first) as usize)
                .map(|step| fmath::pow(base, first + step as f64))
                .filter(|value| value.is_finite())
                .collect();
            if ticks.len() >= 2 {
                return ticks;
            }
        }
    }
    let unit = unit
        .filter(|unit| unit.is_finite() && *unit > 0.0)
        .unwrap_or(scale.unit);
    if unit.is_finite() && unit > 0.0 {
        let steps = (span / unit).floor();
        if steps >= 1.0 && steps < MAX_PLOT_AXIS_TICKS as f64 {
            let mut ticks = Vec::new();
            let mut index = 0;
            while ticks.len() < MAX_PLOT_AXIS_TICKS {
                let value = scale.min + unit * index as f64;
                if !value.is_finite() || value > scale.max + unit * 1e-9 {
                    break;
                }
                // Such as -0.3 + 3 * 0.1.
                let is_zero = value.abs() < scale.min.abs() * 1e-12;
                ticks.push(if is_zero { 0.0 } else { value });
                index += 1;
            }
            if ticks.len() >= 2 {
                return ticks;
            }
        }
    }
    (0..=4)
        .map(|step| match step {
            4 => scale.max,
            step => scale.min + span * step as f64 / 4.0,
        })
        .collect()
}

fn overflow_axis_ticks(scale: ValueScale, unit: Option<f64>) -> Vec<f64> {
    if let Some(base) = scale.log_base {
        let first = fmath::log(scale.min, base).ceil();
        let last = fmath::log(scale.max, base).floor();
        if last >= first && (last - first) < MAX_PLOT_AXIS_TICKS as f64 {
            let ticks: Vec<f64> = (0..=(last - first) as usize)
                .map(|step| fmath::pow(base, first + step as f64))
                .filter(|value| value.is_finite())
                .collect();
            if ticks.len() >= 2 {
                return ticks;
            }
        }
    }
    let unit = unit
        .filter(|unit| unit.is_finite() && *unit > 0.0)
        .unwrap_or(scale.unit);
    if unit.is_finite() && unit > 0.0 {
        let steps = ((scale.max * 0.5 - scale.min * 0.5) / (unit * 0.5)).floor();
        if steps >= 1.0 && steps < MAX_PLOT_AXIS_TICKS as f64 {
            let mut ticks = Vec::new();
            let mut index = 0;
            while ticks.len() < MAX_PLOT_AXIS_TICKS {
                let value = (scale.min * 0.5 + (unit * 0.5) * index as f64) * 2.0;
                if !value.is_finite()
                    || value > (scale.max + unit * 1e-9).min(f64::MAX)
                    || ticks.last().is_some_and(|last| value <= *last)
                {
                    break;
                }
                ticks.push(value);
                index += 1;
            }
            if ticks.len() >= 2 {
                return ticks;
            }
        }
    }
    let mut ticks: Vec<f64> = (0..=4)
        .map(|step| match step {
            4 => scale.max,
            step => {
                let fraction = step as f64 / 4.0;
                (scale.min * 0.5 + (scale.max * 0.5 - scale.min * 0.5) * fraction) * 2.0
            }
        })
        .collect();
    if scale.max > scale.min {
        ticks.dedup();
    }
    ticks
}

/// A gridline whose `c:spPr` draws no line is declared only to be hidden.
fn draws_no_line(line: Option<PlotLine<'_>>) -> bool {
    line.is_some_and(|line| line.none)
}

/// Half-length of a tick mark drawn for `mark`, and whether it crosses.
fn tick_extents(mark: Option<&str>) -> Option<(f64, f64)> {
    match mark? {
        "in" => Some((0.0, TICK_LEN)),
        "out" => Some((TICK_LEN, 0.0)),
        "cross" => Some((TICK_LEN / 2.0, TICK_LEN / 2.0)),
        _ => None,
    }
}

/// The stroke of an axis' own edge line, or `None` when its `c:spPr/a:ln` is
/// `a:noFill`. An axis that declares no outline keeps the chart default.
fn axis_stroke<'a>(axis: Option<&'a PlotAxis<'a>>) -> Option<(&'a str, f64)> {
    match axis.and_then(|axis| axis.line) {
        Some(line) if line.none => None,
        Some(line) => Some((
            line.color.unwrap_or(CHART_AXIS_COLOR),
            axis_line_width(line.width_emu),
        )),
        None => Some((CHART_AXIS_COLOR, 1.0)),
    }
}

/// `a:ln/@w` as device pixels at the 96 DPI the plot geometry works in, never
/// below the hairline a rasteriser would round it up to anyway.
fn line_width(width_emu: Option<f64>, default_px: f64) -> f64 {
    match width_emu {
        Some(emu) if emu.is_finite() => (emu / EMU_PER_PIXEL).clamp(1.0, MAX_LINE_PX),
        _ => default_px,
    }
}

fn axis_line_width(width_emu: Option<f64>) -> f64 {
    line_width(width_emu, 1.0)
}

/// The outline that `line` asks for.
fn outline(line: ChartLine) -> Option<PlotStroke> {
    Some(PlotStroke {
        color: line.color.filter(|_| !line.none)?,
        width: line_width(line.width_emu, 1.0),
    })
}

/// The width a series' own line is drawn at, or `None` when its `c:spPr/a:ln`
/// is `a:noFill`.
fn series_line_width(series: &PlotSeries<'_>) -> Option<f64> {
    let own = series.color.and_then(|color| Paint::read(color).line);
    match series.line.or(own.as_ref().map(plot_line_from_model)) {
        Some(line) if line.none => None,
        line => Some(line_width(
            line.and_then(|line| line.width_emu),
            DEFAULT_SERIES_LINE_PX,
        )),
    }
}

fn emit_axes<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
) {
    if family.axis_drawn {
        return;
    }
    let transposed = family.transposed();
    let scale = value_scale(family);
    let axis = family.axis;
    let hidden = axis.is_some_and(|axis| axis.hidden);
    let labels_hidden = axis_labels_hidden(axis);
    let labels_far = axis_labels_far(
        axis,
        family.x_axis.or(family.category_axis),
        family.secondary,
    );
    let major_grid =
        axis.is_none_or(|axis| axis.major_gridlines && !draws_no_line(axis.major_gridline));
    let minor_grid =
        axis.is_some_and(|axis| axis.minor_gridlines && !draws_no_line(axis.minor_gridline));
    let number_format = axis.and_then(|axis| axis.number_format);
    let tick_style = &family.scoped(axis.map(|axis| axis.text).unwrap_or_default());
    let (edge, outward) = match (transposed, family.secondary) {
        (true, false) => (plot.y + plot.h, 1.0),
        (true, true) => (plot.y, -1.0),
        (false, false) => (plot.x, -1.0),
        (false, true) => (plot.x + plot.w, 1.0),
    };

    if let Some(minor_unit) = axis.and_then(|axis| axis.minor_unit).filter(|_| minor_grid) {
        for value in axis_ticks(scale, Some(minor_unit)) {
            push_value_gridline(
                ops,
                plot,
                transposed,
                scale.tick(plot, transposed, value),
                0.25,
            );
        }
    }
    let mut widest: f64 = 0.0;
    let ticks = axis_ticks(scale, axis.and_then(|axis| axis.major_unit));
    // Beside each other, only every so manieth number may have room.
    let every = match ticks.as_slice() {
        [first, second, ..] if transposed && !labels_hidden => {
            let widths = ticks
                .iter()
                .map(|value| drawn_width(&scale.format(*value, number_format), tick_style, ops))
                .collect::<Vec<_>>();
            let slot = (scale.x(plot, *first) - scale.x(plot, *second)).abs();
            labels_apart(&widths, slot, 1)
        }
        _ => 1,
    };
    for (index, value) in ticks.into_iter().enumerate().rev() {
        if ops.exhausted() {
            return;
        }
        let at = scale.tick(plot, transposed, value);
        if major_grid {
            push_value_gridline(ops, plot, transposed, at, 0.5);
        }
        if hidden {
            continue;
        }
        if !labels_hidden && index % every == 0 {
            let text = scale.format(value, number_format);
            let width = axis_text_width(&text, tick_style, ops);
            widest = widest.max(width);
            if transposed {
                let baseline = if labels_far {
                    plot.y - label_gap(tick_style) - 0.25 * tick_style.font.size_px
                } else {
                    baseline_below(plot.y + plot.h, tick_style)
                };
                push_text_aligned(
                    ops,
                    &text,
                    at - width,
                    baseline,
                    width * 2.0,
                    tick_style,
                    TextAnchor::Center,
                );
            } else {
                let label_x = if labels_far {
                    plot.x + plot.w + label_gap(tick_style)
                } else {
                    plot.x - label_gap(tick_style) - width
                };
                push_text_aligned(
                    ops,
                    &text,
                    label_x,
                    baseline_centred(at, tick_style),
                    width,
                    tick_style,
                    if labels_far {
                        TextAnchor::Start
                    } else {
                        TextAnchor::End
                    },
                );
            }
        }
        if let Some((outer, inner)) = tick_extents(axis.and_then(|axis| axis.major_tick_mark)) {
            let (near, far) = (edge + outward * outer, edge - outward * inner);
            if transposed {
                push_line(ops, at, near, at, far, CHART_AXIS_COLOR, 1.0);
            } else {
                push_line(ops, near, at, far, at, CHART_AXIS_COLOR, 1.0);
            }
        }
    }
    if family.secondary {
        if let Some((color, width)) = axis_stroke(axis) {
            if transposed {
                push_line(ops, plot.x, plot.y, plot.x + plot.w, plot.y, color, width);
            } else {
                push_line(
                    ops,
                    plot.x + plot.w,
                    plot.y,
                    plot.x + plot.w,
                    plot.y + plot.h,
                    color,
                    width,
                );
            }
        }
        return;
    }
    let (left, bottom) = if transposed {
        (axis_stroke(family.category_axis), axis_stroke(axis))
    } else {
        (axis_stroke(axis), axis_stroke(family.category_axis))
    };
    if let Some((color, width)) = left {
        push_line(ops, plot.x, plot.y, plot.x, plot.y + plot.h, color, width);
    }
    if let Some((color, width)) = bottom {
        push_line(
            ops,
            plot.x,
            plot.y + plot.h,
            plot.x + plot.w,
            plot.y + plot.h,
            color,
            width,
        );
    }
    let category_style = family.category_text();
    let below_labels = if transposed {
        (!axis_labels_hidden(axis) && !axis_labels_far(axis, family.category_axis, false))
            .then_some(tick_style)
    } else {
        let category_axis = family.x_axis.or(family.category_axis);
        (!axis_labels_hidden(category_axis) && !axis_labels_far(category_axis, axis, false))
            .then_some(&category_style)
    };
    let lines = if transposed {
        1
    } else {
        LabelFit::new(ops, family, plot.w).lines + outer_levels(family).len()
    };
    let mut below = below_plot(plot, below_labels, lines, tick_style);
    below.1 += family.below_labels;
    emit_outer_levels(ops, family, plot, &category_style);
    let (value_title, category_title) = if transposed {
        (below, left_of_plot(plot))
    } else {
        (left_of_plot(plot), below)
    };
    if let Some(title) = family.axis_titles.value.filter(|title| !title.is_empty()) {
        if transposed {
            push_text_aligned(
                ops,
                title,
                value_title.0,
                value_title.1,
                value_title.2,
                tick_style,
                TextAnchor::Center,
            );
        } else if ops.sink.turns_text() {
            // PowerPoint stands a value-axis title on its side, centred on the
            // axis it names; the baseline sits half an ascent below the centre
            // the box turns about.
            push_text_turned(
                ops,
                title,
                plot.x
                    - label_gap(tick_style)
                    - widest
                    - AXIS_TITLE_EM / 2.0 * tick_style.font.size_px
                    - plot.h / 2.0,
                plot.y + plot.h / 2.0 + tick_style.font.size_px * 0.34,
                plot.h,
                tick_style,
                TextAnchor::Center,
                -90.0,
            );
        }
    }
    if let Some(title) = family
        .axis_titles
        .category
        .filter(|title| !title.is_empty())
    {
        push_text_aligned(
            ops,
            title,
            category_title.0,
            category_title.1,
            category_title.2,
            tick_style,
            if transposed {
                TextAnchor::Start
            } else {
                TextAnchor::Center
            },
        );
    }
}

/// The outer levels of the categories beyond the labels next to the axis, each name in the middle of its categories, with
/// a line between one and the next.
fn emit_outer_levels<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    style: &ResolvedText,
) {
    let levels = outer_levels(family);
    if levels.is_empty()
        || family.suppress_category_labels
        || axis_labels_hidden(family.category_axis)
    {
        return;
    }
    let count = family.count();
    let far = axis_labels_far(family.category_axis, family.axis, false);
    let beyond = if far { -1.0 } else { 1.0 };
    let transposed = family.transposed();
    let fit = LabelFit::new(ops, family, if transposed { plot.h } else { plot.w });
    let line = LABEL_LINE_EM * style.font.size_px;
    // How far the labels next to the axis reach.
    let mut from = label_gap(style)
        + if transposed {
            (0..count.min(MAX_PLOT_DATA_SCAN))
                .map(|index| {
                    bar_name(ops, family, index, style)
                        .split('\n')
                        .map(|line| axis_text_width(line, style, ops))
                        .fold(0.0, f64::max)
                })
                .fold(0.0, f64::max)
        } else {
            line * fit.lines as f64
        };
    // Where not every category has its label, one may reach over a line between two groups.
    let lines_from = if fit.every == 1 { TICK_LEN } else { from };
    for level in &levels {
        let deep = if transposed {
            level_width(ops, family, level, style)
        } else {
            line
        };
        let to = from + deep;
        let mut drawn_to = f64::NEG_INFINITY;
        let mut groups = level.iter().collect::<Vec<_>>();
        groups.sort_by_key(|(range, _)| category_position(family, range.start, count));
        for (range, name) in groups {
            if ops.exhausted() {
                return;
            }
            let place = |index| {
                let position = category_position(family, index, count) as f64 + 0.5;
                position / count as f64
            };
            let (a, b) = (place(range.start), place(range.end - 1));
            let half = 0.5 / count as f64;
            let (start, middle) = (a.min(b) - half, (a + b) / 2.0);
            if transposed {
                let edge = if far { plot.x + plot.w } else { plot.x };
                let name = broken(ops, name, family.name_room, style);
                let height = line * name.split('\n').count() as f64;
                let top = plot.y + plot.h * middle - height / 2.0;
                if top < drawn_to {
                    continue;
                }
                drawn_to = top + height;
                for (index, text) in name.split('\n').enumerate() {
                    push_text_aligned(
                        ops,
                        text,
                        if far {
                            edge + from + LABELS_GAP
                        } else {
                            edge - to
                        },
                        baseline_centred(top + line * (index as f64 + 0.5), style),
                        deep - LABELS_GAP,
                        style,
                        TextAnchor::Center,
                    );
                }
                if start > half {
                    let at = plot.y + plot.h * start;
                    let (from, to) = (edge - beyond * lines_from, edge - beyond * to);
                    push_line(ops, from, at, to, at, CHART_GRID_COLOR, 1.0);
                }
                continue;
            }
            let edge = if far { plot.y } else { plot.y + plot.h };
            let (x, width) = (
                plot.x + plot.w * middle,
                drawn_width(name, style, ops) + 2.0,
            );
            if x - width / 2.0 < drawn_to + LABELS_GAP {
                continue;
            }
            drawn_to = x + width / 2.0;
            push_text_aligned(
                ops,
                name,
                x - width / 2.0,
                edge + beyond * (from + if far { 0.25 } else { 0.75 } * style.font.size_px),
                width,
                style,
                TextAnchor::Center,
            );
            if start > half {
                let at = plot.x + plot.w * start;
                let (from, to) = (edge + beyond * lines_from, edge + beyond * to);
                push_line(ops, at, from, at, to, CHART_GRID_COLOR, 1.0);
            }
        }
        from = to;
    }
}

fn left_of_plot(plot: PlotArea) -> (f64, f64, f64) {
    (
        plot.x - plot.gutter + 4.0,
        plot.y - 5.0,
        plot.w + plot.gutter - 4.0,
    )
}

/// An axis title's box under the labels hung below the plot.
fn below_plot(
    plot: PlotArea,
    labels: Option<&ResolvedText>,
    lines: usize,
    title: &ResolvedText,
) -> (f64, f64, f64) {
    (
        plot.x,
        plot.y
            + plot.h
            + labels.map_or(0.0, |labels| {
                let more = LABEL_LINE_EM * lines.saturating_sub(1) as f64;
                label_gap(labels) + labels.font.size_px * (1.0 + more)
            })
            + title.font.size_px,
        plot.w,
    )
}

fn push_value_gridline<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    plot: PlotArea,
    transposed: bool,
    at: f64,
    width: f64,
) {
    if transposed {
        push_line(
            ops,
            at,
            plot.y,
            at,
            plot.y + plot.h,
            CHART_GRID_COLOR,
            width,
        );
    } else {
        push_line(
            ops,
            plot.x,
            at,
            plot.x + plot.w,
            at,
            CHART_GRID_COLOR,
            width,
        );
    }
}
/// What a point's data label reads, composing the `c:dLbls` fields the series
/// switched on. A literal `c:dLbl` text, or a host-injected label, wins whole.
fn point_label(
    family: PlotFamily<'_>,
    series: &SeriesView<'_>,
    index: usize,
    percent_total: f64,
) -> Option<String> {
    let point = series.point(index);
    // A cell the sheet left blank is not plotted and takes no label.
    series.data_value(index)?;
    let spec_for_runs = point_label_spec(series, index);
    if let Some(runs) = point.and_then(|point| point.label_runs) {
        let number_format = spec_for_runs.and_then(|spec| spec.number_format);
        return Some(
            runs.iter()
                .map(|run| match run {
                    super::model::ChartLabelRun::Text(text) => label_part(text),
                    super::model::ChartLabelRun::Field(field) => {
                        label_field(field, family, series, index, percent_total, number_format)
                    }
                })
                .flat_map(|part| part.chars().collect::<Vec<_>>())
                .take(5 * MAX_LABEL_CHARS)
                .collect(),
        );
    }
    if let Some(text) = point.and_then(|point| point.label) {
        return Some(label_part(text));
    }
    let spec = spec_for_runs?;
    if !spec.shows_anything() {
        return None;
    }
    let separator = label_part(spec.separator.unwrap_or(", "));
    let mut parts: Vec<String> = Vec::with_capacity(4);
    if spec.show_series_name
        && let Some(name) = series.series.name
    {
        parts.push(label_part(name));
    }
    if spec.show_category_name {
        parts.push(label_category(family.series, index));
    }
    let value = series.value(index);
    if spec.show_value {
        parts.push(
            spec.number_format
                .and_then(|code| format_with_code(value, code))
                .unwrap_or_else(|| format_number(value)),
        );
    }
    if spec.show_percent {
        parts.push(if percent_total > 0.0 {
            format_percent(value / percent_total)
        } else {
            format_percent(0.0)
        });
    }
    if spec.show_bubble_size {
        parts.push(format_number(series.bubble_size(index)));
    }
    (!parts.is_empty()).then(|| {
        parts
            .iter()
            .map(|part| label_part(part))
            .collect::<Vec<_>>()
            .join(&separator)
    })
}

fn label_part(text: &str) -> String {
    text.chars().take(MAX_LABEL_CHARS).collect()
}

fn label_category(series: &[SeriesView<'_>], index: usize) -> String {
    series
        .iter()
        .find_map(|series| series.series.categories.get(index))
        .map(|text| label_part(&category_name(text)))
        .unwrap_or_else(|| (index + 1).to_string())
}

/// What an `a:fld` inside a `c:tx` stands for, drawn from the point it labels.
fn label_field(
    field: &str,
    family: PlotFamily<'_>,
    series: &SeriesView<'_>,
    index: usize,
    percent_total: f64,
    number_format: Option<&str>,
) -> String {
    let formatted = |value: f64| format_value(value, number_format);
    match field {
        "SERIESNAME" => label_part(series.series.name.unwrap_or_default()),
        "CATEGORYNAME" => label_category(family.series, index),
        "VALUE" => formatted(series.value(index)),
        "PERCENTAGE" => {
            let share = if percent_total > 0.0 {
                series.value(index) / percent_total
            } else {
                0.0
            };
            number_format
                .and_then(|code| format_with_code(share, code))
                .unwrap_or_else(|| format_percent(share))
        }
        _ => String::new(),
    }
}

/// The series the chart draws, by plot group, read within `scan`.
fn plotted_views<'a>(chart: &'a PlotChart<'_>, scan: &mut ScanBudget) -> Vec<Vec<SeriesView<'a>>> {
    if chart.plot_groups.is_empty() {
        vec![series_views(&chart.series, scan)]
    } else {
        chart
            .plot_groups
            .iter()
            .take(MAX_PLOT_GROUPS)
            .map(|group| series_views(&group.series, scan))
            .collect()
    }
}

/// A series the chart draws, read exactly as the drawing reads it.
pub(crate) struct PlottedSeries<'a>(SeriesView<'a>);

impl<'a> PlottedSeries<'a> {
    pub(crate) fn series(&self) -> &'a PlotSeries<'a> {
        self.0.series
    }

    /// The number format the data label at `index` uses: the point's own
    /// label, else the series'. `None` where no label names one.
    pub(crate) fn label_number_format(&self, index: usize) -> Option<&'a str> {
        point_label_spec(&self.0, index).and_then(|spec| spec.number_format)
    }
}

/// Every series the chart draws, in drawing order, within the same scan
/// budget the drawing spends, so a series or point it leaves out is left out
/// here too.
pub(crate) fn plotted_series<'a>(chart: &'a PlotChart<'_>) -> Vec<PlottedSeries<'a>> {
    plotted_views(chart, &mut ScanBudget::new())
        .into_iter()
        .flatten()
        .map(PlottedSeries)
        .collect()
}

fn point_label_spec<'a>(series: &SeriesView<'a>, index: usize) -> Option<PlotDataLabels<'a>> {
    series
        .point(index)
        .and_then(|point| point.labels)
        .or(series.series.labels)
}

/// What `c:showPercent` divides by outside a pie: the category total across
/// every series the family draws.
fn category_total(family: PlotFamily<'_>, index: usize) -> f64 {
    family
        .series
        .iter()
        .map(|series| series.value(index).abs())
        .filter(|value| value.is_finite())
        .sum()
}

/// The label swatch `c:showLegendKey` asks for, drawn before the text.
fn push_legend_key<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    series: &SeriesView<'_>,
    series_index: usize,
    index: usize,
    x: f64,
    baseline_y: f64,
) {
    let shows = point_label_spec(series, index).is_some_and(|labels| labels.show_legend_key);
    if shows {
        push_rect(
            ops,
            x - 10.0,
            baseline_y - 7.0,
            7.0,
            7.0,
            &series.point_color(index, series_index),
        );
    }
}

/// Draws one point's data label at `(x, baseline_y)`, with its legend key.
#[allow(clippy::too_many_arguments)]
fn push_point_label<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    series: &SeriesView<'_>,
    series_index: usize,
    index: usize,
    x: f64,
    baseline_y: f64,
    width: f64,
    percent_total: f64,
    align: TextAnchor,
) {
    let Some(text) = point_label(family, series, index, percent_total) else {
        return;
    };
    push_point_label_text(
        ops,
        family,
        series,
        series_index,
        index,
        &text,
        x,
        baseline_y,
        width,
        align,
    );
}

/// Draws one point's already formatted data label at `(x, baseline_y)`, with
/// its legend key.
#[allow(clippy::too_many_arguments)]
fn push_point_label_text<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    series: &SeriesView<'_>,
    series_index: usize,
    index: usize,
    text: &str,
    x: f64,
    baseline_y: f64,
    width: f64,
    align: TextAnchor,
) {
    let scope = point_label_spec(series, index)
        .map(|labels| labels.text)
        .unwrap_or_default();
    let style = family.scoped(scope);
    let shows_key = point_label_spec(series, index).is_some_and(|labels| labels.show_legend_key);
    let lines: Vec<(&str, f64)> = text
        .split('\n')
        .map(|line| {
            let line = line.trim();
            let advance = if matches!(align, TextAnchor::End) || shows_key {
                text_width(line, &style, ops)
            } else {
                width
            };
            (line, advance)
        })
        .collect();
    let measured_width = lines
        .iter()
        .map(|(_, advance)| *advance)
        .fold(0.0, f64::max);
    let (x, width) = if matches!(align, TextAnchor::End) {
        (x + width - measured_width, measured_width)
    } else {
        (x, width)
    };
    let left = if matches!(align, TextAnchor::Center) {
        x + (width - measured_width) / 2.0
    } else {
        x
    };
    push_legend_key(ops, series, series_index, index, left, baseline_y);
    let step = style.font.size_px * 1.2;
    let top = baseline_y - step * (lines.len() as f64 - 1.0) / 2.0;
    for (line, (text, advance)) in lines.iter().enumerate() {
        let (left, line_width) = if matches!(align, TextAnchor::End) {
            (x + width - *advance, *advance)
        } else {
            (x, width)
        };
        push_text_aligned(
            ops,
            text,
            left,
            top + step * line as f64,
            line_width,
            &style,
            align,
        );
    }
}

/// Width of the box a marker's label is aligned in.
const MARKER_LABEL_WIDTH: f64 = 48.0;

/// Labels a marker at `point` on the side `c:dLblPos` names: right of it
/// unless the deck says otherwise, as Office does for lines and scatters.
#[allow(clippy::too_many_arguments)]
fn push_marker_label<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    series: &SeriesView<'_>,
    series_index: usize,
    index: usize,
    (x, y): (f64, f64),
    size: f64,
    percent_total: f64,
) {
    let spec = point_label_spec(series, index);
    let font_px = family
        .scoped(spec.map(|labels| labels.text).unwrap_or_default())
        .font
        .size_px;
    let reach = size / 2.0 + 3.0;
    let middle = y + font_px * 0.35;
    let centred = x - MARKER_LABEL_WIDTH / 2.0;
    let (left, baseline, align) = match spec.and_then(|labels| labels.position) {
        Some("t") => (centred, y - reach - font_px * 0.25, TextAnchor::Center),
        Some("b") => (centred, y + reach + font_px * 0.75, TextAnchor::Center),
        Some("ctr") => (centred, middle, TextAnchor::Center),
        Some("l") => (x - reach - MARKER_LABEL_WIDTH, middle, TextAnchor::Center),
        _ => (x + reach, middle, TextAnchor::Start),
    };
    push_point_label(
        ops,
        family,
        series,
        series_index,
        index,
        left,
        baseline,
        MARKER_LABEL_WIDTH,
        percent_total,
        align,
    );
}

/// The label anchor and the side of it occupied by the text.
fn bar_label_anchor(position: &str, base: f64, end: f64, fallback: f64, gap: f64) -> (f64, f64) {
    let direction = if end == base {
        fallback
    } else {
        (end - base).signum()
    };
    let (fraction, offset): (f64, f64) = match position {
        "ctr" => (0.5, 0.0),
        "inEnd" => (1.0, -gap),
        "inBase" => (0.0, gap),
        _ => (1.0, gap),
    };
    let side = if offset == 0.0 {
        0.0
    } else {
        direction * offset.signum()
    };
    (base + (end - base) * fraction + direction * offset, side)
}

/// Radius reduction from PowerPoint and Excel measurements of automatic pie labels.
const PIE_LABEL_RADIUS_SCALE: f64 = 0.865;
/// Inside-end rim clearance from PowerPoint and Excel measurements, in pixels.
const PIE_LABEL_INSIDE_GAP: f64 = 10.0;
/// Best-fit rim clearance from PowerPoint and Excel measurements, in pixels.
const PIE_LABEL_BEST_FIT_GAP: f64 = 7.0;
/// Outside rim clearance from PowerPoint and Excel measurements, in pixels.
const PIE_LABEL_OUTSIDE_GAP: f64 = 4.0;
/// Radius-dependent outside clearance from PowerPoint and Excel measurements.
const PIE_LABEL_OUTSIDE_RADIUS_GAP: f64 = 0.04;

/// Distance from a wedge's centre to its measured label box's centre.
fn pie_label_reach(
    position: Option<&str>,
    r: f64,
    inner_r: Option<f64>,
    (half_w, half_h): (f64, f64),
    middle: f64,
    sweep: f64,
) -> f64 {
    if let Some(inner_r) = inner_r {
        return (r + inner_r) / 2.0;
    }
    if position == Some("ctr") {
        return r / 2.0;
    }
    let (sin, cos) = fmath::sin_cos(middle);
    let farthest = |d: f64| fmath::hypot(d * cos.abs() + half_w, d * sin.abs() + half_h);
    let nearest = |d: f64| {
        fmath::hypot(
            (d * cos.abs() - half_w).max(0.0),
            (d * sin.abs() - half_h).max(0.0),
        )
    };
    let gap = if position == Some("inEnd") {
        PIE_LABEL_INSIDE_GAP
    } else {
        PIE_LABEL_BEST_FIT_GAP
    };
    let target = (r - gap).max(0.0);
    let mut low = 0.0;
    let mut high = r;
    for _ in 0..64 {
        let d = (low + high) / 2.0;
        if farthest(d) > target {
            high = d;
        } else {
            low = d;
        }
    }
    let inside = (low + high) / 2.0;
    let whole = sweep >= std::f64::consts::TAU - 1e-9;
    let clear_of_centre = inside * cos.abs() > half_w || inside * sin.abs() > half_h;
    let fits = farthest(inside) <= target + 0.5
        && (whole
            || (clear_of_centre
                && [-half_w, half_w].into_iter().all(|dx| {
                    [-half_h, half_h].into_iter().all(|dy| {
                        let angle = fmath::atan2(inside * sin + dy, inside * cos + dx) - middle;
                        fmath::atan2(fmath::sin(angle), fmath::cos(angle)).abs() <= sweep / 2.0
                    })
                })));
    if position == Some("inEnd") || (position != Some("outEnd") && fits) {
        return inside;
    }
    let target = r + PIE_LABEL_OUTSIDE_GAP + PIE_LABEL_OUTSIDE_RADIUS_GAP * r;
    low = 0.0;
    high = target + half_w + half_h;
    for _ in 0..64 {
        let d = (low + high) / 2.0;
        if nearest(d) < target {
            low = d;
        } else {
            high = d;
        }
    }
    (low + high) / 2.0
}

/// Where one category's bars sit inside its slot, from `c:gapWidth` and
/// `c:overlap`.
#[derive(Clone, Copy)]
struct BarBands {
    slot: f64,
    bar: f64,
    lead: f64,
    step: f64,
}

fn bar_bands(family: PlotFamily<'_>, categories: usize, extent: f64) -> BarBands {
    let stacking = family.stacking();
    let lanes = if stacking == Stacking::None {
        family.series.len().max(1)
    } else {
        1
    };
    let gap = family
        .group
        .and_then(|group| group.gap_width)
        .filter(|gap| gap.is_finite())
        .unwrap_or(150.0)
        .clamp(0.0, 500.0)
        / 100.0;
    let overlap = family
        .group
        .and_then(|group| group.overlap)
        .filter(|overlap| overlap.is_finite())
        .unwrap_or(if stacking == Stacking::None {
            0.0
        } else {
            100.0
        })
        .clamp(-100.0, 100.0)
        / 100.0;
    let slot = extent / categories.max(1) as f64;
    let span = lanes as f64 - (lanes as f64 - 1.0) * overlap;
    let bar = (slot / (span + gap).max(0.1)).clamp(0.5, extent.max(0.5));
    BarBands {
        slot,
        bar,
        lead: (slot - bar * span).max(0.0) / 2.0,
        step: bar * (1.0 - overlap),
    }
}

/// Category slot in screen order.
fn category_position(family: PlotFamily<'_>, index: usize, count: usize) -> i64 {
    match family.dates {
        Some(dates) => turned(family, dates.place(index).unwrap_or(0), dates.slots),
        None => turned(family, index as i64, count),
    }
}

/// The place in screen order, where the axis may start at the other end.
fn turned(family: PlotFamily<'_>, place: i64, count: usize) -> i64 {
    let reversed = family.category_axis.is_some_and(|axis| axis.reversed);
    if reversed != family.transposed() {
        count as i64 - 1 - place
    } else {
        place
    }
}

/// How far the middle of a place is along the axis, from 0 to 1. A point sits
/// mid-band, or on the category's tick when the value axis crosses there
/// (`midCat`).
fn slot_middle(family: PlotFamily<'_>, place: f64) -> f64 {
    let slots = family.slots().max(1) as f64;
    let on_ticks = family.axis.and_then(|axis| axis.cross_between) == Some("midCat");
    if on_ticks && family.chart_type != "column" && !family.transposed() {
        place / (slots - 1.0).max(1.0)
    } else {
        (place + 0.5) / slots
    }
}

/// The `[start, end]` value span each series occupies in one category, piled
/// up for a stacked family and measured from the baseline otherwise.
fn stacked_spans(family: PlotFamily<'_>, category: usize, spans: &mut Vec<(f64, f64)>) {
    spans.clear();
    let stacking = family.stacking();
    let total: f64 = if stacking == Stacking::Percent {
        family
            .series
            .iter()
            .map(|series| series.value(category).abs())
            .filter(|value| value.is_finite())
            .sum()
    } else {
        0.0
    };
    let (mut positive, mut negative) = (0.0_f64, 0.0_f64);
    for series in family.series {
        let mut value = series.value(category);
        if !value.is_finite() {
            value = 0.0;
        }
        if stacking == Stacking::Percent {
            value = if total > 0.0 { value / total } else { 0.0 };
        }
        match stacking {
            Stacking::None => spans.push((0.0, value)),
            _ if value < 0.0 => {
                spans.push((negative, negative + value));
                negative += value;
            }
            _ => {
                spans.push((positive, positive + value));
                positive += value;
            }
        }
    }
}

fn emit_bar<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
) {
    let cat_count = family.count();
    if cat_count == 0 || family.series.is_empty() {
        return;
    }
    let horizontal = family.transposed();
    let stacked = family.stacking() != Stacking::None;
    emit_axes(ops, family, plot);
    let scale = value_scale(family);
    let extent = if horizontal { plot.h } else { plot.w };
    let bands = bar_bands(family, family.slots(), extent);
    let category_style = &family.category_text();
    let fit = LabelFit::new(ops, family, extent);
    if let Some(dates) = family.dates {
        emit_date_labels(ops, family, dates, plot);
    }
    let shown = family.order(cat_count).into_iter();
    let shown: Vec<_> = shown.filter(|index| family.shows(*index)).collect();
    let spans = &mut Vec::with_capacity(family.series.len());
    let mut ends: Vec<LinePoints> = vec![Vec::new(); family.series.len()];
    for &cat_idx in &shown {
        if ops.exhausted() {
            return;
        }
        let slot = bands.slot * category_position(family, cat_idx, cat_count) as f64;
        let label = match horizontal {
            true => bar_name(ops, family, cat_idx, category_style),
            false => fit.broken(ops, &category_label(family.series, cat_idx), category_style),
        };
        // A category name carries its own line breaks, and PowerPoint stacks
        // the lines under the band rather than running them together.
        let step = category_style.font.size_px * LABEL_LINE_EM;
        let lift = step * (label.split('\n').count() - 1) as f64 / 2.0;
        if !family.suppress_category_labels
            && !axis_labels_hidden(family.category_axis)
            && family.dates.is_none()
            && cat_idx % fit.every == 0
        {
            for (line, text) in label.split('\n').enumerate() {
                if horizontal {
                    let middle = plot.y + slot + bands.slot / 2.0;
                    let baseline = baseline_centred(middle, category_style) - lift;
                    let baseline = baseline + step * line as f64;
                    push_beside(ops, family, plot, text.trim(), baseline, category_style);
                } else {
                    push_text_aligned(
                        ops,
                        text.trim(),
                        plot.x + slot + bands.slot / 2.0 - fit.room() / 2.0,
                        category_baseline(family, plot, category_style, label.split('\n').count())
                            + step * line as f64,
                        fit.room(),
                        category_style,
                        TextAnchor::Center,
                    );
                }
            }
        }
        stacked_spans(family, cat_idx, spans);
        let total = category_total(family, cat_idx);
        // Labels come after all columns, so none covers the label of another.
        let series = || family.series.iter().enumerate();
        let passes = series()
            .map(|series| (false, series))
            .chain(series().map(|series| (true, series)));
        for (labelled, (ser_idx, series)) in passes {
            if series.data_value(cat_idx).is_none() {
                continue;
            }
            let (start, end) = spans.get(ser_idx).copied().unwrap_or((0.0, 0.0));
            let lane = if family.stacking() == Stacking::None {
                turned(family, ser_idx as i64, family.series.len()) as f64
            } else {
                0.0
            };
            let offset = slot + bands.lead + bands.step * lane;
            let color = series.point_color(cat_idx, ser_idx);
            let stroke = series.line(cat_idx).and_then(outline);
            let spec = point_label_spec(series, cat_idx);
            let position = match spec.and_then(|labels| labels.position) {
                Some(position @ ("ctr" | "inEnd" | "inBase" | "outEnd")) => position,
                _ if stacked => "ctr",
                _ => "outEnd",
            };
            let style = family.scoped(spec.map(|labels| labels.text).unwrap_or_default());
            let direction = if series.value(cat_idx) >= 0.0 {
                1.0
            } else {
                -1.0
            };
            // A zero-length bar has no drawn direction, so its label takes the
            // side its sign names on the value axis, which maxMin reverses.
            let oriented = if family.axis.is_some_and(|axis| axis.reversed) {
                -direction
            } else {
                direction
            };
            if horizontal {
                let (x0, x1) = (scale.x(plot, start), scale.x(plot, end));
                let y = plot.y + offset;
                if !labelled {
                    ends[ser_idx].push(Some((cat_idx, (x1, y + bands.bar / 2.0))));
                    let edges = [x0.min(x1), y, (x1 - x0).abs(), bands.bar];
                    push_box(ops, edges, &color, stroke);
                    continue;
                }
                let (base, end, fallback) = if stacked {
                    let positive_direction = if scale.x(plot, 1.0) < scale.x(plot, 0.0) {
                        -1.0
                    } else {
                        1.0
                    };
                    if positive_direction < 0.0 {
                        (x0.max(x1), x0.min(x1), positive_direction)
                    } else {
                        (x0.min(x1), x0.max(x1), positive_direction)
                    }
                } else {
                    (x0, x1, oriented)
                };
                let (anchor, side) =
                    bar_label_anchor(position, base, end, fallback, DATA_LABEL_BAR_GAP);
                let (left, align) = if side < 0.0 {
                    (anchor - 48.0, TextAnchor::End)
                } else if side > 0.0 {
                    (anchor, TextAnchor::Start)
                } else {
                    (anchor - 24.0, TextAnchor::Center)
                };
                push_point_label(
                    ops,
                    family,
                    series,
                    ser_idx,
                    cat_idx,
                    left,
                    y + bands.bar / 2.0
                        + (DATA_LABEL_ASCENT_EM - DATA_LABEL_DESCENT_EM) / 2.0 * style.font.size_px,
                    48.0,
                    total,
                    align,
                );
            } else {
                let (y0, y1) = (scale.y(plot, start), scale.y(plot, end));
                let x = plot.x + offset;
                if !labelled {
                    ends[ser_idx].push(Some((cat_idx, (x + bands.bar / 2.0, y1))));
                    if start != end {
                        let edges = [x, y0.min(y1), bands.bar, (y0 - y1).abs().max(1.0)];
                        push_box(ops, edges, &color, stroke);
                    }
                    continue;
                }
                let Some(text) = point_label(family, series, cat_idx, total) else {
                    continue;
                };
                let (anchor, side) =
                    bar_label_anchor(position, y0, y1, -oriented, DATA_LABEL_COLUMN_GAP);
                // A label of several lines stands off the edge as one block,
                // and push_point_label_text spreads its lines around the middle one.
                let lines = text.split('\n').count();
                let spread = style.font.size_px * 1.2 * (lines as f64 - 1.0) / 2.0;
                let baseline = if side < 0.0 {
                    anchor - DATA_LABEL_DESCENT_EM * style.font.size_px - spread
                } else if side > 0.0 {
                    anchor + DATA_LABEL_ASCENT_EM * style.font.size_px + spread
                } else {
                    anchor
                        + (DATA_LABEL_ASCENT_EM - DATA_LABEL_DESCENT_EM) / 2.0 * style.font.size_px
                };
                // PowerPoint centres a column's label on the bar it labels, and
                // a bar too narrow for the label spills evenly to both sides.
                let label_w = bands.bar.max(32.0);
                push_point_label_text(
                    ops,
                    family,
                    series,
                    ser_idx,
                    cat_idx,
                    &text,
                    x + (bands.bar - label_w) / 2.0,
                    baseline,
                    label_w,
                    TextAnchor::Center,
                );
            }
        }
    }
    for (ser_idx, points) in ends.iter().enumerate() {
        push_errors(ops, family, plot, ser_idx, points);
    }
    let line = Paint::read(family.series[0].series.color.unwrap_or_default()).joined;
    let Some(stroke) = line.filter(|_| stacked).and_then(outline) else {
        return;
    };
    let mut ends = |index| {
        stacked_spans(family, index, spans);
        spans.iter().map(|(_, end)| *end).collect::<Vec<_>>()
    };
    for pair in shown.windows(2) {
        let (from, to) = (ends(pair[0]), ends(pair[1]));
        let [a, b] = [pair[0], pair[1]].map(|index| category_position(family, index, cat_count));
        let facing = |own: i64, other: i64| {
            bands.slot * own as f64 + bands.lead + if other > own { bands.bar } else { 0.0 }
        };
        for (from, to) in from.into_iter().zip(to) {
            let [(x1, y1), (x2, y2)] =
                [(facing(a, b), from), (facing(b, a), to)].map(|(along, value)| match horizontal {
                    true => (scale.x(plot, value), plot.y + along),
                    false => (plot.x + along, scale.y(plot, value)),
                });
            push_line(ops, x1, y1, x2, y2, &stroke.color, stroke.width);
        }
    }
}

/// A line of the name beside a category of a bar chart.
fn push_beside<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    text: &str,
    baseline: f64,
    style: &ResolvedText,
) {
    let width = axis_text_width(text, style, ops);
    let (x, anchor) = if axis_labels_far(family.category_axis, family.axis, false) {
        (plot.x + plot.w + label_gap(style), TextAnchor::Start)
    } else {
        (plot.x - label_gap(style) - width, TextAnchor::End)
    };
    push_text_aligned(ops, text, x, baseline, width, style, anchor);
}

/// Where the `index`th of `count` categories sits along a line or area axis.
fn line_x(family: PlotFamily<'_>, plot: PlotArea, index: usize, count: usize) -> f64 {
    let place = category_position(family, index, count) as f64;
    plot.x + plot.w * slot_middle(family, place)
}

fn emit_category_labels<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    count: usize,
) {
    if family.suppress_category_labels || axis_labels_hidden(family.category_axis) {
        return;
    }
    if let Some(dates) = family.dates {
        emit_date_labels(ops, family, dates, plot);
        return;
    }
    let style = &family.category_text();
    // A category name carries its own line breaks, and PowerPoint stacks the
    // lines under the tick, each centred on the band the category occupies.
    let fit = LabelFit::new(ops, family, plot.w);
    let step = style.font.size_px * LABEL_LINE_EM;
    for index in (0..count).step_by(fit.every) {
        if ops.exhausted() {
            return;
        }
        let label = fit.broken(ops, &category_label(family.series, index), style);
        let x = line_x(family, plot, index, count) - fit.room() / 2.0;
        for (line, text) in label.split('\n').enumerate() {
            push_text_aligned(
                ops,
                text.trim(),
                x,
                category_baseline(family, plot, style, label.split('\n').count())
                    + step * line as f64,
                fit.room(),
                style,
                TextAnchor::Center,
            );
        }
    }
}

fn emit_line<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
) {
    let cat_count = family.count();
    if cat_count == 0 || family.series.is_empty() {
        return;
    }
    emit_axes(ops, family, plot);
    let scale = value_scale(family);
    let stacking = family.stacking();
    emit_category_labels(ops, family, plot, cat_count);
    let spans = &mut Vec::with_capacity(family.series.len());
    let mut lines: Vec<LinePoints> = Vec::with_capacity(family.series.len());
    for (ser_idx, series) in family.series.iter().enumerate() {
        let mut points = Vec::with_capacity(cat_count);
        for i in family.order(cat_count) {
            let value = if stacking == Stacking::None {
                if series.connects(i) {
                    continue;
                }
                series.data_value(i)
            } else {
                // Excel counts an empty cell as 0 here.
                stacked_spans(family, i, spans);
                spans.get(ser_idx).map(|(_, end)| *end)
            };
            points.push(value.map(|value| {
                (
                    i,
                    (line_x(family, plot, i, cat_count), scale.y(plot, value)),
                )
            }));
        }
        lines.push(points);
    }
    let cut = cut_at_ends(family, plot, &mut lines);
    let runs = cut.as_ref().unwrap_or(&lines);
    emit_verticals(ops, family, plot, &lines);
    let paint = Paint::read(family.series[0].series.color.unwrap_or_default());
    // The bars are over all lines, and under all markers and labels.
    let bars = paint.up.is_some() || paint.down.is_some();
    if bars {
        for (ser_idx, (series, points)) in family.series.iter().zip(runs).enumerate() {
            push_runs(ops, points, series.series, ser_idx);
            push_errors(ops, family, plot, ser_idx, &lines[ser_idx]);
        }
        emit_up_down_bars(ops, family, plot, &lines, &paint);
    }
    let markers = family.group.and_then(|group| group.markers) != Some(false);
    for (ser_idx, (series, points)) in family.series.iter().zip(&lines).enumerate() {
        if !bars {
            push_runs(ops, &runs[ser_idx], series.series, ser_idx);
            push_errors(ops, family, plot, ser_idx, points);
        }
        for &(i, (x, y)) in points.iter().flatten() {
            if ops.exhausted() {
                return;
            }
            if markers {
                push_marker(
                    ops,
                    series.marker_symbol(i, ser_idx),
                    x,
                    y,
                    series.marker_size(i),
                    series.marker_paint(i, ser_idx),
                );
            }
            let visible = markers && series.marker_symbol(i, ser_idx).is_some();
            push_marker_label(
                ops,
                family,
                series,
                ser_idx,
                i,
                (x, y),
                if visible { series.marker_size(i) } else { 0.0 },
                category_total(family, i),
            );
        }
    }
}

/// The lines as far as an axis along dates goes. Of the points themselves, only those on the axis are left.
fn cut_at_ends(
    family: PlotFamily<'_>,
    plot: PlotArea,
    lines: &mut [LinePoints],
) -> Option<Vec<LinePoints>> {
    let dates = family.dates?;
    let cut = lines.iter().map(|line| dates.cut(line, plot)).collect();
    for point in lines.iter_mut().flatten() {
        *point = point.filter(|(index, _)| family.shows(*index));
    }
    Some(cut)
}

fn emit_area<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
) {
    let cat_count = family.count();
    if cat_count == 0 || family.series.is_empty() {
        return;
    }
    emit_axes(ops, family, plot);
    let scale = value_scale(family);
    let stacking = family.stacking();
    emit_category_labels(ops, family, plot, cat_count);
    let vertices = cat_count.min(MAX_PLOT_POLYGON_POINTS);
    let spans = &mut Vec::with_capacity(family.series.len());
    let order = family.order(vertices);
    let mut tops: Vec<LinePoints> = Vec::with_capacity(family.series.len());
    for (ser_idx, series) in family.series.iter().enumerate() {
        if ops.exhausted() {
            return;
        }
        let mut upper: LinePoints = Vec::with_capacity(vertices);
        let mut lower: LinePoints = Vec::with_capacity(vertices);
        for &i in &order {
            let x = line_x(family, plot, i, cat_count);
            let (base, top) = if stacking == Stacking::None {
                (scale.baseline(), series.value(i))
            } else {
                stacked_spans(family, i, spans);
                spans.get(ser_idx).copied().unwrap_or((0.0, 0.0))
            };
            upper.push(Some((i, (x, scale.y(plot, top)))));
            lower.push(Some((i, (x, scale.y(plot, base)))));
        }
        let mut both = [upper, lower];
        let [over, under] = match cut_at_ends(family, plot, &mut both) {
            Some(cut) => [cut[0].clone(), cut[1].clone()],
            None => both.clone(),
        }
        .map(|line| {
            let points = line.into_iter().flatten().map(|(_, point)| point);
            points.collect::<Vec<_>>()
        });
        let [upper, _] = both;
        let mut commands = Vec::with_capacity(vertices * 2 + 2);
        for (index, (x, y)) in over.iter().enumerate() {
            commands.push(if index == 0 {
                GeometryPathCommand::Move { x: *x, y: *y }
            } else {
                GeometryPathCommand::Line { x: *x, y: *y }
            });
        }
        for (x, y) in under.iter().rev() {
            commands.push(GeometryPathCommand::Line { x: *x, y: *y });
        }
        commands.push(GeometryPathCommand::Close);
        let color = series_color(Some(series.series), ser_idx);
        let line = Paint::read(series.series.color.unwrap_or_default()).line;
        let plain = line.is_none();
        push_path(ops, plot, commands, &color, line.and_then(outline));
        if plain {
            push_polyline(ops, &over, &color, 1.5);
        }
        for &(i, (x, y)) in upper.iter().flatten() {
            push_point_label(
                ops,
                family,
                series,
                ser_idx,
                i,
                x,
                y - 3.0,
                48.0,
                category_total(family, i),
                TextAnchor::Start,
            );
        }
        tops.push(upper);
    }
    for (ser_idx, points) in tops.iter().enumerate() {
        push_errors(ops, family, plot, ser_idx, points);
    }
    emit_verticals(ops, family, plot, &tops);
}

/// The x scale of a scatter or bubble family.
fn scatter_x_scale(family: PlotFamily<'_>, plot: PlotArea) -> ValueScale {
    let (mut min, mut max) = (f64::INFINITY, f64::NEG_INFINITY);
    let mut seen = false;
    let mut remaining = MAX_PLOT_DATA_SCAN;
    let automatic = family
        .x_axis
        .is_none_or(|axis| axis.range.min.is_none() || axis.range.max.is_none());
    if automatic {
        for series in family.series {
            let samples = remaining;
            for index in series.xy_indices().take(samples) {
                remaining -= 1;
                if let Some((value, _)) = series.xy_value(index) {
                    seen = true;
                    min = min.min(value);
                    max = max.max(value);
                }
            }
        }
    } else {
        for series in family.series {
            let samples = series.series.x_values.len().min(remaining);
            remaining -= samples;
            for index in 0..samples {
                if let Some((value, _)) = series.xy_value(index) {
                    seen = true;
                    min = min.min(value);
                    max = max.max(value);
                }
            }
        }
    }
    let trends = family.trends.iter().flat_map(|trend| trend.series.x_values);
    let beyond = trends.map(|value| (*value, *value));
    for (low, high) in beyond.chain(error_range(family, true)) {
        (min, max) = (min.min(low), max.max(high));
    }
    let constant = seen && min == max;
    if !seen {
        min = 0.0;
        max = 1.0;
    }
    let axis = family.x_axis;
    let log = axis.is_some_and(|axis| axis.log_base.is_some());
    if seen && !constant && !log && (max - min).is_finite() {
        (min, max) = from_zero(min, max);
        let padding = (max - min) * 0.05;
        min -= if min == 0.0 { 0.0 } else { padding };
        max += if max == 0.0 { 0.0 } else { padding };
    }
    if let Some(value) = axis
        .and_then(|axis| axis.range.min)
        .filter(|value| value.is_finite())
    {
        min = value;
    }
    if let Some(value) = axis
        .and_then(|axis| axis.range.max)
        .filter(|value| value.is_finite())
    {
        max = value;
    }
    if !(max - min).is_finite()
        || constant && axis.is_none_or(|axis| axis.range.min.is_none() && axis.range.max.is_none())
    {
        let (min, max, unit, log_base) = normalize_value_range(
            Some((min, max)),
            axis.map(|axis| axis.range).unwrap_or_default(),
            ValueRangeRule::Scatter {
                intervals: target_intervals(plot.w),
            },
            axis.and_then(|axis| axis.log_base),
            axis.and_then(|axis| axis.major_unit),
        );
        return ValueScale {
            min,
            max,
            unit,
            log_base,
            reversed: axis.is_some_and(|axis| axis.reversed),
            percent: false,
        };
    }
    if !(max - min).is_finite() || max <= min {
        (min, max) = (min.min(0.0), min.min(0.0) + 1.0);
    }
    let log_base = axis
        .and_then(|axis| axis.log_base)
        .filter(|base| *base > 1.0 && base.is_finite() && min > 0.0);
    let unit = axis
        .and_then(|axis| axis.major_unit)
        .filter(|unit| unit.is_finite() && *unit > 0.0)
        .unwrap_or_else(|| nice_unit((max - min) / target_intervals(plot.w)));
    if log_base.is_none() {
        if axis.and_then(|axis| axis.range.min).is_none() {
            min = round_to_unit(min, unit, false);
        }
        if axis.and_then(|axis| axis.range.max).is_none() {
            max = round_to_unit(max, unit, true);
        }
    }
    ValueScale {
        min,
        max,
        unit,
        log_base,
        reversed: axis.is_some_and(|axis| axis.reversed),
        percent: false,
    }
}

/// Ticks along the x value axis.
fn emit_scatter_x_labels<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    scale: ValueScale,
) {
    if axis_labels_hidden(family.x_axis) {
        return;
    }
    if !family.series.iter().any(|series| {
        (0..series.series.x_values.len().min(MAX_PLOT_DATA_SCAN))
            .any(|index| series.xy_value(index).is_some())
    }) {
        return;
    }
    let format = family.x_axis.and_then(|axis| axis.number_format);
    let ticks = axis_ticks(scale, family.x_axis.and_then(|axis| axis.major_unit));
    let widths: Vec<f64> = ticks
        .iter()
        .map(|value| drawn_width(&scale.format(*value, format), family.label(), ops))
        .collect();
    let every = labels_apart(&widths, plot.w / (ticks.len().max(2) - 1) as f64, 1);
    for value in ticks.into_iter().step_by(every) {
        if ops.exhausted() {
            return;
        }
        let text = scale.format(value, format);
        let width = axis_text_width(&text, family.label(), ops);
        push_text_aligned(
            ops,
            &text,
            scale.x(plot, value) - width,
            if axis_labels_far(family.x_axis, family.axis, false) {
                plot.y - label_gap(family.label()) - 0.25 * family.label().font.size_px
            } else {
                baseline_below(plot.y + plot.h, family.label())
            },
            width * 2.0,
            family.label(),
            TextAnchor::Center,
        );
    }
}

/// What a `c:scatterStyle` draws.
fn scatter_parts(style: Option<&str>) -> (bool, bool) {
    match style {
        Some("line" | "smooth") => (true, false),
        Some("marker") => (false, true),
        Some("none") => (false, false),
        _ => (true, true),
    }
}

fn emit_scatter<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
) {
    let count = category_count(family.series);
    if count == 0 || family.series.is_empty() {
        return;
    }
    emit_axes(ops, family, plot);
    let y_scale = value_scale(family);
    let x_scale = scatter_x_scale(family, plot);
    emit_scatter_x_labels(ops, family, plot, x_scale);
    let (lines, markers) = scatter_parts(family.group.and_then(|group| group.scatter_style));
    for (ser_idx, series) in family.series.iter().enumerate() {
        let points: Vec<_> = (0..series.length().min(MAX_PLOT_DATA_SCAN))
            .filter(|i| !series.connects(*i))
            .map(|i| {
                let (x, y) = series.xy_value(i)?;
                Some((i, (x_scale.x(plot, x), y_scale.y(plot, y))))
            })
            .collect();
        if lines {
            push_runs(ops, &points, series.series, ser_idx);
        }
        push_errors(ops, family, plot, ser_idx, &points);
        for (i, (x, y)) in points.into_iter().flatten() {
            if ops.exhausted() {
                return;
            }
            if markers {
                push_marker(
                    ops,
                    series.marker_symbol(i, ser_idx),
                    x,
                    y,
                    series.marker_size(i),
                    series.marker_paint(i, ser_idx),
                );
            }
            let visible = markers && series.marker_symbol(i, ser_idx).is_some();
            push_marker_label(
                ops,
                family,
                series,
                ser_idx,
                i,
                (x, y),
                if visible { series.marker_size(i) } else { 0.0 },
                category_total(family, i),
            );
        }
    }
}

fn emit_bubble<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
) {
    let count = category_count(family.series);
    if count == 0 || family.series.is_empty() {
        return;
    }
    emit_axes(ops, family, plot);
    let y_scale = value_scale(family);
    let x_scale = scatter_x_scale(family, plot);
    emit_scatter_x_labels(ops, family, plot, x_scale);
    let group = family.group;
    let scale_percent = group
        .and_then(|group| group.bubble_scale)
        .filter(|scale| scale.is_finite())
        .unwrap_or(100.0)
        .clamp(0.0, 300.0)
        / 100.0;
    let by_area = group.and_then(|group| group.size_represents) != Some("w");
    let largest = family
        .series
        .iter()
        .flat_map(|series| {
            (0..series.length().min(MAX_PLOT_DATA_SCAN))
                .filter_map(move |index| series.xy_value(index).map(|_| series.bubble_size(index)))
        })
        .fold(0.0_f64, f64::max);
    let max_radius = plot.w.min(plot.h) * 0.125 * scale_percent;
    for (ser_idx, series) in family.series.iter().enumerate() {
        let mut points: LinePoints = Vec::new();
        for i in 0..series.length().min(MAX_PLOT_DATA_SCAN) {
            if ops.exhausted() {
                return;
            }
            let Some((x_value, y_value)) = series.xy_value(i) else {
                continue;
            };
            let size = series.bubble_size(i);
            if size <= 0.0 || largest <= 0.0 {
                continue;
            }
            let ratio = (size / largest).clamp(0.0, 1.0);
            let radius = (max_radius * if by_area { ratio.sqrt() } else { ratio }).max(1.0);
            let x = x_scale.x(plot, x_value);
            let y = y_scale.y(plot, y_value);
            points.push(Some((i, (x, y))));
            ops.push(PlotOp::Path {
                x: x - radius,
                y: y - radius,
                w: radius * 2.0,
                h: radius * 2.0,
                commands: circle_path(x, y, radius),
                fill: series.point_color(i, ser_idx),
                stroke: series.line(i).map_or_else(|| Some(separator()), outline),
            });
            push_point_label(
                ops,
                family,
                series,
                ser_idx,
                i,
                x,
                y,
                48.0,
                category_total(family, i),
                TextAnchor::Start,
            );
        }
        push_errors(ops, family, plot, ser_idx, &points);
    }
}

fn emit_radar<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) {
    let cat_count = category_count(family.series);
    if cat_count == 0 || family.series.is_empty() {
        return;
    }
    let scale = value_scale(family);
    let spokes = cat_count.min(MAX_PLOT_POLYGON_POINTS);
    let radius = (width.min(height) * 0.34).max(6.0_f64.min(width.min(height) / 2.0).max(0.0));
    let (cx, cy) = (x + width * 0.38, y + height * 0.5);
    let angle = |index: usize| {
        -std::f64::consts::FRAC_PI_2
            + std::f64::consts::TAU * category_position(family, index, spokes) as f64
                / spokes as f64
    };
    let at = |index: usize, value: f64| {
        let reach = radius * scale.ratio(value);
        let angle = angle(index);
        (
            cx + reach * fmath::cos(angle),
            cy + reach * fmath::sin(angle),
        )
    };

    let rings = !family
        .axis
        .is_some_and(|axis| draws_no_line(axis.major_gridline));
    for value in axis_ticks(scale, family.axis.and_then(|axis| axis.major_unit)) {
        if !rings || ops.exhausted() || scale.ratio(value) <= 0.0 {
            continue;
        }
        let ring: Vec<(f64, f64)> = (0..spokes).map(|index| at(index, value)).collect();
        for (from, to) in ring_edges(&ring) {
            push_line(ops, from.0, from.1, to.0, to.1, CHART_GRID_COLOR, 0.5);
        }
    }
    for index in 0..spokes {
        if ops.exhausted() {
            return;
        }
        let outer = at(index, scale.max);
        push_line(ops, cx, cy, outer.0, outer.1, CHART_AXIS_COLOR, 0.5);
        push_text(
            ops,
            &category_label(family.series, index),
            cx + (outer.0 - cx) * 1.1 - 16.0,
            cy + (outer.1 - cy) * 1.1,
            32.0,
            family.label(),
        );
    }

    let style = family.group.and_then(|group| group.radar_style);
    let filled = style == Some("filled");
    for (ser_idx, series) in family.series.iter().enumerate() {
        if ops.exhausted() {
            return;
        }
        let color = series_color(Some(series.series), ser_idx);
        let ring: Vec<_> = (0..spokes)
            .filter(|index| filled || !series.connects(*index))
            .map(|index| {
                let value = series.data_value(index).or(filled.then_some(0.0))?;
                Some((index, at(index, value)))
            })
            .collect();
        if filled {
            let mut commands = Vec::with_capacity(spokes + 1);
            for (index, (x, y)) in ring.iter().flatten() {
                commands.push(if *index == 0 {
                    GeometryPathCommand::Move { x: *x, y: *y }
                } else {
                    GeometryPathCommand::Line { x: *x, y: *y }
                });
            }
            commands.push(GeometryPathCommand::Close);
            let line = Paint::read(series.series.color.unwrap_or_default()).line;
            push_path(ops, plot, commands, &color, line.and_then(outline));
        }
        if !filled && let Some(width) = series_line_width(series.series) {
            for edge in ring_edges(&ring) {
                if ops.exhausted() {
                    return;
                }
                if let (Some((_, from)), Some((_, to))) = edge {
                    push_line(ops, from.0, from.1, to.0, to.1, &color, width);
                }
            }
        }
        for (index, (x, y)) in ring.into_iter().flatten() {
            if ops.exhausted() {
                return;
            }
            if style != Some("standard") && !filled {
                push_marker(
                    ops,
                    series.marker_symbol(index, ser_idx),
                    x,
                    y,
                    series.marker_size(index),
                    series.marker_paint(index, ser_idx),
                );
            }
            push_point_label(
                ops,
                family,
                series,
                ser_idx,
                index,
                x,
                y - 4.0,
                48.0,
                category_total(family, index),
                TextAnchor::Start,
            );
        }
    }
}

/// The edges of a closed radar ring, without the doubled edge two spokes
/// would otherwise produce.
fn ring_edges<T: Copy>(ring: &[T]) -> impl Iterator<Item = (T, T)> + '_ {
    let closes = ring.len() > 2;
    ring.iter()
        .enumerate()
        .filter(move |(index, _)| closes || *index + 1 < ring.len())
        .map(move |(index, point)| (*point, ring[(index + 1) % ring.len()]))
}

/// Which of a stock family's series carry open, high, low and close.
fn stock_roles(count: usize) -> Option<(Option<usize>, usize, usize, usize)> {
    match count {
        3 => Some((None, 0, 1, 2)),
        4 => Some((Some(0), 1, 2, 3)),
        n if n > 4 => Some((Some(n - 4), n - 3, n - 2, n - 1)),
        _ => None,
    }
}

fn emit_stock<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
) {
    let cat_count = category_count(family.series);
    let Some((open, high, low, close)) = stock_roles(family.series.len()) else {
        emit_line(ops, family, plot);
        return;
    };
    if cat_count == 0 {
        return;
    }
    emit_axes(ops, family, plot);
    let scale = value_scale(family);
    let bands = bar_bands(family, family.slots(), plot.w);
    if let Some(dates) = family.dates {
        emit_date_labels(ops, family, dates, plot);
    }
    let hi_lo = family.group.is_none_or(|group| group.hi_low_lines) || open.is_none();
    let up_down = open.is_some() && family.group.is_none_or(|group| group.up_down_bars);
    for cat_idx in family.order(cat_count) {
        if !family.shows(cat_idx) {
            continue;
        }
        if ops.exhausted() {
            return;
        }
        let slot = bands.slot * category_position(family, cat_idx, cat_count) as f64;
        let center = plot.x + slot + bands.slot / 2.0;
        if !family.suppress_category_labels
            && !axis_labels_hidden(family.category_axis)
            && family.dates.is_none()
        {
            push_text(
                ops,
                &category_label(family.series, cat_idx),
                plot.x + slot + 2.0,
                category_baseline(family, plot, family.label(), 1),
                bands.slot - 4.0,
                family.label(),
            );
        }
        let prices = [open, Some(high), Some(low), Some(close)];
        if prices
            .into_iter()
            .flatten()
            .any(|index| family.series[index].data_value(cat_idx).is_none())
        {
            continue;
        }
        let value = |index: usize| family.series[index].value(cat_idx);
        let (high_y, low_y) = (scale.y(plot, value(high)), scale.y(plot, value(low)));
        if hi_lo {
            push_line(ops, center, high_y, center, low_y, CHART_AXIS_COLOR, 1.0);
        }
        let tick = (bands.slot * 0.25).clamp(1.0, 12.0);
        match open {
            Some(open) if up_down => {
                let (open_y, close_y) = (scale.y(plot, value(open)), scale.y(plot, value(close)));
                let rising = value(close) >= value(open);
                push_rect(
                    ops,
                    center - tick,
                    open_y.min(close_y),
                    tick * 2.0,
                    (open_y - close_y).abs().max(1.0),
                    if rising {
                        CHART_BACKGROUND_COLOR
                    } else {
                        CHART_AXIS_COLOR
                    },
                );
                if rising {
                    push_line(
                        ops,
                        center - tick,
                        open_y.min(close_y),
                        center - tick,
                        open_y.max(close_y),
                        CHART_AXIS_COLOR,
                        1.0,
                    );
                }
            }
            Some(open) => {
                let open_y = scale.y(plot, value(open));
                push_line(
                    ops,
                    center - tick,
                    open_y,
                    center,
                    open_y,
                    CHART_AXIS_COLOR,
                    1.0,
                );
                let close_y = scale.y(plot, value(close));
                push_line(
                    ops,
                    center,
                    close_y,
                    center + tick,
                    close_y,
                    CHART_AXIS_COLOR,
                    1.0,
                );
            }
            None => {
                let close_y = scale.y(plot, value(close));
                push_line(
                    ops,
                    center,
                    close_y,
                    center + tick,
                    close_y,
                    CHART_AXIS_COLOR,
                    1.0,
                );
            }
        }
    }
}

/// Colour of the band `value` falls in, from a fixed contour ramp.
fn contour_color(ratio: f64) -> &'static str {
    const RAMP: [&str; 8] = [
        "#264478", "#4472C4", "#5B9BD5", "#70AD47", "#A9D18E", "#FFC000", "#ED7D31", "#9E480E",
    ];
    let slot = (ratio.clamp(0.0, 1.0) * (RAMP.len() - 1) as f64).round() as usize;
    RAMP[slot.min(RAMP.len() - 1)]
}

/// A 2D `c:surfaceChart` is Excel's contour chart: series are rows, categories
/// columns, and each cell takes the colour of its value band. A `c:wireframe`
/// surface draws the same mesh as lines. This is a flat contour, never a
/// projected 3D surface.
fn emit_surface<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    plot: PlotArea,
) {
    let cat_count = category_count(family.series);
    let rows = family.series.len();
    if cat_count == 0 || rows == 0 {
        return;
    }
    push_line(
        ops,
        plot.x,
        plot.y,
        plot.x,
        plot.y + plot.h,
        CHART_AXIS_COLOR,
        1.0,
    );
    push_line(
        ops,
        plot.x,
        plot.y + plot.h,
        plot.x + plot.w,
        plot.y + plot.h,
        CHART_AXIS_COLOR,
        1.0,
    );
    let scale = value_scale(family);
    let columns = cat_count.min(MAX_PLOT_SURFACE_CELLS / rows.max(1));
    let cell_w = plot.w / columns.max(1) as f64;
    let cell_h = plot.h / rows as f64;
    let wireframe = family.group.and_then(|group| group.wireframe) == Some(true);
    for (row, series) in family.series.iter().enumerate() {
        if ops.exhausted() {
            return;
        }
        let y = plot.y + plot.h - cell_h * (row + 1) as f64;
        for column in 0..columns {
            let x = plot.x + cell_w * category_position(family, column, columns) as f64;
            if wireframe {
                push_line(ops, x, y, x + cell_w, y, CHART_AXIS_COLOR, 0.5);
                push_line(ops, x, y, x, y + cell_h, CHART_AXIS_COLOR, 0.5);
            } else {
                let color = contour_color(scale.fraction(series.value(column)));
                push_rect(ops, x, y, cell_w, cell_h, color);
            }
        }
        push_text(
            ops,
            series.series.name.unwrap_or_default(),
            plot.x - 38.0,
            y + cell_h * 0.6,
            36.0,
            family.label(),
        );
    }
    for column in 0..columns {
        if ops.exhausted() {
            return;
        }
        if !family.suppress_category_labels && !axis_labels_hidden(family.category_axis) {
            push_text(
                ops,
                &category_label(family.series, column),
                plot.x + cell_w * category_position(family, column, columns) as f64 + 2.0,
                category_baseline(family, plot, family.label(), 1),
                cell_w - 4.0,
                family.label(),
            );
        }
    }
}

fn push_path<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    plot: PlotArea,
    commands: Vec<GeometryPathCommand>,
    fill: &str,
    stroke: Option<PlotStroke>,
) {
    if commands.is_empty() {
        return;
    }
    ops.push(PlotOp::Path {
        x: plot.x,
        y: plot.y,
        w: plot.w,
        h: plot.h,
        commands,
        fill: fill.to_owned(),
        stroke,
    });
}

/// A rectangle with an outline, if it has one.
fn push_box<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    [x, y, w, h]: [f64; 4],
    fill: &str,
    stroke: Option<PlotStroke>,
) {
    if stroke.is_none() || w <= 0.0 || h <= 0.0 {
        return push_rect(ops, x, y, w, h, fill);
    }
    ops.push(PlotOp::Path {
        x,
        y,
        w,
        h,
        commands: vec![
            GeometryPathCommand::Move { x, y },
            GeometryPathCommand::Line { x: x + w, y },
            GeometryPathCommand::Line { x: x + w, y: y + h },
            GeometryPathCommand::Line { x, y: y + h },
            GeometryPathCommand::Close,
        ],
        fill: fill.to_owned(),
        stroke,
    });
}

/// Between slices or bubbles, unless the file says otherwise.
fn separator() -> PlotStroke {
    PlotStroke {
        color: CHART_BACKGROUND_COLOR.to_owned(),
        width: 1.0,
    }
}

fn circle_path(cx: f64, cy: f64, r: f64) -> Vec<GeometryPathCommand> {
    polygon_path(cx, cy, r, 24, 0.0)
}

fn polygon_path(cx: f64, cy: f64, r: f64, sides: usize, rotation: f64) -> Vec<GeometryPathCommand> {
    let mut commands = Vec::with_capacity(sides + 1);
    for index in 0..sides {
        let angle = rotation + std::f64::consts::TAU * index as f64 / sides as f64;
        let (x, y) = (cx + r * fmath::cos(angle), cy + r * fmath::sin(angle));
        commands.push(if index == 0 {
            GeometryPathCommand::Move { x, y }
        } else {
            GeometryPathCommand::Line { x, y }
        });
    }
    commands.push(GeometryPathCommand::Close);
    commands
}

/// The outline of one marker symbol, centred on `(cx, cy)` across `size`.
fn marker_path(symbol: PlotMarkerSymbol, cx: f64, cy: f64, size: f64) -> Vec<GeometryPathCommand> {
    let half = size / 2.0;
    let bar = |width: f64, height: f64| {
        vec![
            GeometryPathCommand::Move {
                x: cx - width,
                y: cy - height,
            },
            GeometryPathCommand::Line {
                x: cx + width,
                y: cy - height,
            },
            GeometryPathCommand::Line {
                x: cx + width,
                y: cy + height,
            },
            GeometryPathCommand::Line {
                x: cx - width,
                y: cy + height,
            },
            GeometryPathCommand::Close,
        ]
    };
    match symbol {
        PlotMarkerSymbol::Circle | PlotMarkerSymbol::Auto | PlotMarkerSymbol::None => {
            circle_path(cx, cy, half)
        }
        PlotMarkerSymbol::Dot => circle_path(cx, cy, half * 0.5),
        PlotMarkerSymbol::Diamond => polygon_path(cx, cy, half, 4, -std::f64::consts::FRAC_PI_2),
        PlotMarkerSymbol::Triangle => polygon_path(cx, cy, half, 3, -std::f64::consts::FRAC_PI_2),
        PlotMarkerSymbol::Square => polygon_path(cx, cy, half, 4, std::f64::consts::FRAC_PI_4),
        PlotMarkerSymbol::Star => star_path(cx, cy, half),
        PlotMarkerSymbol::Plus => cross_path(cx, cy, half, 0.0),
        PlotMarkerSymbol::X => cross_path(cx, cy, half, std::f64::consts::FRAC_PI_4),
        PlotMarkerSymbol::Dash => bar(half, half * 0.25),
    }
}

fn star_path(cx: f64, cy: f64, r: f64) -> Vec<GeometryPathCommand> {
    let mut commands = Vec::with_capacity(11);
    for index in 0..10 {
        let reach = if index % 2 == 0 { r } else { r * 0.42 };
        let angle = -std::f64::consts::FRAC_PI_2 + std::f64::consts::PI * index as f64 / 5.0;
        let (x, y) = (
            cx + reach * fmath::cos(angle),
            cy + reach * fmath::sin(angle),
        );
        commands.push(if index == 0 {
            GeometryPathCommand::Move { x, y }
        } else {
            GeometryPathCommand::Line { x, y }
        });
    }
    commands.push(GeometryPathCommand::Close);
    commands
}

/// A twelve-vertex cross, rotated by `rotation` to make a plus or an x.
fn cross_path(cx: f64, cy: f64, r: f64, rotation: f64) -> Vec<GeometryPathCommand> {
    const ARM: f64 = 0.3;
    let corners = [
        (-ARM, -1.0),
        (ARM, -1.0),
        (ARM, -ARM),
        (1.0, -ARM),
        (1.0, ARM),
        (ARM, ARM),
        (ARM, 1.0),
        (-ARM, 1.0),
        (-ARM, ARM),
        (-1.0, ARM),
        (-1.0, -ARM),
        (-ARM, -ARM),
    ];
    let (sin, cos) = fmath::sin_cos(rotation);
    let mut commands = Vec::with_capacity(corners.len() + 1);
    for (index, (dx, dy)) in corners.into_iter().enumerate() {
        let (x, y) = (
            cx + r * (dx * cos - dy * sin),
            cy + r * (dx * sin + dy * cos),
        );
        commands.push(if index == 0 {
            GeometryPathCommand::Move { x, y }
        } else {
            GeometryPathCommand::Line { x, y }
        });
    }
    commands.push(GeometryPathCommand::Close);
    commands
}

/// Draws `symbol` at `(x, y)`. A square stays a rectangle op, which is what
/// every host already paints fastest.
fn push_marker<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    symbol: Option<PlotMarkerSymbol>,
    x: f64,
    y: f64,
    size: f64,
    (color, stroke): (String, Option<PlotStroke>),
) {
    let Some(symbol) = symbol else {
        return;
    };
    if symbol == PlotMarkerSymbol::Square {
        let corner = [x - size / 2.0, y - size / 2.0];
        push_box(ops, [corner[0], corner[1], size, size], &color, stroke);
        return;
    }
    ops.push(PlotOp::Path {
        x: x - size / 2.0,
        y: y - size / 2.0,
        w: size,
        h: size,
        commands: marker_path(symbol, x, y, size),
        fill: color,
        stroke,
    });
}

fn emit_pie<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) {
    // A pie shows one series, a doughnut each in a ring of its own, with the first one inside.
    let shown = match family.chart_type {
        "doughnut" => family.series.len(),
        _ => 1,
    };
    let mut rings = Vec::new();
    for series in family.series.iter().take(shown) {
        let scanned = series
            .series
            .values
            .len()
            .max(series.series.points.len())
            .min(MAX_PLOT_DATA_SCAN);
        let wedges: Vec<_> = (0..scanned)
            .map(|index| (index, series.value(index)))
            .filter(|(_, value)| *value > 0.0 && value.is_finite())
            .take(ops.remaining)
            .collect();
        let total: f64 = wedges.iter().map(|(_, value)| value).sum();
        rings.push((series, wedges, total));
    }
    if !rings
        .iter()
        .any(|(_, _, total)| *total > 0.0 && total.is_finite())
    {
        return;
    }
    let automatic_labels = rings.iter().any(|(series, wedges, total)| {
        wedges.iter().any(|(index, _)| {
            matches!(
                point_label_spec(series, *index).and_then(|labels| labels.position),
                None | Some("bestFit") | Some("outEnd")
            ) && point_label(family, series, *index, *total)
                .is_some_and(|text| !text.trim().is_empty())
        })
    });
    let mut r = (width.min(height) * 0.45).max(10.0_f64.min(width.min(height) / 2.0).max(0.0));
    if automatic_labels {
        r *= PIE_LABEL_RADIUS_SCALE;
    }
    let cx = x + width / 2.0;
    let cy = y + height / 2.0;
    let group = family.group;
    let hole = if family.chart_type == "doughnut" {
        r * group
            .and_then(|group| group.hole_size)
            .filter(|size| size.is_finite())
            .unwrap_or(50.0)
            .clamp(1.0, 90.0)
            / 100.0
    } else {
        0.0
    };
    let start = -std::f64::consts::FRAC_PI_2
        + group
            .and_then(|group| group.first_slice_angle)
            .filter(|angle| angle.is_finite())
            .unwrap_or(0.0)
            .rem_euclid(360.0)
            .to_radians();
    let deep = (r - hole) / rings.len() as f64;
    // Over all slices, as one may be wider than its own.
    let mut labels = Vec::new();
    for (place, (series, wedges, total)) in rings.into_iter().enumerate() {
        if !total.is_finite() {
            continue;
        }
        let inner_r = hole + deep * place as f64;
        let r = inner_r + deep;
        let mut angle = start;
        for (index, value) in wedges {
            let sweep = (value / total) * std::f64::consts::TAU;
            let middle = angle + sweep / 2.0;
            let offset = r * series.explosion(index) / 100.0;
            let (ox, oy) = (
                cx + offset * fmath::cos(middle),
                cy + offset * fmath::sin(middle),
            );
            // Varied slices arrive as points; a slice without one keeps the
            // series' own fill.
            let color = series.point_color(index, index);
            ops.push(PlotOp::Path {
                x: ox - r,
                y: oy - r,
                w: r * 2.0,
                h: r * 2.0,
                commands: pie_wedge_path(ox, oy, r, inner_r, angle, angle + sweep),
                fill: color,
                stroke: series
                    .line(index)
                    .map_or_else(|| Some(separator()), outline),
            });
            if let Some(text) = point_label(family, series, index, total) {
                labels.push((series, index, text, (ox, oy), (inner_r, r), (middle, sweep)));
            }
            angle += sweep;
        }
    }
    for (series, index, text, (ox, oy), (inner_r, r), (middle, sweep)) in labels {
        let spec = point_label_spec(series, index);
        let style = family.scoped(spec.map(|labels| labels.text).unwrap_or_default());
        let lines: Vec<String> = text
            .split('\n')
            .map(|line| line.trim().chars().take(MAX_LABEL_CHARS).collect())
            .collect();
        let mut label_width = 1.0_f64;
        for line in &lines {
            if ops.exhausted() {
                break;
            }
            label_width = label_width.max(text_width(line, &style, ops));
        }
        let step = style.font.size_px * 1.2;
        let label_height = style.font.size_px * 1.22 + step * (lines.len() - 1) as f64;
        let key_width = if spec.is_some_and(|labels| labels.show_legend_key) {
            10.0
        } else {
            0.0
        };
        let box_width = label_width + key_width;
        let reach = pie_label_reach(
            spec.and_then(|labels| labels.position),
            r,
            (family.chart_type == "doughnut").then_some(inner_r),
            (box_width / 2.0, label_height / 2.0),
            middle,
            sweep,
        );
        let left = ox + reach * fmath::cos(middle) - box_width / 2.0 + key_width;
        let baseline = oy + reach * fmath::sin(middle) + style.font.size_px * 0.34;
        push_legend_key(ops, series, index, index, left, baseline);
        let top = baseline - step * (lines.len() - 1) as f64 / 2.0;
        for (line, text) in lines.iter().enumerate() {
            push_text_aligned(
                ops,
                text,
                left,
                top + step * line as f64,
                label_width,
                &style,
                TextAnchor::Center,
            );
        }
    }
}

fn pie_wedge_path(
    cx: f64,
    cy: f64,
    r: f64,
    inner_r: f64,
    start: f64,
    end: f64,
) -> Vec<GeometryPathCommand> {
    let steps = (((end - start).abs() / std::f64::consts::TAU) * 48.0)
        .ceil()
        .max(2.0) as usize;
    let mut path = Vec::new();
    if inner_r > 0.0 {
        path.push(GeometryPathCommand::Move {
            x: cx + r * fmath::cos(start),
            y: cy + r * fmath::sin(start),
        });
    } else {
        path.push(GeometryPathCommand::Move { x: cx, y: cy });
        path.push(GeometryPathCommand::Line {
            x: cx + r * fmath::cos(start),
            y: cy + r * fmath::sin(start),
        });
    }
    for i in 1..=steps {
        let a = start + (end - start) * i as f64 / steps as f64;
        path.push(GeometryPathCommand::Line {
            x: cx + r * fmath::cos(a),
            y: cy + r * fmath::sin(a),
        });
    }
    if inner_r > 0.0 {
        path.push(GeometryPathCommand::Line {
            x: cx + inner_r * fmath::cos(end),
            y: cy + inner_r * fmath::sin(end),
        });
        for i in (0..steps).rev() {
            let a = start + (end - start) * i as f64 / steps as f64;
            path.push(GeometryPathCommand::Line {
                x: cx + inner_r * fmath::cos(a),
                y: cy + inner_r * fmath::sin(a),
            });
        }
    }
    path.push(GeometryPathCommand::Close);
    path
}

#[allow(clippy::too_many_arguments)]
fn emit_legend<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    chart: &PlotChart<'_>,
    band: LegendBand,
    style: &ResolvedText,
) {
    if !has_legend(chart) || band.w <= 0.0 {
        return;
    }
    if band.horizontal {
        emit_legend_rows(ops, band, style);
        return;
    }
    let size = style.font.size_px;
    let key = size * LEGEND_KEY_EM;
    let lead = size * (LEGEND_KEY_EM + LEGEND_KEY_GAP_EM);
    let mut top = band.y;
    for row in &band.rows {
        let Some(entry) = row.entries.first() else {
            continue;
        };
        let middle = top + size * LEGEND_PITCH_EM / 2.0;
        let corner = [band.x, middle - key / 2.0];
        push_box(
            ops,
            [corner[0], corner[1], key, key],
            &entry.color,
            entry.stroke.clone(),
        );
        for (index, line) in entry.lines.iter().enumerate() {
            push_text(
                ops,
                line,
                band.x + lead,
                middle + size * (LEGEND_BASELINE_EM + 1.22 * index as f64),
                (band.w - lead + LABEL_TEXT_SLACK).max(1.0),
                style,
            );
        }
        top += row.height;
    }
}

/// The name of each entry, and the fill and outline of its key. An `upright` legend has a stack in the order it piles up.
fn legend_entries(
    chart: &PlotChart<'_>,
    upright: bool,
    budget: &mut ScanBudget,
) -> Vec<(String, String, Option<PlotStroke>)> {
    let series: Vec<(&str, &PlotSeries<'_>)> = if chart.plot_groups.is_empty() {
        let all = chart.series.iter().take(MAX_LEGEND_ENTRIES);
        all.map(|series| (chart.chart_type, series)).collect()
    } else {
        chart
            .plot_groups
            .iter()
            .flat_map(|group| {
                let kind = group.chart_type.unwrap_or(chart.chart_type);
                group.series.iter().map(move |series| (kind, series))
            })
            .take(MAX_LEGEND_ENTRIES)
            .collect()
    };
    let key = |line: ChartLine| {
        let stroke = outline(line)?;
        Some(PlotStroke {
            width: 1.0,
            ..stroke
        })
    };
    // Trend lines come after all series.
    let (mut series, trends): (Vec<_>, Vec<_>) = series
        .into_iter()
        .partition(|(_, series)| !is_trend(series));
    let varied_bar = series.len() == 1
        && chart.plot_groups.iter().any(|group| {
            group.vary_colors
                && matches!(
                    group.chart_type.unwrap_or(chart.chart_type),
                    "bar" | "column"
                )
        });
    let pie_legend = varied_bar
        || matches!(chart.chart_type, "pie" | "doughnut" | "ofPie")
        || chart.plot_groups.iter().any(|group| {
            matches!(
                group.chart_type,
                Some("pie") | Some("doughnut") | Some("ofPie")
            )
        });
    if pie_legend {
        series
            .as_slice()
            .first()
            .map(|(_, series)| SeriesView::new(series, budget))
            .map(|series| {
                (0..series.length().min(MAX_LEGEND_ENTRIES))
                    .filter(|i| !series.paint(*i).unlisted)
                    .map(|i| {
                        (
                            series
                                .series
                                .categories
                                .get(i)
                                .map(|name| category_name(name))
                                .unwrap_or_else(|| (i + 1).to_string()),
                            series.point_color(i, i),
                            series.line(i).and_then(key),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default()
    } else {
        let count = series.len();
        series.extend(trends);
        let mut entries: Vec<_> = series.into_iter().enumerate().collect();
        if upright {
            reverse_stacked_rows(chart, &mut entries[..count]);
        }
        entries
            .into_iter()
            .map(|(i, (kind, series))| {
                let paint = Paint::read(series.color.unwrap_or_default());
                (i, kind, series, paint)
            })
            .filter(|(.., paint)| !paint.unlisted)
            .map(|(i, kind, series, paint)| {
                let filled = !matches!(kind, "line" | "scatter" | "radar" | "stock");
                (
                    series
                        .name
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("Series {}", i + 1)),
                    series_color(Some(series), i),
                    paint.line.filter(|_| filled).and_then(key),
                )
            })
            .collect()
    }
}

fn emit_legend_rows<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    band: LegendBand,
    style: &ResolvedText,
) {
    let size = style.font.size_px;
    let key = size * LEGEND_KEY_EM;
    let lead = size * (LEGEND_KEY_EM + LEGEND_KEY_GAP_EM);
    let gap = size * LEGEND_ENTRY_GAP_EM;
    let line = size * TITLE_LINE_EM;
    let mut y = band.y;
    for row in &band.rows {
        let mut x = band.x + ((band.w - row.width) / 2.0).max(0.0);
        let middle = y + row.height / 2.0;
        for entry in &row.entries {
            let box_y = middle - key / 2.0;
            push_box(
                ops,
                [x, box_y, key, key],
                &entry.color,
                entry.stroke.clone(),
            );
            let first = middle - line * (entry.lines.len() - 1) as f64 / 2.0;
            for (index, text) in entry.lines.iter().enumerate() {
                push_text(
                    ops,
                    text,
                    x + lead,
                    first + size * LEGEND_BASELINE_EM + line * index as f64,
                    (entry.width - lead + LABEL_TEXT_SLACK).max(1.0),
                    style,
                );
            }
            x += entry.width + gap;
        }
        y += row.height;
    }
}

/// Axis-tick formatting, shared with hosts that inject value data labels.
pub fn format_number(value: f64) -> String {
    format_as_cell(value, "General", DateSystem::V1900)
}

/// A fraction as a percentage, snapped so a tick that lands on a whole
/// percent by arithmetic does not read as a fraction of one.
pub fn format_percent(value: f64) -> String {
    let scaled = value * 100.0;
    let snapped = if (scaled - scaled.round()).abs() < 1e-6 {
        scaled.round()
    } else {
        scaled
    };
    if snapped.abs() >= 100.0 || snapped.fract().abs() < 0.01 {
        format!("{snapped:.0}%")
    } else {
        format!("{snapped:.1}%")
    }
}

/// `value` as a chart shows it: through `code` when it formats the value, else
/// in the general number format.
pub fn format_value(value: f64, code: Option<&str>) -> String {
    code.and_then(|code| format_with_code(value, code))
        .unwrap_or_else(|| format_number(value))
}

/// `value` as a cell shows it with this number format, but without the blanks
/// around it and without the minus sign of a negative that rounds to zero.
pub fn format_with_code(value: f64, code: &str) -> Option<String> {
    if !value.is_finite() || code.is_empty() {
        return None;
    }
    let text = format_as_cell(value, code, DateSystem::V1900);
    let zero = text.contains('0') && !text.contains(|c: char| matches!(c, '1'..='9'));
    Some(match text.strip_prefix('-') {
        Some(rest) if zero => rest.to_owned(),
        _ => text,
    })
}

pub(super) fn format_as_cell(value: f64, code: &str, dates: DateSystem) -> String {
    let value = CellValue::Number { value };
    xlsx_model::numfmt::format_value(&value, code, dates)
        .text
        .trim()
        .to_owned()
}
