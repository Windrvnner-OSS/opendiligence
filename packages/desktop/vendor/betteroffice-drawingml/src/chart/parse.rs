//! `c:chartSpace` parsing, generic over the host's XML element type.

mod dates;
mod statistics;

use std::collections::HashSet;

use xlsx_model::DateSystem;

use super::geometry::{CHART_AXIS_COLOR, format_as_cell, plot_fill_color, plot_fill_from_model};
use crate::color::{ColorTransform, ColorValue, resolve_color_value_to_hex};

use super::model::{
    CLEAR, CONNECTED, ChartAxes, ChartAxis, ChartDataLabels, ChartFill, ChartLabelRun, ChartLegend,
    ChartLine, ChartManualLayout, ChartMarker, ChartPlotGroup, ChartPoint, ChartPointLabel,
    ChartSeries, ChartSpace, ChartTextProperties, DISPLAY_UNIT, DataTable, LEVELS, Paint,
};

pub const DEFAULT_SERIES_COLORS: [&str; 8] = [
    "#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5", "#70AD47", "#264478", "#9E480E",
];
const MAX_DEEP_DEPTH: usize = 64;
const MAX_POINTS: usize = 100_000;
const MAX_PLOT_GROUPS: usize = 64;
const MAX_AXES: usize = 128;
/// Chart-wide, so per-vector limits cannot multiply into an unbounded parse.
const MAX_CHART_SERIES: usize = 1_024;
/// Charged per cache point read. A scatter's X cache also labels its
/// categories, and the legacy flat series clone every plot group's categories
/// and values, so a chart retains at most three times this many slots.
const MAX_CHART_POINTS: usize = 200_000;
const MAX_AXIS_IDS: usize = 16;
/// Per-series `c:dLbl` overrides, charged against the chart-wide point budget.
const MAX_POINT_LABELS: usize = 4_096;
/// `a:defRPr/@spc` in hundredths of a point, matching the shape text path.
const MAX_TEXT_SPACING_HUNDREDTHS: f64 = 400_000.0;

/// What one `c:chartSpace` may still allocate, shared across its plot groups.
struct Budget {
    series: usize,
    points: usize,
    /// The highest number of a series, which the automatic colours depend on.
    last_series: usize,
}

impl Budget {
    fn new() -> Self {
        Self {
            series: MAX_CHART_SERIES,
            points: MAX_CHART_POINTS,
            last_series: 0,
        }
    }

    fn series_cap(&self) -> usize {
        self.series
    }

    fn spend_series(&mut self, used: usize) {
        self.series = self.series.saturating_sub(used);
    }

    fn point_cap(&self, requested: usize) -> usize {
        requested.min(self.points)
    }

    fn spend_points(&mut self, used: usize) {
        self.points = self.points.saturating_sub(used);
    }
}

/// Read-only XML access [`parse_chart_space`] needs. Hosts implement it for
/// their own element type, or for an adapter carrying host context such as a
/// theme, so the chart parser stays format-agnostic.
pub trait ChartXml: Sized {
    /// The local name, namespace prefix stripped: `ser` for a `<c:ser>`.
    fn local_name(&self) -> &str;
    /// The `prefix:name` attribute when `prefix` is given, falling back to the
    /// unqualified `name`; `None` looks up `name` alone.
    fn attribute(&self, prefix: Option<&str>, name: &str) -> Option<&str>;
    /// Direct child elements in document order. Text nodes never appear.
    fn child_elements(&self) -> impl Iterator<Item = &Self>;
    /// Every descendant text and CDATA node, concatenated in document order.
    fn descendant_text(&self) -> String;
    /// `#RRGGBB` for an `a:solidFill` element, resolved through the host's own
    /// theme and color modifiers.
    fn solid_fill_hex(&self) -> Option<String>;
    /// `#RRGGBB` for a theme slot such as `accent1`. `None` where the host has
    /// no theme, which falls the series palette back to Office's defaults.
    fn theme_color_hex(&self, _slot: &str) -> Option<String> {
        None
    }
}

