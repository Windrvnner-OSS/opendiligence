//! The table with the values of all series below a chart.

use super::super::model::DataTable;
use super::*;

/// The space that a cell keeps from its text, on each side.
const CELL_PAD: f64 = 4.0;

pub(super) struct TableFit {
    table: DataTable,
    style: ResolvedText,
    /// The names of the series, on as many lines as they take.
    names: Vec<String>,
    pub(super) names_width: f64,
    row: f64,
    /// Bars that run across have the names of the categories beside them, so the table has them once more.
    headed: bool,
    /// Everything below what stands at the axis.
    pub(super) height: f64,
}

impl TableFit {
    /// The table of the chart, if it has one.
    pub(super) fn new<S: PlotSink + ?Sized>(
        ops: &mut Emitter<'_, S>,
        families: &[PlotFamily<'_>],
        width: f64,
    ) -> Option<Self> {
        let first = families.first()?;
        let color = first.series.first()?.series.color?;
        let table = Paint::read(color).table?;
        if !families
            .iter()
            .all(|family| has_axes(family.chart_type) && !family.measured_across())
        {
            return None;
        }
        let style = first.scoped(PlotTextStyle {
            font: table.text.font.as_deref(),
            size_pt: table.text.size_pt,
            bold: table.text.bold,
            color: table.text.color.as_deref(),
            ..PlotTextStyle::default()
        });
        let size = style.font.size_px;
        let key = if table.keys { size } else { 0.0 };
        let names: Vec<String> = families
            .iter()
            .flat_map(|family| family.series)
            .enumerate()
            .map(|(index, series)| {
                let own = series.series.name.map(str::to_owned);
                let name = own.unwrap_or_else(|| format!("Series {}", index + 1));
                broken(ops, &name, width / 4.0, &style)
            })
            .collect();
        let names_width = names
            .iter()
            .flat_map(|name| name.split('\n'))
            .map(|line| axis_text_width(line, &style, ops))
            .fold(0.0, f64::max)
            + key
            + 2.0 * CELL_PAD;
        let lines = names.iter().map(|name| name.split('\n').count()).max()?;
        let headed = first.transposed();
        let row = size * (LABEL_LINE_EM * lines as f64 + 0.5);
        Some(Self {
            height: size * 0.5 + row * (names.len() + usize::from(headed)) as f64,
            headed,
            table,
            style,
            names,
            names_width,
            row,
        })
    }

    pub(super) fn emit<S: PlotSink + ?Sized>(
        &self,
        ops: &mut Emitter<'_, S>,
        families: &[PlotFamily<'_>],
        plot: PlotArea,
    ) {
        let first = families[0];
        let count = first.count().max(1);
        let slot = plot.w / count as f64;
        let (axis, axis_style, lines) = if self.headed {
            let text = first.axis.map(|axis| axis.text).unwrap_or_default();
            (first.axis, first.scoped(text), 1)
        } else {
            let lines = LabelFit::new(ops, first, plot.w).lines + outer_levels(first).len();
            (first.category_axis, first.category_text(), lines)
        };
        let labels = (!axis_labels_hidden(axis)).then_some(&axis_style);
        let size = self.style.font.size_px;
        // Without the first line of what would stand below the names of the categories.
        let above = below_plot(plot, labels, lines, &self.style).1 - size * 0.5;
        let (head, top) = match self.headed {
            true => (above, above + self.row),
            false => (plot.y + plot.h, above),
        };
        let bottom = top + self.row * self.names.len() as f64;
        let (left, right) = (plot.x - self.names_width, plot.x + plot.w);

        let rows: Vec<_> = families
            .iter()
            .flat_map(|family| family.series)
            .enumerate()
            .map(|(index, series)| {
                let cells: Vec<String> = (0..count)
                    .map(|index| {
                        let Some(value) = series.data_value(index) else {
                            return String::new();
                        };
                        let code = series.series.value_format;
                        code.and_then(|code| format_with_code(value, code))
                            .unwrap_or_else(|| format_number(value))
                    })
                    .collect();
                (index, series, cells)
            })
            .collect();
        // Smaller, if the widest number has no room.
        let heads: Vec<String> = (0..count)
            .filter(|_| self.headed)
            .map(|index| category_label(first.series, index).replace('\n', " "))
            .collect();
        let widest = rows
            .iter()
            .flat_map(|(_, _, cells)| cells)
            .chain(&heads)
            .map(|cell| drawn_width(cell, &self.style, ops))
            .fold(0.0, f64::max);
        let mut style = self.style.clone();
        style.font.size_px *= ((slot - CELL_PAD) / widest).clamp(0.4, 1.0);

        let write = |ops: &mut Emitter<'_, S>, category: usize, cell: &str, middle: f64| {
            let place = match self.headed {
                true => category as i64,
                false => category_position(first, category, count),
            };
            push_text_aligned(
                ops,
                cell,
                plot.x + slot * place as f64,
                baseline_centred(middle, &style),
                slot,
                &style,
                TextAnchor::Center,
            );
        };
        for (category, name) in heads.iter().enumerate() {
            write(ops, category, name, top - self.row / 2.0);
        }
        for (index, series, cells) in &rows {
            let middle = top + self.row * (*index as f64 + 0.5);
            let name = &self.names[*index];
            let step = size * LABEL_LINE_EM;
            let up = step * (name.split('\n').count() - 1) as f64 / 2.0;
            let mut start = left + CELL_PAD;
            if self.table.keys {
                let color = series_color(Some(series.series), *index);
                let edge = size * 0.6;
                push_rect(ops, start, middle - edge / 2.0, edge, edge, &color);
                start += size;
            }
            for (line, text) in name.split('\n').enumerate() {
                push_text(
                    ops,
                    text,
                    start,
                    baseline_centred(middle - up + step * line as f64, &self.style),
                    plot.x - start,
                    &self.style,
                );
            }
            for (category, cell) in cells.iter().enumerate() {
                if ops.exhausted() {
                    return;
                }
                write(ops, category, cell, middle);
            }
        }

        let Some(stroke) = outline(self.table.line.clone()) else {
            return;
        };
        let mut line = |x1: f64, y1: f64, x2: f64, y2: f64| {
            push_line(ops, x1, y1, x2, y2, &stroke.color, stroke.width);
        };
        if self.table.outline {
            line(left, top, plot.x, top);
            line(left, top, left, bottom);
            line(left, bottom, right, bottom);
            line(plot.x, head, plot.x, top);
            line(right, head, right, bottom);
            if self.headed {
                line(plot.x, head, right, head);
            }
        }
        if self.table.across {
            line(plot.x, top, right, top);
            for index in 1..rows.len() {
                let y = top + self.row * index as f64;
                line(left, y, right, y);
            }
        }
        if self.table.upright {
            line(plot.x, top, plot.x, bottom);
            for index in 1..count {
                let x = plot.x + slot * index as f64;
                line(x, head, x, bottom);
            }
        }
    }
}
