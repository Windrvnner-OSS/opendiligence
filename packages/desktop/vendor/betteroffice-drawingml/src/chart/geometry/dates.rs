//! An axis along dates: each category stands at its date, and the labels are at equal steps of days, months or years.

use super::super::model::{DateSteps, DateUnit};
use super::*;

pub(super) struct DateAxis<'a> {
    steps: DateSteps,
    /// The day, month or year that it begins with.
    first: i64,
    /// How many of them it has.
    pub slots: usize,
    /// The one of each category.
    places: Vec<Option<i64>>,
    /// The categories that have one, from the earliest on.
    order: Vec<usize>,
    /// The number format of the labels.
    code: Option<&'a str>,
}

impl<'a> DateAxis<'a> {
    /// `families` share the axis.
    pub fn new(families: &[PlotFamily<'a>]) -> Option<Self> {
        let family = families.first()?;
        let series = family.series.first()?.series;
        let steps = Paint::read(series.color?).dates?;
        let number = |date: &f64| steps.unit.number(*date);
        let places: Vec<_> = series.x_values.iter().map(number).collect();
        let trends = families.iter().flat_map(|family| family.trends);
        let ends: Vec<i64> = trends
            .flat_map(|trend| trend.series.x_values)
            .filter_map(number)
            .chain(places.iter().flatten().copied())
            .collect();
        let range = family.category_axis.map(|axis| axis.range);
        let range = range.unwrap_or_default();
        let first = range.min.as_ref().and_then(number);
        let first = first.or_else(|| ends.iter().copied().min())?;
        let last = range.max.as_ref().and_then(number);
        let last = last.or_else(|| ends.iter().copied().max())?.max(first);
        let mut order: Vec<_> = (0..places.len())
            .filter(|index| places[*index].is_some())
            .collect();
        order.sort_by_key(|index| places[*index]);
        Some(Self {
            steps,
            first,
            slots: (last - first + 1) as usize,
            places,
            order,
            code: family.category_axis.and_then(|axis| axis.number_format),
        })
    }

    /// How many days, months or years after the first the category is.
    pub fn place(&self, index: usize) -> Option<i64> {
        Some((*self.places.get(index)?)? - self.first)
    }

    pub fn order(&self) -> &[usize] {
        &self.order
    }

    /// As `place`, for any date, which may be within a month or a year.
    pub fn along(&self, date: f64) -> Option<f64> {
        let unit = self.steps.unit;
        let own = unit.number(date)?;
        let (from, to) = (unit.date(own), unit.date(own + 1));
        Some((own - self.first) as f64 + (date - from) / (to - from))
    }

    /// The labels, each with its place: as close as they fit, or at the steps that the file asks for if those fit.
    pub fn labels<S: PlotSink + ?Sized>(
        &self,
        ops: &mut Emitter<'_, S>,
        family: PlotFamily<'_>,
        extent: f64,
    ) -> Vec<(i64, String)> {
        let style = &family.category_text();
        let base = self.steps.unit;
        let slot = extent / self.slots as f64;
        // In a bar chart, the labels are one above the other.
        let line = LABEL_LINE_EM * style.font.size_px * 0.8;
        let rounds = (0..4).flat_map(|zeros| [1, 2, 5].map(|step| step * 10_i64.pow(zeros)));
        let steps: Vec<(i64, DateUnit)> = match self.steps.step {
            Some((step, unit)) => (1..=1000).map(|times| (step * times, unit)).collect(),
            None => ([1, 2, 7, 14].map(|days| (days, DateUnit::Days)).into_iter())
                .chain([1, 2, 3, 6].map(|months| (months, DateUnit::Months)))
                .chain(rounds.map(|years| (years, DateUnit::Years)))
                .filter(|(_, unit)| *unit >= base)
                .collect(),
        };
        let mut labels = Vec::new();
        for (step, unit) in steps {
            if slot * step as f64 * unit.days() / base.days() < line {
                continue;
            }
            labels = (0..)
                .map(|index| base.later(self.first, index * step, unit) - self.first)
                .take_while(|place| *place < self.slots as i64)
                .map(|place| (place, self.label(place)))
                .collect::<Vec<_>>();
            let gaps = labels.windows(2).map(|pair| pair[1].0 - pair[0].0);
            let room = gaps.min().map_or(extent, |gap| gap as f64 * slot);
            let fits = |(_, label): &mut (i64, String)| {
                if family.transposed() {
                    return line <= room;
                }
                *label = broken(ops, label, room - LABELS_GAP, style);
                widest_line(ops, label, style) + LABELS_GAP <= room
            };
            if labels.iter_mut().all(fits) {
                return labels;
            }
        }
        labels.truncate(1);
        labels
    }

    fn label(&self, place: i64) -> String {
        let date = self.steps.unit.date(self.first + place);
        let text = self.code.and_then(|code| format_with_code(date, code));
        text.unwrap_or_else(|| format_number(date))
    }

    /// Where the lines of a series run: from and to the ends of the axis, if a point is beyond.
    pub fn cut(&self, points: &LinePoints, plot: PlotArea) -> LinePoints {
        let (left, right) = (plot.x, plot.x + plot.w);
        let point = |index: usize| Some((*points.get(index)?)?.1);
        let edge = |index: usize| {
            let (x, y) = point(index)?;
            if (left - 1e-6..=right + 1e-6).contains(&x) {
                return Some((x, y));
            }
            let end = if x < left { left } else { right };
            let beside = [index.checked_sub(1).and_then(point), point(index + 1)];
            let (to_x, to_y) = beside
                .into_iter()
                .flatten()
                .find(|(to, _)| (x < end) != (*to < end))?;
            Some((end, y + (to_y - y) * (end - x) / (to_x - x)))
        };
        let index = |at: usize| points[at].map_or(0, |(index, _)| index);
        (0..points.len())
            .map(|at| Some((index(at), edge(at)?)))
            .collect()
    }
}

pub(super) fn emit_date_labels<S: PlotSink + ?Sized>(
    ops: &mut Emitter<'_, S>,
    family: PlotFamily<'_>,
    dates: &DateAxis<'_>,
    plot: PlotArea,
) {
    if family.suppress_category_labels || axis_labels_hidden(family.category_axis) {
        return;
    }
    let style = &family.category_text();
    let beside = family.transposed();
    let turned = family.category_axis.is_some_and(|axis| axis.reversed) != beside;
    let labels = dates.labels(ops, family, if beside { plot.h } else { plot.w });
    for (place, label) in labels {
        let at = slot_middle(family, place as f64);
        let at = if turned { 1.0 - at } else { at };
        if beside {
            let baseline = baseline_centred(plot.y + plot.h * at, style);
            push_beside(ops, family, plot, &label, baseline, style);
            continue;
        }
        let room = 2.0 * widest_line(ops, &label, style);
        let lines = label.split('\n');
        let baseline = category_baseline(family, plot, style, lines.clone().count());
        for (line, text) in lines.enumerate() {
            push_text_aligned(
                ops,
                text,
                plot.x + plot.w * at - room / 2.0,
                baseline + style.font.size_px * LABEL_LINE_EM * line as f64,
                room,
                style,
                TextAnchor::Center,
            );
        }
    }
}