/// Parse a `c:chartSpace` root. `None` when it carries no recognized plot.
pub fn parse_chart_space<E: ChartXml>(chart_space: &E) -> Option<ChartSpace> {
    let plot_area = first_deep(chart_space, "plotArea", 0)?;
    let chart_elements = plot_area
        .child_elements()
        .filter(|child| plot_type_for(*child).is_some())
        .take(MAX_PLOT_GROUPS)
        .collect::<Vec<_>>();
    if chart_elements.is_empty() {
        return None;
    }
    let plot_layout = parse_plot_layout(plot_area);
    let budget = &mut Budget::new();
    budget.last_series = chart_elements
        .iter()
        .flat_map(|chart| children(*chart, "ser").enumerate())
        .map(|(place, series)| series_number(series, place))
        .max()
        .unwrap_or(0);
    let mut plot_groups = chart_elements
        .iter()
        .map(|chart| parse_plot_group(*chart, budget))
        .collect::<Vec<_>>();
    let system = match child(chart_space, "date1904") {
        Some(node) if !matches!(val_attr(Some(node)), Some("0" | "false")) => DateSystem::V1904,
        _ => DateSystem::V1900,
    };
    let dated = dates::place_by_date(plot_area, &chart_elements, &mut plot_groups, system, budget);
    let statistics = chart_elements
        .iter()
        .zip(&plot_groups)
        .map(|(chart, group)| statistics::statistics(*chart, group, budget))
        .collect::<Vec<_>>();
    fill_blanks(chart_space, &mut plot_groups);
    // Colours come last, from what the data left of the budget, so varying
    // them can never cost a later group its values.
    for (chart, group) in chart_elements.iter().zip(&mut plot_groups) {
        if !paints_points(*chart) {
            continue;
        }
        for (element, series) in children(*chart, "ser").zip(&mut group.series) {
            if explicit_fill(element, false).is_none() {
                vary_point_colors(*chart, series, budget);
            }
        }
    }
    for (chart, group) in chart_elements.iter().zip(&mut plot_groups) {
        format_categories(plot_area, *chart, group, system);
    }
    let linked = |axis: &E| {
        let id = val_attr(child(axis, "axId"))?;
        let (chart, group) = chart_elements.iter().zip(&plot_groups).find(|(_, group)| {
            group.axis_ids.iter().any(|own| own == id)
                && group.grouping.as_deref() != Some("percentStacked")
        })?;
        // The first axis of a chart is the horizontal one, also where both have values.
        if group.axis_ids[0] == id {
            return kept_format(child(*chart, "ser")?, "xVal");
        }
        group.series.first()?.value_format.clone()
    };
    let first_type = plot_groups[0].chart_type.as_deref();
    let chart_type = match first_type {
        Some("bar" | "column" | "line" | "pie" | "doughnut") => first_type.unwrap().to_owned(),
        Some("ofPie") => "pie".to_owned(),
        _ => "line".to_owned(),
    };
    // Pinned normalization: legacy series deliberately discard every detailed
    // field except name/categories/values/color.
    let series = plot_groups
        .iter()
        .flat_map(|group| group.series.iter())
        .map(|series| ChartSeries {
            name: series.name.clone(),
            categories: series.categories.clone(),
            values: series.values.clone(),
            color: series.color.clone(),
            index: None,
            order: None,
            category_formula: None,
            value_formula: None,
            value_format: None,
            axis_ids: None,
            points: None,
            grouping: None,
            marker: None,
            smooth: None,
            x_values: None,
            bubble_sizes: None,
            data_labels: None,
            line: None,
        })
        .collect::<Vec<_>>();
    let mut axis_list = plot_area
        .child_elements()
        .filter(|child| matches!(child.local_name(), "catAx" | "dateAx" | "valAx" | "serAx"))
        .take(MAX_AXES)
        .map(|axis| ChartAxis {
            // `format_with_code` would put a 1904 date four years early.
            number_format: with_display_unit(
                axis,
                axis_format(axis, || linked(axis)).filter(|code| {
                    system == DateSystem::V1900
                        || format_as_cell(1000.0, code, system)
                            == format_as_cell(1000.0, code, DateSystem::V1900)
                }),
            ),
            ..parse_axis(axis)
        })
        .collect::<Vec<_>>();
    for axis in &mut axis_list {
        if let Some(dated) = dated
            .iter()
            .find(|dated| axis.id.as_deref() == Some(dated.id))
        {
            axis.number_format = dated.format.clone();
            for end in [&mut axis.min, &mut axis.max] {
                *end = end.map(|end| end + dated.shift);
            }
        }
    }
    let axes = parse_axes(plot_area, series.first());
    let mut errors = Vec::new();
    for (group, (trends, bars)) in plot_groups.iter_mut().zip(statistics) {
        group.series.extend(trends);
        errors.push(bars);
    }
    unlist(chart_space, &chart_elements, &mut plot_groups);
    let table = child(plot_area, "dTable").map(parse_data_table);
    if let Some(first) = plot_groups[0]
        .series
        .first_mut()
        .filter(|_| table.is_some())
    {
        first.color = Paint {
            table,
            ..Paint::read(&first.color)
        }
        .write();
        // The points stand over their cells, not on the lines between them.
        for axis in &mut axis_list {
            axis.cross_between = None;
        }
    }
    for (group, bars) in plot_groups.iter_mut().zip(&errors) {
        for (series, bars) in group.series.iter_mut().zip(bars) {
            series.color += bars;
        }
    }
    let chart = child(chart_space, "chart");
    let title = chart.and_then(|chart| child(chart, "title"));
    // A chart with one series has its name as title, unless that was taken away.
    let automatic = || {
        let deleted = chart.and_then(|chart| child(chart, "autoTitleDeleted"));
        let shown = deleted.is_none_or(|set| matches!(val_attr(Some(set)), Some("0" | "false")));
        match series.as_slice() {
            [only] if shown => only.name.clone(),
            _ => None,
        }
    };
    Some(ChartSpace {
        chart_type,
        title: text_from_rich_text(title).or_else(automatic),
        legend: parse_legend(chart_space),
        series,
        axes,
        plot_groups,
        axis_list: (!axis_list.is_empty()).then_some(axis_list),
        text: parse_text_properties(child(chart_space, "txPr")),
        title_text: title.and_then(parse_title_text),
        fill: parse_fill(child(chart_space, "spPr")),
        line: parse_line(child(chart_space, "spPr")),
        plot_fill: parse_fill(child(plot_area, "spPr")),
        plot_line: parse_line(child(plot_area, "spPr")),
        plot_layout,
    })
}

/// Missing values as Excel shows them: an empty cell is a gap unless the chart says otherwise, and a line goes on past
/// `#N/A` unless the chart counts that as an empty cell.
fn fill_blanks<E: ChartXml>(chart_space: &E, groups: &mut [ChartPlotGroup]) {
    let blank = match first_deep(chart_space, "dispBlanksAs", 0) {
        Some(node) => match val_attr(Some(node)) {
            Some("gap") => f64::NAN,
            Some("span") => CONNECTED,
            _ => 0.0,
        },
        None => f64::NAN,
    };
    let errors = first_deep(chart_space, "dispNaAsBlank", 0)
        .is_some_and(|node| !matches!(val_attr(Some(node)), Some("0" | "false")));
    for series in groups.iter_mut().flat_map(|group| &mut group.series) {
        if blank == 0.0 {
            let length = series.values.len().max(series.categories.len());
            series.values.resize(length, blank);
        }
        for value in &mut series.values {
            if value.is_nan() || errors && *value == CONNECTED {
                *value = blank;
            }
        }
    }
}

/// Categories that are numbers, such as dates, in the number format of their axis,
/// or each in the one of its own cell, such as `2024A` and `2025E`.
fn format_categories<E: ChartXml>(
    plot_area: &E,
    chart: &E,
    group: &mut ChartPlotGroup,
    dates: DateSystem,
) {
    let axis = plot_area.child_elements().find(|axis| {
        matches!(axis.local_name(), "catAx" | "dateAx")
            && val_attr(child(*axis, "axId"))
                .is_some_and(|id| group.axis_ids.iter().any(|own| own == id))
    });
    for (element, series) in children(chart, "ser").zip(&mut group.series) {
        let Some(cache) = child(element, "cat").and_then(number_cache) else {
            continue;
        };
        let mut own = std::collections::HashMap::new();
        let mut kept = || {
            let formats = children(cache, "pt").take(MAX_POINTS).enumerate();
            own.extend(formats.filter_map(|(place, point)| {
                let code = decode_xstring(point.attribute(None, "formatCode")?);
                Some((point_index_attr(point, place), code))
            }));
            kept_format(element, "cat")
        };
        let code = match axis {
            Some(axis) => axis_format(axis, kept),
            None => kept(),
        };
        for (index, label) in series.categories.iter_mut().enumerate() {
            if let (Some(code), Ok(value)) = (own.get(&index).or(code.as_ref()), label.parse()) {
                *label = format_as_cell(value, code, dates);
            }
        }
    }
}

/// The number format of an axis. One that is linked to the cells and only says
/// `General` has the format `kept` with the data, as in Excel.
fn axis_format<E: ChartXml>(axis: &E, kept: impl FnOnce() -> Option<String>) -> Option<String> {
    let format = child(axis, "numFmt");
    let own = format
        .and_then(|format| format.attribute(None, "formatCode"))
        .map(decode_xstring);
    let general = own
        .as_ref()
        .is_none_or(|code| code.eq_ignore_ascii_case("general"));
    let fixed = format.and_then(|format| format.attribute(None, "sourceLinked"));
    if general && !matches!(fixed, Some("0" | "false")) {
        return kept().or(own);
    }
    own
}

/// The number format of an axis after the unit that its numbers are shown in.
fn with_display_unit<E: ChartXml>(axis: &E, format: Option<String>) -> Option<String> {
    let Some((unit, _)) = child(axis, "dispUnits").and_then(parse_display_unit) else {
        return format;
    };
    Some(format!(
        "{DISPLAY_UNIT}{unit};{}",
        format.unwrap_or_default()
    ))
}

fn kept_format<E: ChartXml>(series: &E, slot: &str) -> Option<String> {
    let code = child(number_cache(child(series, slot)?)?, "formatCode")?;
    Some(decode_xstring(&code.descendant_text())).filter(|code| !code.is_empty())
}

fn number_cache<E: ChartXml>(slot: &E) -> Option<&E> {
    first_deep(slot, "numCache", 0).or_else(|| first_deep(slot, "numLit", 0))
}

/// `c:plotArea/c:layout/c:manualLayout`, read only when it places the inner
/// plot from the frame edges — the mode PowerPoint writes and the one this
/// layout can honour without re-deriving the axis gutters.
fn parse_plot_layout<E: ChartXml>(plot_area: &E) -> Option<ChartManualLayout> {
    let manual = child(child(plot_area, "layout")?, "manualLayout")?;
    if val_attr(child(manual, "layoutTarget")) != Some("inner") {
        return None;
    }
    for mode in ["xMode", "yMode"] {
        if val_attr(child(manual, mode)) != Some("edge") {
            return None;
        }
    }
    let read = |name: &str| {
        val_attr(child(manual, name))
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| value.is_finite())
    };
    let (x, y, w, h) = (read("x")?, read("y")?, read("w")?, read("h")?);
    (w > 0.0 && h > 0.0 && (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y))
        .then_some(ChartManualLayout { x, y, w, h })
}

fn child<'a, E: ChartXml>(parent: &'a E, local: &str) -> Option<&'a E> {
    parent
        .child_elements()
        .find(|node| node.local_name() == local)
}

fn children<'a, E: ChartXml>(parent: &'a E, local: &'a str) -> impl Iterator<Item = &'a E> {
    parent
        .child_elements()
        .filter(move |node| node.local_name() == local)
}

fn first_deep<'a, E: ChartXml>(root: &'a E, local: &str, depth: usize) -> Option<&'a E> {
    if depth > MAX_DEEP_DEPTH {
        return None;
    }
    if root.local_name() == local {
        return Some(root);
    }
    root.child_elements()
        .find_map(|node| first_deep(node, local, depth + 1))
}

fn all_deep<'a, E: ChartXml>(root: &'a E, local: &str, depth: usize, output: &mut Vec<&'a E>) {
    if depth > MAX_DEEP_DEPTH || output.len() >= MAX_POINTS {
        return;
    }
    if root.local_name() == local {
        output.push(root);
    }
    for node in root.child_elements() {
        all_deep(node, local, depth + 1, output);
        if output.len() >= MAX_POINTS {
            break;
        }
    }
}

fn val_attr<E: ChartXml>(element: Option<&E>) -> Option<&str> {
    let element = element?;
    element
        .attribute(None, "val")
        .or_else(|| element.attribute(Some("c"), "val"))
}

fn text_from_rich_text<E: ChartXml>(parent: Option<&E>) -> Option<String> {
    let parent = parent?;
    if let Some(rich) = first_deep(parent, "rich", 0) {
        let mut elements = Vec::new();
        all_deep(rich, "t", 0, &mut elements);
        let text = elements
            .into_iter()
            .map(E::descendant_text)
            .collect::<String>();
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    let text = first_deep(parent, "v", 0)
        .map(|value| decode_xstring(&value.descendant_text()))
        .unwrap_or_default();
    nonempty_trimmed(&text)
}

/// `c:tx` as the runs it is made of, once it holds an `a:fld`: PowerPoint
/// recomputes a field from the point it labels and only caches the text it
/// last drew, so `[VALUE]` in the file is a stale snapshot, not the label.
fn label_runs<E: ChartXml>(parent: Option<&E>) -> Option<Vec<ChartLabelRun>> {
    let rich = first_deep(parent?, "rich", 0)?;
    let mut runs = Vec::new();
    let mut fields = false;
    for paragraph in children(rich, "p") {
        if !runs.is_empty() {
            runs.push(ChartLabelRun::Text("\n".to_owned()));
        }
        for node in paragraph.child_elements() {
            match node.local_name() {
                "fld" => {
                    fields = true;
                    runs.push(ChartLabelRun::Field(
                        node.attribute(None, "type").unwrap_or_default().to_owned(),
                    ));
                }
                "r" => runs.push(ChartLabelRun::Text(node.descendant_text())),
                _ => {}
            }
        }
    }
    fields.then_some(runs)
}

fn parse_number(raw: Option<&str>) -> Option<f64> {
    let value = raw?.trim();
    if value.is_empty() {
        return None;
    }
    let parsed = if let Some(hex) = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
    {
        u64::from_str_radix(hex, 16).ok().map(|value| value as f64)
    } else if let Some(binary) = value
        .strip_prefix("0b")
        .or_else(|| value.strip_prefix("0B"))
    {
        u64::from_str_radix(binary, 2)
            .ok()
            .map(|value| value as f64)
    } else if let Some(octal) = value
        .strip_prefix("0o")
        .or_else(|| value.strip_prefix("0O"))
    {
        u64::from_str_radix(octal, 8).ok().map(|value| value as f64)
    } else {
        value.parse::<f64>().ok()
    }?;
    parsed.is_finite().then_some(parsed)
}

/// A schema `xsd:unsignedInt` index: decimal digits in `u32` range. Signed,
/// fractional, exponent and radix-prefixed forms are not indexes, so they never
/// reach a host's `as usize`.
fn parse_index(raw: Option<&str>) -> Option<f64> {
    let value = raw?.trim();
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse::<u32>().ok().map(f64::from)
}

/// Places cache points at their `c:pt/@idx`. A cache is sparse — the sheet's
/// empty cells simply have no `c:pt` — so reading them in document order slid
/// every later category up against the wrong value. The cache spans no more
/// than its `c:ptCount`, and every gap slot is charged like a point, so an
/// outlying index cannot allocate past the chart's budget.
fn place_points<E: ChartXml, T: Clone>(
    cache: &E,
    entries: Vec<(usize, T)>,
    blank: &T,
    budget: &mut Budget,
) -> Vec<T> {
    let declared = parse_index(val_attr(child(cache, "ptCount"))).map(|count| count as usize);
    let Some(last) = entries
        .iter()
        .map(|(index, _)| *index)
        .filter(|index| declared.is_none_or(|count| *index < count))
        .max()
    else {
        return Vec::new();
    };
    let length = last
        .saturating_add(1)
        .min(entries.len() + budget.point_cap(MAX_POINTS))
        .min(MAX_POINTS);
    budget.spend_points(length.saturating_sub(entries.len()));
    let mut placed = vec![blank.clone(); length];
    for (index, value) in entries {
        if let Some(slot) = placed.get_mut(index) {
            *slot = value;
        }
    }
    placed
}

/// `c:pt/@idx`, falling back to the point's position when the deck omits it.
fn point_index_attr<E: ChartXml>(point: &E, position: usize) -> usize {
    point
        .attribute(None, "idx")
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(position)
}

/// Reads at most the remaining point budget from `elements`, charging every
/// child it examines so malformed ones cost as much as parsed ones.
fn take_points<'a, E: ChartXml + 'a, T>(
    elements: impl Iterator<Item = &'a E>,
    budget: &mut Budget,
    mut parse: impl FnMut(&'a E) -> Option<T>,
) -> Vec<T> {
    let mut examined = 0;
    let values = elements
        .take(budget.point_cap(MAX_POINTS))
        .filter_map(|element| {
            examined += 1;
            parse(element)
        })
        .collect::<Vec<_>>();
    budget.spend_points(examined);
    values
}

fn parse_string_cache<E: ChartXml>(parent: Option<&E>, budget: &mut Budget) -> Vec<String> {
    let Some(parent) = parent else {
        return Vec::new();
    };
    let Some(cache) = first_deep(parent, "strCache", 0)
        .or_else(|| first_deep(parent, "multiLvlStrCache", 0))
        .or_else(|| first_deep(parent, "numCache", 0))
        .or_else(|| first_deep(parent, "strLit", 0))
        .or_else(|| first_deep(parent, "numLit", 0))
    else {
        return Vec::new();
    };
    let read = |points: &E, budget: &mut Budget| {
        let mut next = 0;
        let entries = take_points(children(points, "pt"), budget, |point| {
            let text = child(point, "v")
                .map(|value| decode_xstring(&value.descendant_text()))
                .unwrap_or_default()
                .trim()
                .to_owned();
            let index = point_index_attr(point, next);
            next = index.saturating_add(1);
            Some((index, text))
        });
        place_points(cache, entries, &String::new(), budget)
    };
    if cache.local_name() != "multiLvlStrCache" {
        return read(cache, budget);
    }
    let mut levels = children(cache, "lvl").take(MAX_CATEGORY_LEVELS);
    let mut names = levels
        .next()
        .map(|level| read(level, budget))
        .unwrap_or_default();
    for level in levels {
        // An outer level only has a name where it changes.
        let outer = read(level, budget);
        let mut last = "";
        for (index, name) in names.iter_mut().enumerate() {
            last = outer
                .get(index)
                .map(String::as_str)
                .filter(|next| !next.is_empty())
                .unwrap_or(last);
            name.push(LEVELS);
            name.push_str(last);
        }
    }
    names
}

const MAX_CATEGORY_LEVELS: usize = 8;

fn parse_num_cache<E: ChartXml>(parent: Option<&E>, budget: &mut Budget) -> Vec<f64> {
    let Some(parent) = parent else {
        return Vec::new();
    };
    let Some(cache) = first_deep(parent, "numCache", 0).or_else(|| first_deep(parent, "numLit", 0))
    else {
        return Vec::new();
    };
    let mut next = 0;
    let entries = take_points(children(cache, "pt"), budget, |point| {
        let text = decode_xstring(&child(point, "v")?.descendant_text());
        let value = match text.trim() {
            "#N/A" => CONNECTED,
            text => parse_number(Some(text))?,
        };
        let index = point_index_attr(point, next);
        next = index.saturating_add(1);
        Some((index, value))
    });
    place_points(cache, entries, &f64::NAN, budget)
}

fn parse_num_cache_with_strings<E: ChartXml>(
    parent: Option<&E>,
    budget: &mut Budget,
) -> (Vec<String>, Vec<f64>) {
    let Some(parent) = parent else {
        return (Vec::new(), Vec::new());
    };
    let Some(cache) = first_deep(parent, "numCache", 0).or_else(|| first_deep(parent, "numLit", 0))
    else {
        return (Vec::new(), Vec::new());
    };
    let mut next = 0;
    let entries = take_points(children(cache, "pt"), budget, |point| {
        let text = child(point, "v")
            .map(|value| decode_xstring(&value.descendant_text()))
            .unwrap_or_default()
            .trim()
            .to_owned();
        let number = parse_number(Some(&text)).unwrap_or(f64::NAN);
        let index = point_index_attr(point, next);
        next = index.saturating_add(1);
        Some((index, (text, number)))
    });
    let placed = place_points(cache, entries, &(String::new(), f64::NAN), budget);
    let mut strings = Vec::with_capacity(placed.len());
    let mut numbers = Vec::with_capacity(placed.len());
    for (string, number) in placed {
        strings.push(string);
        numbers.push(number);
    }
    (strings, numbers)
}

fn parse_series_name<E: ChartXml>(series: &E) -> Option<String> {
    text_from_rich_text(child(series, "tx"))
}

/// The colour that `element` names for its area, or for its line if it is `lined`. No host paints a gradient or a pattern,
/// so those are the mean of their colours.
fn explicit_fill<E: ChartXml>(element: &E, lined: bool) -> Option<String> {
    let properties = child(element, "spPr")?;
    let fill = match lined {
        true => parse_fill(child(properties, "ln")).filter(|fill| *fill != ChartFill::None)?,
        false => parse_fill(Some(properties))?,
    };
    match fill {
        ChartFill::None => Some(CLEAR.to_owned()),
        fill => plot_fill_color(plot_fill_from_model(&fill)),
    }
}

/// Whether the series of `chart` are lines or markers, not areas.
fn is_lined<E: ChartXml>(chart: &E) -> bool {
    match chart.local_name() {
        "lineChart" | "line3DChart" | "scatterChart" | "stockChart" => true,
        "radarChart" => val_attr(child(chart, "radarStyle")) != Some("filled"),
        _ => false,
    }
}

/// Marks what the legend leaves out (`c:legendEntry/c:delete`). Its entries are numbered through all series, or through the
/// slices of a pie.
fn unlist<E: ChartXml>(chart_space: &E, charts: &[&E], groups: &mut [ChartPlotGroup]) {
    let Some(legend) = first_deep(chart_space, "legend", 0) else {
        return;
    };
    let left_out: HashSet<usize> = children(legend, "legendEntry")
        .filter(|entry| {
            child(*entry, "delete")
                .is_some_and(|set| !matches!(val_attr(Some(set)), Some("0" | "false")))
        })
        .filter_map(|entry| parse_index(val_attr(child(entry, "idx"))))
        .map(|index| index as usize)
        .collect();
    if left_out.is_empty() {
        return;
    }
    let unlisted = |color: &str| {
        let paint = Paint::read(color);
        Paint {
            unlisted: true,
            ..paint
        }
        .write()
    };
    if charts.first().is_some_and(|chart| paints_points(*chart)) {
        let points = groups[0]
            .series
            .iter_mut()
            .take(1)
            .flat_map(|series| &mut series.points);
        for point in points.flatten() {
            if point
                .index
                .is_some_and(|index| left_out.contains(&(index as usize)))
            {
                point.color = unlisted(&point.color);
            }
        }
        return;
    }
    let mut series: Vec<_> = groups
        .iter_mut()
        .flat_map(|group| &mut group.series)
        .collect();
    series.sort_by_key(|series| Paint::read(&series.color).trend.is_some());
    for (_, series) in series
        .into_iter()
        .enumerate()
        .filter(|(index, _)| left_out.contains(index))
    {
        series.color = unlisted(&series.color);
    }
}

/// A series or point the deck gives no `c:spPr` is drawn in the theme's
/// accents, cycled in order — the deck's own palette, not Office's current
/// default one. If the `last` one is beyond the first round, the early rounds
/// are darker and the late ones lighter, in the steps that LibreOffice takes.
fn accent_color<E: ChartXml>(element: &E, index: usize, last: usize) -> String {
    let Some(accent) = element.theme_color_hex(&format!("accent{}", index % 6 + 1)) else {
        return DEFAULT_SERIES_COLORS[index % DEFAULT_SERIES_COLORS.len()].to_owned();
    };
    let step = (index / 6 + 1) as f64 / (last.max(index) / 6 + 2) as f64 * 1.4 - 0.7;
    let transform = match step {
        0.0 => return accent,
        step if step < 0.0 => ColorTransform::Shade(1.0 + step),
        step => ColorTransform::Tint(1.0 - step),
    };
    let color = ColorValue {
        rgb: Some(accent.trim_start_matches('#').to_owned()),
        transforms: vec![transform],
        ..ColorValue::default()
    };
    resolve_color_value_to_hex(Some(&color)).unwrap_or(accent)
}

/// The number of a series, also where another kind of chart has the series before it.
fn series_number<E: ChartXml>(series: &E, place: usize) -> usize {
    parse_index(val_attr(child(series, "idx"))).map_or(place, |own| own as usize)
}

/// Office varies colors unless `c:varyColors` says `0`, including when the
/// element is missing.
fn varies_by_point<E: ChartXml>(chart: &E) -> bool {
    !matches!(val_attr(child(chart, "varyColors")), Some("0" | "false"))
}

/// Whether each point takes its own accent: every pie, and a bar group's
/// only series.
fn paints_points<E: ChartXml>(chart: &E) -> bool {
    let kind = chart.local_name().replace("3DChart", "Chart");
    varies_by_point(chart)
        && match kind.as_str() {
            "pieChart" | "doughnutChart" | "ofPieChart" => true,
            "barChart" => children(chart, "ser").take(2).count() == 1,
            _ => false,
        }
}

/// Adds an accent point for every plotted value a varied series' `c:dPt`s leave
/// out, each charged to the chart's point budget.
fn vary_point_colors<E: ChartXml>(chart: &E, series: &mut ChartSeries, budget: &mut Budget) {
    let plotted: Vec<usize> = series
        .values
        .iter()
        .enumerate()
        .filter(|(_, value)| value.is_finite())
        .map(|(index, _)| index)
        .collect();
    let points = series.points.get_or_insert_with(Vec::new);
    if points.iter().any(|point| point.index.is_none()) {
        return;
    }
    let painted: HashSet<usize> = points
        .iter()
        .filter_map(|point| point.index)
        .map(|index| index as usize)
        .collect();
    let before = points.len();
    let room = budget.point_cap(plotted.len());
    let last = plotted.last().copied().unwrap_or(0);
    points.extend(
        plotted
            .into_iter()
            .filter(|index| !painted.contains(index))
            .take(room)
            .map(|index| ChartPoint {
                index: Some(index as f64),
                explosion: None,
                color: Paint {
                    fill: accent_color(chart, index, last),
                    line: series.line.clone(),
                    ..Paint::default()
                }
                .write(),
            }),
    );
    budget.spend_points(points.len() - before);
    if points.is_empty() {
        series.points = None;
    }
}

fn parse_series<E: ChartXml>(
    chart: &E,
    grouping: Option<&str>,
    axis_ids: &[String],
    budget: &mut Budget,
) -> Vec<ChartSeries> {
    let cap = budget.series_cap();
    let varies = paints_points(chart);
    let lined = is_lined(chart);
    let series = children(chart, "ser")
        .enumerate()
        .take(cap)
        .map(|(index, series)| {
            let x_value = child(series, "xVal");
            let category = child(series, "cat");
            let value = child(series, "val").or_else(|| child(series, "yVal"));
            let marker = child(series, "marker");
            let marker_symbol =
                val_attr(marker.and_then(|value| child(value, "symbol"))).map(str::to_owned);
            let marker_size = parse_number(val_attr(marker.and_then(|value| child(value, "size"))));
            let marker_color = marker.and_then(|marker| explicit_fill(marker, false));
            let marker_line = marker.and_then(|marker| parse_line(child(marker, "spPr")));
            // Varied colours only replace automatic ones: a series that paints
            // itself lends that fill to every point without its own.
            let index = series_number(series, index);
            let last = budget.last_series;
            let line = parse_line(child(series, "spPr"));
            let only_markers = lined && line.as_ref().is_some_and(|line| line.none);
            let series_fill = explicit_fill(series, lined).or_else(|| {
                marker_color
                    .clone()
                    .filter(|color| only_markers && color != CLEAR)
            });
            let varied = varies && series_fill.is_none();
            let points = take_points(children(series, "dPt"), budget, |point| {
                let point_index = match child(point, "idx") {
                    Some(idx) => Some(parse_index(val_attr(Some(idx)))?),
                    None => None,
                };
                let marker = child(point, "marker");
                let paint = Paint {
                    fill: explicit_fill(point, lined)
                        .or_else(|| series_fill.clone())
                        .unwrap_or_else(|| match point_index {
                            Some(point_index) if varied => {
                                let count = value.and_then(|value| first_deep(value, "ptCount", 0));
                                let last = parse_index(val_attr(count)).unwrap_or(1.0) - 1.0;
                                accent_color(point, point_index as usize, last.max(0.0) as usize)
                            }
                            _ => accent_color(point, index, last),
                        }),
                    line: parse_line(child(point, "spPr")).or_else(|| line.clone()),
                    marker: marker
                        .and_then(|marker| explicit_fill(marker, false))
                        .or_else(|| marker_color.clone()),
                    marker_line: marker
                        .and_then(|marker| parse_line(child(marker, "spPr")))
                        .or_else(|| marker_line.clone()),
                    ..Paint::default()
                };
                Some(ChartPoint {
                    index: point_index,
                    explosion: parse_number(val_attr(child(point, "explosion"))),
                    color: paint.write(),
                })
            });
            let uses_x_as_category = category.is_none() && x_value.is_some();
            let (categories, mut x_values) = if uses_x_as_category {
                parse_num_cache_with_strings(x_value, budget)
            } else {
                (parse_string_cache(category, budget), Vec::new())
            };
            let values = parse_num_cache(value, budget);
            if !uses_x_as_category {
                x_values = parse_num_cache(x_value, budget);
            }
            ChartSeries {
                name: parse_series_name(series),
                categories,
                values,
                color: Paint {
                    fill: series_fill.unwrap_or_else(|| accent_color(series, index, last)),
                    line: line.clone(),
                    marker: marker_color.clone(),
                    marker_line,
                    ..Paint::default()
                }
                .write(),
                index: parse_index(val_attr(child(series, "idx"))),
                order: parse_index(val_attr(child(series, "order"))),
                category_formula: child_formula(category.or(x_value)),
                value_formula: child_formula(value),
                value_format: kept_format(series, "val").or_else(|| kept_format(series, "yVal")),
                axis_ids: (!axis_ids.is_empty()).then(|| axis_ids.to_vec()),
                points: (!points.is_empty()).then_some(points),
                grouping: grouping.map(str::to_owned),
                marker: (marker_symbol.is_some()
                    || marker_size.is_some()
                    || marker_color.is_some())
                .then_some(ChartMarker {
                    symbol: marker_symbol,
                    size: marker_size,
                    color: marker_color,
                }),
                smooth: child(series, "smooth")
                    .is_some_and(|set| !matches!(val_attr(Some(set)), Some("0" | "false")))
                    .then_some(true),
                x_values: (!x_values.is_empty()).then_some(x_values),
                bubble_sizes: child(series, "bubbleSize")
                    .map(|element| parse_num_cache(Some(element), budget))
                    .filter(|values| !values.is_empty()),
                data_labels: parse_data_labels(child(series, "dLbls"), budget),
                line,
            }
        })
        .collect::<Vec<_>>();
    budget.spend_series(series.len());
    series
}

fn flag<E: ChartXml>(parent: &E, local: &str) -> Option<bool> {
    match val_attr(child(parent, local))? {
        "1" | "true" => Some(true),
        "0" | "false" => Some(false),
        _ => None,
    }
}

/// The switches of one `c:dLbls` or `c:dLbl`, plus its `c:dLbl` overrides.
fn parse_data_labels<E: ChartXml>(
    labels: Option<&E>,
    budget: &mut Budget,
) -> Option<ChartDataLabels> {
    let labels = labels?;
    let points = take_points(children(labels, "dLbl"), budget, |point| {
        let index = match child(point, "idx") {
            Some(index) => Some(parse_index(val_attr(Some(index)))?),
            None => None,
        };
        Some(ChartPointLabel {
            index,
            text: text_from_rich_text(child(point, "tx")),
            runs: label_runs(child(point, "tx")),
            labels: label_switches(point),
        })
    });
    let mut parsed = label_switches(labels);
    parsed.points = (!points.is_empty()).then(|| {
        let mut points = points;
        points.truncate(MAX_POINT_LABELS);
        points
    });
    Some(parsed)
}

fn label_switches<E: ChartXml>(labels: &E) -> ChartDataLabels {
    ChartDataLabels {
        delete: flag(labels, "delete"),
        show_value: flag(labels, "showVal"),
        show_category_name: flag(labels, "showCatName"),
        show_series_name: flag(labels, "showSerName"),
        show_percent: flag(labels, "showPercent"),
        show_legend_key: flag(labels, "showLegendKey"),
        show_bubble_size: flag(labels, "showBubbleSize"),
        separator: child(labels, "separator")
            .map(E::descendant_text)
            .and_then(|value| (!value.is_empty()).then_some(value)),
        position: val_attr(child(labels, "dLblPos")).map(str::to_owned),
        number_format: child(labels, "numFmt")
            .and_then(|value| value.attribute(None, "formatCode"))
            .map(decode_xstring),
        text: parse_text_properties(child(labels, "txPr")),
        points: None,
    }
}

/// The title's style: the first run of its `c:rich` over its `c:txPr`, because
/// a literal run overrides the paragraph default it sits under.
fn parse_title_text<E: ChartXml>(title: &E) -> Option<ChartTextProperties> {
    let base = parse_text_properties(child(title, "txPr"))
        .or_else(|| parse_text_properties(first_deep(title, "rich", 0)));
    let run = first_deep(title, "rich", 0)
        .and_then(|rich| first_deep(rich, "rPr", 0))
        .map(run_properties)
        .filter(|parsed| !parsed.is_empty());
    match (run, base) {
        (Some(run), Some(base)) => Some(run.over(&base)),
        (run, base) => run.or(base),
    }
}

/// Run properties off a `c:txPr` or a `c:rich`: the first `a:defRPr`, else the
/// first `a:rPr`, whichever the producer wrote.
fn parse_text_properties<E: ChartXml>(container: Option<&E>) -> Option<ChartTextProperties> {
    let container = container?;
    let run = first_deep(container, "defRPr", 0).or_else(|| first_deep(container, "rPr", 0))?;
    let parsed = run_properties(run);
    (!parsed.is_empty()).then_some(parsed)
}

fn run_properties<E: ChartXml>(run: &E) -> ChartTextProperties {
    ChartTextProperties {
        font: first_deep(run, "latin", 0)
            .and_then(|latin| latin.attribute(None, "typeface"))
            .and_then(nonempty_trimmed),
        size_pt: parse_number(run.attribute(None, "sz"))
            .filter(|size| *size > 0.0)
            .map(|size| size / 100.0),
        bold: match run.attribute(None, "b") {
            Some("1" | "true") => Some(true),
            Some("0" | "false") => Some(false),
            _ => None,
        },
        italic: match run.attribute(None, "i") {
            Some("1" | "true") => Some(true),
            Some("0" | "false") => Some(false),
            _ => None,
        },
        color: first_deep(run, "solidFill", 0).and_then(E::solid_fill_hex),
        spacing_pt: parse_number(run.attribute(None, "spc"))
            .filter(|spacing| spacing.abs() <= MAX_TEXT_SPACING_HUNDREDTHS)
            .map(|spacing| spacing / 100.0),
    }
}

fn child_formula<E: ChartXml>(parent: Option<&E>) -> Option<String> {
    let text = first_deep(parent?, "f", 0)?.descendant_text();
    nonempty_trimmed(&text)
}

fn parse_legend<E: ChartXml>(chart_space: &E) -> Option<ChartLegend> {
    let legend = first_deep(chart_space, "legend", 0)?;
    let position = match val_attr(child(legend, "legendPos")) {
        Some("l") => Some("left"),
        Some("r") => Some("right"),
        Some("t") => Some("top"),
        Some("b") => Some("bottom"),
        Some("tr") => Some("topRight"),
        _ => None,
    };
    Some(ChartLegend {
        position: position.map(str::to_owned),
        visible: true,
        // `CT_Boolean` defaults to true, so a bare `<c:overlay/>` overlays too.
        overlay: child(legend, "overlay")
            .is_some_and(|overlay| !matches!(val_attr(Some(overlay)), Some("0" | "false"))),
        text: parse_text_properties(child(legend, "txPr")),
    })
}

fn parse_axis<E: ChartXml>(axis: &E) -> ChartAxis {
    let scaling = child(axis, "scaling");
    let crosses = val_attr(child(axis, "crosses"));
    let units = child(axis, "dispUnits");
    let unit_name = units.and_then(parse_display_unit).map(|(_, name)| name);
    let title = text_from_rich_text(child(axis, "title"));
    let unit_label = units
        .and_then(|units| child(units, "dispUnitsLbl"))
        .and_then(|label| text_from_rich_text(Some(label)).or(unit_name));
    ChartAxis {
        id: val_attr(child(axis, "axId")).map(str::to_owned),
        title: match (title, unit_label) {
            (Some(title), Some(unit)) => Some(format!("{title} ({unit})")),
            (title, unit) => title.or(unit),
        },
        min: parse_number(val_attr(scaling.and_then(|value| child(value, "min")))),
        max: parse_number(val_attr(scaling.and_then(|value| child(value, "max")))),
        labels: None,
        axis_type: match axis.local_name() {
            "catAx" => "category",
            "dateAx" => "date",
            "serAx" => "series",
            _ => "value",
        }
        .to_owned(),
        position: match val_attr(child(axis, "axPos")) {
            Some("l") => Some("left"),
            Some("r") => Some("right"),
            Some("t") => Some("top"),
            Some("b") => Some("bottom"),
            _ => None,
        }
        .map(str::to_owned),
        cross_axis_id: val_attr(child(axis, "crossAx")).map(str::to_owned),
        crosses: crosses
            .filter(|value| matches!(*value, "min" | "max" | "autoZero"))
            .map(str::to_owned),
        crosses_at: parse_number(val_attr(child(axis, "crossesAt"))),
        cross_between: val_attr(child(axis, "crossBetween"))
            .filter(|value| matches!(*value, "between" | "midCat"))
            .map(str::to_owned),
        major_unit: parse_number(val_attr(child(axis, "majorUnit"))),
        minor_unit: parse_number(val_attr(child(axis, "minorUnit"))),
        logarithmic_base: parse_number(val_attr(scaling.and_then(|value| child(value, "logBase")))),
        reversed: val_attr(scaling.and_then(|value| child(value, "orientation"))) == Some("maxMin"),
        number_format: child(axis, "numFmt")
            .and_then(|value| value.attribute(None, "formatCode"))
            .map(decode_xstring),
        major_tick_mark: val_attr(child(axis, "majorTickMark")).map(str::to_owned),
        minor_tick_mark: val_attr(child(axis, "minorTickMark")).map(str::to_owned),
        tick_label_position: val_attr(child(axis, "tickLblPos")).map(str::to_owned),
        hidden: val_attr(child(axis, "delete")) == Some("1"),
        major_gridlines: child(axis, "majorGridlines").is_some(),
        minor_gridlines: child(axis, "minorGridlines").is_some(),
        major_gridline_line: parse_line(
            child(axis, "majorGridlines").and_then(|gridlines| child(gridlines, "spPr")),
        ),
        minor_gridline_line: parse_line(
            child(axis, "minorGridlines").and_then(|gridlines| child(gridlines, "spPr")),
        ),
        text: parse_text_properties(child(axis, "txPr")),
        line: parse_line(child(axis, "spPr")),
    }
}

/// What the numbers of an axis are shown in, and its name.
fn parse_display_unit<E: ChartXml>(units: &E) -> Option<(f64, String)> {
    let (unit, name) = match val_attr(child(units, "builtInUnit")) {
        Some("hundreds") => (1e2, "Hundreds"),
        Some("thousands") => (1e3, "Thousands"),
        Some("tenThousands") => (1e4, "x 10000"),
        Some("hundredThousands") => (1e5, "x 100000"),
        Some("millions") => (1e6, "Millions"),
        Some("tenMillions") => (1e7, "x 10000000"),
        Some("hundredMillions") => (1e8, "x 100000000"),
        Some("billions") => (1e9, "Billions"),
        Some("trillions") => (1e12, "Trillions"),
        _ => {
            let unit = parse_number(val_attr(child(units, "custUnit")));
            return unit
                .filter(|unit| *unit > 0.0)
                .map(|unit| (unit, format!("x {unit}")));
        }
    };
    Some((unit, name.to_owned()))
}

/// The fill declared directly on a `c:spPr`, ignoring the one its `a:ln` carries.
/// A fill whose colours do not all resolve is `Unsupported`, never absent.
fn parse_fill<E: ChartXml>(properties: Option<&E>) -> Option<ChartFill> {
    let properties = properties?;
    if child(properties, "noFill").is_some() {
        return Some(ChartFill::None);
    }
    if let Some(solid) = child(properties, "solidFill") {
        return Some(
            solid_color(solid).map_or(ChartFill::Unsupported, |color| ChartFill::Solid { color }),
        );
    }
    if let Some(gradient) = child(properties, "gradFill") {
        let colors: Option<Vec<String>> = child(gradient, "gsLst")
            .into_iter()
            .flat_map(|stops| children(stops, "gs"))
            .take(MAX_GRADIENT_STOPS)
            .map(solid_color)
            .collect();
        return Some(match colors {
            Some(colors) if !colors.is_empty() => ChartFill::Gradient { colors },
            _ => ChartFill::Unsupported,
        });
    }
    if let Some(pattern) = child(properties, "pattFill") {
        return Some(ChartFill::Pattern {
            foreground: child(pattern, "fgClr").and_then(solid_color),
            background: child(pattern, "bgClr").and_then(solid_color),
        });
    }
    ["blipFill", "grpFill"]
        .iter()
        .any(|fill| child(properties, fill).is_some())
        .then_some(ChartFill::Unsupported)
}

/// Stops read from one `a:gsLst`; the schema allows at most ten.
const MAX_GRADIENT_STOPS: usize = 10;

/// The colour in `fill`, with the opacity that not every host reads.
fn solid_color<E: ChartXml>(fill: &E) -> Option<String> {
    let color = fill.solid_fill_hex()?;
    let alpha = fill
        .child_elements()
        .find_map(|color| parse_number(val_attr(child(color, "alpha"))));
    Some(match alpha {
        Some(alpha) if alpha < 100_000.0 && color.len() == 7 => {
            format!("{color}{:02X}", (alpha * 255.0 / 100_000.0).round() as u8)
        }
        _ => color,
    })
}

fn parse_line<E: ChartXml>(properties: Option<&E>) -> Option<ChartLine> {
    let line = child(properties?, "ln")?;
    Some(ChartLine {
        none: child(line, "noFill").is_some(),
        color: child(line, "solidFill").and_then(solid_color),
        width_emu: parse_number(line.attribute(None, "w")),
        dash: val_attr(child(line, "prstDash"))
            .filter(|dash| *dash != "solid")
            .map(str::to_owned),
    })
}

fn parse_axes<E: ChartXml>(plot_area: &E, first_series: Option<&ChartSeries>) -> Option<ChartAxes> {
    let category = child(plot_area, "catAx")
        .or_else(|| child(plot_area, "dateAx"))
        .map(parse_axis);
    let value = child(plot_area, "valAx").map(parse_axis);
    let mut category = category;
    if let (Some(axis), Some(series)) = (&mut category, first_series)
        && !series.categories.is_empty()
    {
        axis.labels = Some(series.categories.clone());
    }
    (category.is_some() || value.is_some()).then_some(ChartAxes { category, value })
}

fn plot_type_for<E: ChartXml>(chart: &E) -> Option<String> {
    let local = chart.local_name().replace("3DChart", "Chart");
    let value = match local.as_str() {
        "barChart" => {
            if val_attr(child(chart, "barDir")) == Some("bar") {
                "bar"
            } else {
                "column"
            }
        }
        "lineChart" => "line",
        "pieChart" => "pie",
        "doughnutChart" => "doughnut",
        "areaChart" => "area",
        "scatterChart" => "scatter",
        "radarChart" => "radar",
        "stockChart" => "stock",
        "bubbleChart" => "bubble",
        "ofPieChart" => "ofPie",
        "surfaceChart" => "surface",
        _ => return None,
    };
    Some(value.to_owned())
}

fn parse_grouping<E: ChartXml>(chart: &E) -> Option<String> {
    match val_attr(child(chart, "grouping")) {
        Some(value @ ("stacked" | "percentStacked" | "clustered" | "standard")) => {
            Some(value.to_owned())
        }
        _ => None,
    }
}

fn parse_plot_group<E: ChartXml>(chart: &E, budget: &mut Budget) -> ChartPlotGroup {
    let grouping = parse_grouping(chart);
    let axis_ids = children(chart, "axId")
        .filter_map(|axis| {
            val_attr(Some(axis))
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        })
        .take(MAX_AXIS_IDS)
        .collect::<Vec<_>>();
    let mut series = parse_series(chart, grouping.as_deref(), &axis_ids, budget);
    // The viewer for presentations adds values to a series that says nothing about labels, if another one has them.
    if child(chart, "dLbls").is_none() && shows_data_labels(chart) {
        for series in &mut series {
            series.data_labels.get_or_insert_default();
        }
    }
    let bars = child(chart, "upDownBars");
    if let Some(first) = series.first_mut() {
        let bar = |name: &str, fill: &str| {
            let bar = child(bars?, name)?;
            let fill = explicit_fill(bar, false).unwrap_or_else(|| fill.to_owned());
            Some((fill, line_or_black(bar)))
        };
        let paint = Paint {
            up: bar("upBars", "#FFFFFF"),
            down: bar("downBars", "#3F3F3F"),
            high_low: child(chart, "hiLowLines").map(line_or_black),
            drop: child(chart, "dropLines").map(line_or_black),
            joined: child(chart, "serLines").map(line_or_black),
            ..Paint::read(&first.color)
        };
        first.color = paint.write();
    }
    ChartPlotGroup {
        chart_type: plot_type_for(chart),
        grouping: grouping.clone(),
        overlap: parse_number(val_attr(child(chart, "overlap"))),
        gap_width: parse_number(val_attr(child(bars.unwrap_or(chart), "gapWidth"))),
        series,
        axis_ids,
        vary_colors: varies_by_point(chart),
        first_slice_angle: parse_number(val_attr(child(chart, "firstSliceAng"))),
        hole_size: parse_number(val_attr(child(chart, "holeSize"))),
        show_data_labels: shows_data_labels(chart),
        scatter_style: val_attr(child(chart, "scatterStyle"))
            .filter(|style| {
                matches!(
                    *style,
                    "none" | "line" | "lineMarker" | "marker" | "smooth" | "smoothMarker"
                )
            })
            .map(str::to_owned),
        radar_style: val_attr(child(chart, "radarStyle"))
            .filter(|style| matches!(*style, "standard" | "marker" | "filled"))
            .map(str::to_owned),
        bubble_scale: parse_number(val_attr(child(chart, "bubbleScale"))),
        size_represents: val_attr(child(chart, "sizeRepresents"))
            .filter(|value| matches!(*value, "area" | "w"))
            .map(str::to_owned),
        wireframe: flag(chart, "wireframe"),
        hi_low_lines: child(chart, "hiLowLines").is_some(),
        up_down_bars: child(chart, "upDownBars").is_some(),
        marker: flag(chart, "marker"),
        data_labels: parse_data_labels(child(chart, "dLbls"), budget),
    }
}

fn parse_data_table<E: ChartXml>(table: &E) -> DataTable {
    let shown = |name: &str| {
        child(table, name).is_some_and(|set| !matches!(val_attr(Some(set)), Some("0" | "false")))
    };
    let line = parse_line(child(table, "spPr")).unwrap_or_default();
    DataTable {
        across: shown("showHorzBorder"),
        upright: shown("showVertBorder"),
        outline: shown("showOutline"),
        keys: shown("showKeys"),
        line: ChartLine {
            color: line.color.or_else(|| Some(CHART_AXIS_COLOR.to_owned())),
            ..line
        },
        text: parse_text_properties(child(table, "txPr")).unwrap_or_default(),
    }
}

/// The line that `element` asks for, or the thin black one that Excel draws.
fn line_or_black<E: ChartXml>(element: &E) -> ChartLine {
    let own = parse_line(child(element, "spPr")).unwrap_or_default();
    ChartLine {
        color: own.color.or_else(|| Some("#000000".to_owned())),
        ..own
    }
}

/// `c:dLbls` may sit on the plot group, on a series, or on both, and either
/// placement can switch the labels back off with `c:delete`.
fn shows_data_labels<E: ChartXml>(chart: &E) -> bool {
    data_labels_visible(child(chart, "dLbls"))
        || children(chart, "ser")
            .take(MAX_CHART_SERIES)
            .any(|series| data_labels_visible(child(series, "dLbls")))
}

fn data_labels_visible<E: ChartXml>(labels: Option<&E>) -> bool {
    labels.is_some_and(|labels| val_attr(child(labels, "delete")) != Some("1"))
}

fn nonempty_trimmed(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

/// Decode the ST_Xstring escapes a `c:v` holds: `_xHHHH_` is the character with
/// that code, and `_x005F_` escapes the underscore of a literal one.
fn decode_xstring(source: &str) -> String {
    if !source.contains("_x") && !source.contains("_X") {
        return source.to_owned();
    }
    let bytes = source.as_bytes();
    let mut out = String::with_capacity(source.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'_'
            && matches!(bytes.get(index + 1), Some(b'x' | b'X'))
            && bytes.get(index + 6) == Some(&b'_')
            && bytes
                .get(index + 2..index + 6)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
            && let Some(decoded) = u32::from_str_radix(&source[index + 2..index + 6], 16)
                .ok()
                .and_then(char::from_u32)
        {
            out.push(decoded);
            index += 7;
            continue;
        }
        let ch = source[index..].chars().next().unwrap_or('\u{0}');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}
