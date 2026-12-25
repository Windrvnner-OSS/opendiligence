//! A worksheet frame's display list as a Vello scene: fills, patterns, gridlines and borders,
//! paths and cell text, each clipped as the list says. A command that can't be drawn is left out
//! and counted. After BetterOffice's native viewer (`xlsx_scene.rs`, Apache-2.0).

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;

use anyhow::Result;
use unicode_segmentation::UnicodeSegmentation;
use vello::Scene;
use vello::kurbo::{Affine, BezPath, Cap, Line, Rect, Shape, Stroke};
use vello::peniko::{Blob, Color, Extend, Fill, ImageAlphaType, ImageBrush, ImageData, ImageFormat, ImageQuality};
use xlsx_render::{Align, DisplayList, DrawCmd, GeometryPathCommand, NumberFormatLayout, PatternType, Rect as DisplayRect, RunUnderline, TextValign, border_dash};

use super::text::{FontChain, PX_PER_PT, PreparedText, SheetFonts, measure_text};
use crate::shared::{PageScene, Skipped, strict_color, with_clip_layers, with_dashes};

/// `ratio`: device pixels per px, which bordered lines snap to as Desktop's canvas snaps them. `objects` draws the other
/// objects of the sheet that a chart lies over and tells if the chart is to be drawn. Last, it draws the rest of them.
/// `broken`: the texts of turned cells that break into lines.
pub fn translate_sheet(display_list: &DisplayList, ratio: f32, fonts: &SheetFonts, grid_lines: bool, broken: &HashSet<String>, mut objects: impl FnMut(Option<usize>, &mut Scene, &mut Skipped) -> bool) -> Result<PageScene> {
    let width = frame_dimension(display_list.width, "width")?;
    let height = frame_dimension(display_list.height, "height")?;
    let mut scene = Scene::new();
    scene.fill(Fill::NonZero, Affine::IDENTITY, Color::WHITE, None, &Rect::new(0.0, 0.0, width, height));
    let mut skipped = Skipped::default();
    let mut tiles = PatternTiles::default();
    let mut draw = |scene: &mut Scene, skipped: &mut Skipped, commands: &[DrawCmd]| {
        for command in commands {
            if let Err(reason) = translate_command(scene, command, &mut tiles, ratio, fonts, broken) {
                skipped.record(command_kind(command), reason);
            }
        }
    };
    let commands = &display_list.commands;
    let grid = grid_lines_of(commands);
    // The first command is the paper.
    draw(&mut scene, &mut skipped, &commands[..1]);
    if grid_lines {
        draw(&mut scene, &mut skipped, &without_run_over(&commands[grid.clone()], &commands[grid.end..], fonts));
    }
    draw(&mut scene, &mut skipped, &commands[1..grid.start]);
    let mut next = grid.end;
    for (place, chart) in charts(display_list) {
        draw(&mut scene, &mut skipped, &commands[next..chart.start]);
        next = chart.end;
        if objects(Some(place), &mut scene, &mut skipped) {
            draw(&mut scene, &mut skipped, &commands[chart]);
        }
    }
    draw(&mut scene, &mut skipped, &commands[next..]);
    objects(None, &mut scene, &mut skipped);
    Ok(PageScene { scene, width, height, skipped })
}

/// The commands of the grid lines. BetterOffice puts them over the colours of the cells, which cover them in Excel. They
/// share one colour, which no border does.
fn grid_lines_of(commands: &[DrawCmd]) -> Range<usize> {
    let color = |command: &DrawCmd| match command {
        DrawCmd::Line { color, .. } if &**color == "#d4d4d4" => Some(color.clone()),
        _ => None,
    };
    let start = commands.iter().position(|command| matches!(command, DrawCmd::Line { .. })).unwrap_or(commands.len());
    let Some(grid) = commands.get(start).and_then(color) else { return start..start };
    let lines = commands[start..].iter().take_while(|command| color(command).is_some_and(|color| Arc::ptr_eq(&color, &grid)));
    start..start + lines.count()
}

/// The grid lines without the parts between cells that a text runs over.
fn without_run_over(grid: &[DrawCmd], commands: &[DrawCmd], fonts: &SheetFonts) -> Vec<DrawCmd> {
    let texts = commands.iter().filter_map(|command| match command {
        DrawCmd::Text { x, text, font_size, align, bold, italic, font_family, clip, wrap: None, rotation_box: None, chart: false, .. } => {
            let chain = fonts.chain(font_family.as_deref(), *bold, *italic, false, text);
            let width = measure_text(&chain, fonts, text, *font_size);
            let left = x - width * before(*align);
            Some((left.max(clip.x)..(left + width).min(clip.x + clip.w), clip.y..clip.y + clip.h))
        }
        _ => None,
    });
    // From the top down, as the commands are.
    let texts: Vec<_> = texts.collect();
    let part = |line: &DrawCmd, from: f32, to: f32| {
        let mut line = line.clone();
        if let DrawCmd::Line { y1, y2, .. } = &mut line {
            (*y1, *y2) = (from, to);
        }
        (from < to).then_some(line)
    };
    let mut lines = Vec::new();
    for line in grid {
        match line {
            DrawCmd::Line { x1, y1, x2, y2, .. } if x1 == x2 => {
                let mut from = *y1;
                for (_, rows) in texts.iter().filter(|(columns, rows)| columns.start < *x1 && *x1 < columns.end && rows.start < *y2) {
                    lines.extend(part(line, from, rows.start));
                    from = from.max(rows.end);
                }
                lines.extend(part(line, from, *y2));
            }
            _ => lines.push(line.clone()),
        }
    }
    lines
}

/// The place of each chart among the objects and charts of the sheet, with its commands. They follow those of the cells.
fn charts(display_list: &DisplayList) -> Vec<(usize, Range<usize>)> {
    let commands = &display_list.commands;
    // The edges of frozen panes come last.
    let edge = |command: &DrawCmd| matches!(command, DrawCmd::Line { clip: None, .. });
    let mut end = commands.iter().rposition(|command| !edge(command)).map_or(0, |last| last + 1);
    let charts = display_list.charts.iter().rev().filter_map(|chart| {
        let area = chart.clip;
        let of_chart = |command: &DrawCmd| match command {
            DrawCmd::PatternFill { clip, .. } | DrawCmd::FillRect { clip, .. } | DrawCmd::Line { clip, .. } | DrawCmd::Path { clip, .. } => *clip == Some(area),
            DrawCmd::Text { clip, chart, .. } => *chart && (area.x..area.x + area.w).contains(&clip.x) && (area.y..area.y + area.h).contains(&clip.y),
        };
        let start = commands[..end].iter().rposition(|command| !of_chart(command)).map_or(0, |last| last + 1);
        let commands = start..std::mem::replace(&mut end, start);
        Some((chart.id.rsplit_once('#')?.1.parse().ok()?, commands))
    });
    let mut charts: Vec<_> = charts.collect();
    charts.reverse();
    charts
}

/// One 8x8 tile per pattern and color pair, shared by every cell that uses it.
#[derive(Default)]
struct PatternTiles(HashMap<(PatternType, Arc<str>, Arc<str>), ImageData>);

impl PatternTiles {
    fn tile(
        &mut self,
        pattern: PatternType,
        fg: &Arc<str>,
        bg: &Arc<str>,
    ) -> Result<ImageData, String> {
        let key = (pattern, fg.clone(), bg.clone());
        if let Some(tile) = self.0.get(&key) {
            return Ok(tile.clone());
        }
        let fg = strict_color(fg)?.to_rgba8();
        let bg = strict_color(bg)?.to_rgba8();
        let mut pixels = Vec::with_capacity(8 * 8 * 4);
        for row in pattern.mask() {
            for x in 0..8 {
                let color = if row & (1 << x) != 0 { fg } else { bg };
                pixels.extend([color.r, color.g, color.b, color.a]);
            }
        }
        let tile = ImageData {
            data: Blob::from(pixels),
            format: ImageFormat::Rgba8,
            alpha_type: ImageAlphaType::Alpha,
            width: 8,
            height: 8,
        };
        self.0.insert(key, tile.clone());
        Ok(tile)
    }
}

fn translate_command(
    scene: &mut Scene,
    command: &DrawCmd,
    tiles: &mut PatternTiles,
    ratio: f32,
    fonts: &SheetFonts,
    broken: &HashSet<String>,
) -> Result<(), String> {
    match command {
        DrawCmd::PatternFill {
            x,
            y,
            w,
            h,
            pattern,
            fg,
            bg,
            origin_x,
            origin_y,
            clip,
        } => {
            let mut rect = rectangle(*x, *y, *w, *h, "pattern fill")?;
            if clip.is_none() {
                rect = on_pixels(rect, ratio);
            }
            let origin = Affine::translate((
                f64::from(finite(*origin_x, "pattern origin x")?),
                f64::from(finite(*origin_y, "pattern origin y")?),
            ));
            let brush = ImageBrush::new(tiles.tile(*pattern, fg, bg)?)
                .with_extend(Extend::Repeat)
                .with_quality(ImageQuality::Low);
            paint_clipped(scene, clip.as_ref(), rect, |scene| {
                scene.fill(Fill::NonZero, Affine::IDENTITY, &brush, Some(origin), &rect);
            })
        }
        DrawCmd::FillRect {
            x,
            y,
            w,
            h,
            color,
            clip,
        } => {
            let rect = rectangle(*x, *y, *w, *h, "fill rectangle")?;
            let color = strict_color(color)?;
            let drawn = match clip {
                Some(clip) => {
                    let Some(clip_rect) = clip_rectangle(*clip)? else {
                        return Ok(());
                    };
                    let clipped = rect.intersect(clip_rect);
                    if clipped.width() <= 0.0 || clipped.height() <= 0.0 {
                        return Ok(());
                    }
                    clipped
                }
                None => on_pixels(rect, ratio),
            };
            scene.fill(Fill::NonZero, Affine::IDENTITY, color, None, &drawn);
            Ok(())
        }
        DrawCmd::Line {
            x1,
            y1,
            x2,
            y2,
            width,
            color,
            style,
            rail,
            clip,
        } => {
            let line =
                PreparedLine::new(*x1, *y1, *x2, *y2, *width, color, style.as_deref(), *rail)?.snapped(ratio);
            paint_clipped(scene, clip.as_ref(), line.bounds(), |scene| line.paint(scene))
        }
        DrawCmd::Path {
            commands,
            fill,
            stroke,
            clip,
        } => {
            let path = build_path(commands)?;
            let fill = strict_color(fill)?;
            let stroke = stroke
                .as_ref()
                .map(|stroke| -> Result<_, String> {
                    Ok((
                        Stroke::new(nonnegative(stroke.width, "path stroke width")?),
                        strict_color(&stroke.color)?,
                    ))
                })
                .transpose()?;
            let edge = 1.0 + stroke.as_ref().map_or(0.0, |(stroke, _)| stroke.width);
            paint_clipped(scene, clip.as_ref(), path.bounding_box().inflate(edge, edge), |scene| {
                scene.fill(Fill::NonZero, Affine::IDENTITY, fill, None, &path);
                if let Some((stroke, color)) = &stroke {
                    scene.stroke(stroke, Affine::IDENTITY, *color, None, &path);
                }
            })
        }
        DrawCmd::Text {
            x,
            y,
            text,
            font_size,
            color,
            clip,
            align,
            bold,
            italic,
            underline,
            underline_style,
            strike,
            highlight,
            dashed_underline,
            font_family,
            number_format,
            ghost: _,
            chart: _,
            rotation_deg,
            rotation_box,
            rotation_valign,
            stacked,
            wrap,
        } => {
            let chain = fonts.chain(font_family.as_deref(), *bold, *italic, number_format.is_some(), text);
            if chain.is_empty() {
                return Err("no face draws the cell's family".to_owned());
            }
            let prepare = |x: f32, y: f32, text: &str, align: Align| {
                PreparedText::new(
                    &chain,
                    fonts,
                    x,
                    y,
                    text,
                    *font_size,
                    color,
                    align,
                    *underline,
                    matches!(underline_style, Some(RunUnderline::Double | RunUnderline::DoubleAccounting)),
                    *strike,
                    highlight.as_deref(),
                    *dashed_underline,
                )
            };
            let area = rotation_box.unwrap_or(*clip);
            let valign = rotation_valign.unwrap_or(TextValign::Bottom);
            let turned = rotation_deg.map(|degrees| {
                let breaks = broken.contains(&**text);
                Turned::new(&chain, fonts, text, *font_size, number_format.as_ref(), breaks, degrees, area, *clip, *align, valign)
            });
            let runs = if let Some(turned) = &turned {
                turned.pieces.iter().map(|(text, x, y)| prepare(*x, *y, text, Align::Left)).collect::<Result<Vec<_>, _>>()?
            } else if *stacked {
                // One letter per line, each as high as in BetterOffice's own painters.
                let letters: Vec<_> = text.graphemes(true).collect();
                let line = font_size * PX_PER_PT * 1.2;
                let top = area.y + (area.h - letters.len() as f32 * line) * above(valign);
                let x = area.x + area.w * before(*align);
                let baseline = |i: usize| top + i as f32 * line + font_size * PX_PER_PT * 0.8;
                letters.into_iter().enumerate().map(|(i, letter)| prepare(x, baseline(i), letter, *align)).collect::<Result<Vec<_>, _>>()?
            } else if let Some(layout) = number_format {
                let mut runs = Vec::new();
                xlsx_render::paint_number_format(
                    text,
                    layout,
                    *align,
                    |literal| measure_text(&chain, fonts, literal, *font_size),
                    |literal, x| runs.push(prepare(x, *y, literal, Align::Left)),
                );
                runs.into_iter().collect::<Result<Vec<_>, _>>()?
            } else if let Some(wrap) = wrap {
                let ranges = fonts.wrap_lines(&chain, text, *font_size, wrap.width);
                ranges
                    .iter()
                    .enumerate()
                    .map(|(index, &(start, end))| {
                        let y = xlsx_render::wrap::wrapped_line_y(*y, index, ranges.len(), wrap);
                        prepare(*x, y, &text[start..end], *align)
                    })
                    .collect::<Result<Vec<_>, _>>()?
            } else {
                vec![prepare(*x, *y, text, *align)?]
            };
            let Some(clip_rect) = clip_rectangle(turned.as_ref().map_or(*clip, |turned| turned.clip))? else {
                return Ok(());
            };
            let paint_runs = |scene: &mut Scene| {
                for run in &runs {
                    run.paint(scene);
                }
                Ok(())
            };
            if let Some(turned) = turned {
                let mut straight = Scene::new();
                paint_runs(&mut straight)?;
                return with_clip_layers(scene, &[(Affine::IDENTITY, clip_rect)], |scene| {
                    scene.append(&straight, Some(turned.turn));
                    Ok(())
                });
            }
            if runs.iter().all(|run| run.fits_inside(clip_rect)) {
                paint_runs(scene)
            } else {
                with_clip_layers(scene, &[(Affine::IDENTITY, clip_rect)], paint_runs)
            }
        }
    }
}

/// The colour of a cell on whole device pixels, so that nothing shows between it and the next one.
fn on_pixels(cell: Rect, ratio: f32) -> Rect {
    let edge = |v: f64| (v * f64::from(ratio)).round() / f64::from(ratio);
    Rect::new(edge(cell.x0), edge(cell.y0), edge(cell.x1), edge(cell.y1))
}

/// Text at an angle, which lies as in BetterOffice's own painters.
struct Turned {
    /// Its parts with their place around the middle of the text before the turn.
    pieces: Vec<(String, f32, f32)>,
    turn: Affine,
    /// The part of the sheet that it can cover.
    clip: DisplayRect,
}

impl Turned {
    #[allow(clippy::too_many_arguments)]
    fn new(
        chain: &FontChain,
        fonts: &SheetFonts,
        text: &str,
        font_size: f32,
        number_format: Option<&NumberFormatLayout>,
        breaks: bool,
        degrees: f32,
        area: DisplayRect,
        mut clip: DisplayRect,
        align: Align,
        valign: TextValign,
    ) -> Self {
        let measure = |text: &str| measure_text(chain, fonts, text, font_size);
        let mut lines = vec![(0, text.len())];
        let mut pieces = Vec::new();
        if let Some(layout) = number_format {
            xlsx_render::paint_number_format(text, layout, align, measure, |literal, x| pieces.push((literal.to_owned(), x, 0.0)));
        } else {
            if breaks {
                let length = xlsx_render::rotated_available_length(area.w, area.h, degrees, font_size);
                lines = fonts.wrap_lines(chain, text, font_size, length).to_vec();
            }
            // Text that reads upwards starts at the bottom of the cell, and lines of it line up there.
            let start = if degrees > 0.0 { 1.0 - above(valign) } else { above(valign) };
            let line = |(i, &(from, to)): (usize, &(usize, usize))| (text[from..to].to_owned(), -measure(&text[from..to]) * start, i as f32);
            pieces.extend(lines.iter().enumerate().map(line));
        }
        let left = pieces.iter().map(|(_, x, _)| *x).fold(f32::INFINITY, f32::min);
        let right = pieces.iter().map(|(text, x, _)| x + measure(text)).fold(f32::NEG_INFINITY, f32::max);
        let (ascent, descent) = chain.extent(font_size);
        let (width, height) = ((right - left).max(0.0), (ascent + descent) * lines.len() as f32);
        for (_, x, y) in &mut pieces {
            (*x, *y) = (*x - left - width / 2.0, *y * (ascent + descent) + ascent - height / 2.0);
        }
        let (sin, cos) = degrees.to_radians().sin_cos();
        let covers = [(width * cos).abs() + (height * sin).abs(), (width * sin).abs() + (height * cos).abs()];
        // A slanted heading that is wider than its column starts there and runs on over the next ones.
        let more = covers[0] - area.w;
        let mut before = before(align);
        if more > 0.0 && degrees.abs() < 90.0 {
            before = if degrees > 0.0 { 0.0 } else { 1.0 };
            clip.x -= more * before;
            clip.w += more;
        }
        let x = area.x + (area.w - covers[0]) * before + covers[0] / 2.0;
        let y = area.y + (area.h - covers[1]) * above(valign) + covers[1] / 2.0;
        let turn = Affine::rotate(f64::from(-degrees).to_radians()).then_translate((f64::from(x), f64::from(y)).into());
        Self { pieces, turn, clip }
    }
}

/// How much of the width that text leaves in a cell is to the left of it.
fn before(align: Align) -> f32 {
    match align {
        Align::Left => 0.0,
        Align::Center => 0.5,
        Align::Right => 1.0,
    }
}

/// How much of the height that text leaves in a cell is above it.
fn above(valign: TextValign) -> f32 {
    match valign {
        TextValign::Top => 0.0,
        TextValign::Center => 0.5,
        TextValign::Bottom => 1.0,
    }
}

/// Paints something that covers `bounds`, inside `clip`. Vello has room for about 1,000 layers the size of a chart and
/// draws nothing at all when a frame needs more, so a layer is only opened where `clip` cuts something off, and no larger.
fn paint_clipped(
    scene: &mut Scene,
    clip: Option<&DisplayRect>,
    bounds: Rect,
    paint: impl FnOnce(&mut Scene),
) -> Result<(), String> {
    let Some(clip) = clip else {
        paint(scene);
        return Ok(());
    };
    let Some(clip) = clip_rectangle(*clip)? else {
        return Ok(());
    };
    let visible = bounds.intersect(clip);
    if visible == bounds {
        paint(scene);
        return Ok(());
    }
    if visible.width() <= 0.0 || visible.height() <= 0.0 {
        return Ok(());
    }
    with_clip_layers(scene, &[(Affine::IDENTITY, visible)], |scene| {
        paint(scene);
        Ok(())
    })
}

struct PreparedLine {
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    width: f32,
    /// The width it strokes at: `width`, or a bordered line's snapped to whole device pixels.
    stroke: f32,
    color: Color,
    style: Option<String>,
    rail: Option<f32>,
}

impl PreparedLine {
    #[allow(clippy::too_many_arguments)]
    fn new(
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
        width: f32,
        color: &str,
        style: Option<&str>,
        rail: Option<f32>,
    ) -> Result<Self, String> {
        if !matches!(style, None | Some("solid" | "double"))
            && border_dash(style.unwrap_or_default()).is_empty()
        {
            return Err(format!(
                "line style {} is not translated",
                style.unwrap_or_default()
            ));
        }
        Ok(Self {
            x1: finite(x1, "line x1")?,
            y1: finite(y1, "line y1")?,
            x2: finite(x2, "line x2")?,
            y2: finite(y2, "line y2")?,
            width: nonnegative_f32(width, "line width")?,
            stroke: nonnegative_f32(width, "line width")?,
            color: strict_color(color)?,
            style: style.map(str::to_owned),
            rail: rail
                .map(|rail| nonnegative_f32(rail, "line rail"))
                .transpose()?,
        })
    }

    /// The line on the device pixel grid at `ratio`, as `canvas2d.ts` `paintLine` puts a bordered
    /// one: an odd device width centred on a pixel, its ends on pixel edges, and a dashed or solid
    /// border a whole number of device pixels wide. Gridlines and old-style doubles stay put.
    fn snapped(mut self, ratio: f32) -> Self {
        let Some(style) = self.style.as_deref() else { return self };
        let device = (self.width * ratio).round().max(1.0);
        if style == "double" && self.rail.is_none() {
            return self;
        }
        let centre = |v: f32| ((v * ratio).floor() + (device % 2.0) / 2.0) / ratio;
        let edge = |v: f32| (v * ratio).round() / ratio;
        if self.y1 == self.y2 {
            (self.y1, self.y2, self.x1, self.x2) = (centre(self.y1), centre(self.y1), edge(self.x1), edge(self.x2));
        } else if self.x1 == self.x2 {
            (self.x1, self.x2, self.y1, self.y2) = (centre(self.x1), centre(self.x1), edge(self.y1), edge(self.y2));
        }
        if style != "double" {
            self.stroke = device / ratio;
        }
        self
    }

    fn bounds(&self) -> Rect {
        let ends = Rect::new(f64::from(self.x1), f64::from(self.y1), f64::from(self.x2), f64::from(self.y2)).abs();
        let edge = 1.0 + 2.0 * f64::from(self.width.max(self.stroke));
        ends.inflate(edge, edge)
    }

    fn paint(&self, scene: &mut Scene) {
        match self.style.as_deref() {
            Some("double") => {
                let (offset, width) = match self.rail {
                    Some(rail) => ((self.width - rail) / 2.0, rail),
                    None => ((self.width * 0.8).max(0.8), (self.width * 0.6).max(0.5)),
                };
                let (dx, dy) = if (self.y1 - self.y2).abs() <= (self.x1 - self.x2).abs() {
                    (0.0, offset)
                } else {
                    (offset, 0.0)
                };
                for sign in [-1.0_f32, 1.0] {
                    stroke_segment(
                        scene,
                        self.x1 + sign * dx,
                        self.y1 + sign * dy,
                        self.x2 + sign * dx,
                        self.y2 + sign * dy,
                        Stroke::new(f64::from(width)),
                        self.color,
                    );
                }
            }
            Some(style) if !border_dash(style).is_empty() => {
                let scale = if style.starts_with("medium") { self.width / 2.0 } else { self.width };
                let stroke = with_dashes(
                    Stroke::new(f64::from(self.stroke)),
                    border_dash(style).iter().map(|run| f64::from(run * scale)),
                );
                stroke_segment(scene, self.x1, self.y1, self.x2, self.y2, stroke, self.color);
            }
            None | Some("solid") => {
                let stroke = Stroke::new(f64::from(self.stroke));
                stroke_segment(scene, self.x1, self.y1, self.x2, self.y2, stroke, self.color);
            }
            Some(_) => unreachable!(),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn stroke_segment(
    scene: &mut Scene,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    stroke: Stroke,
    color: Color,
) {
    // Canvas lines end square at their ends (`lineCap = "butt"`), not round past them.
    scene.stroke(
        &stroke.with_caps(Cap::Butt),
        Affine::IDENTITY,
        color,
        None,
        &Line::new(
            (f64::from(x1), f64::from(y1)),
            (f64::from(x2), f64::from(y2)),
        ),
    );
}

fn build_path(commands: &[GeometryPathCommand]) -> Result<BezPath, String> {
    if commands.is_empty() {
        return Err("path has no drawable commands".to_owned());
    }
    let mut path = BezPath::new();
    for command in commands {
        match command {
            GeometryPathCommand::Move { x, y } => {
                path.move_to((path_coord(*x)?, path_coord(*y)?));
            }
            GeometryPathCommand::Line { x, y } => {
                path.line_to((path_coord(*x)?, path_coord(*y)?));
            }
            GeometryPathCommand::Quad { cpx, cpy, x, y } => {
                path.quad_to(
                    (path_coord(*cpx)?, path_coord(*cpy)?),
                    (path_coord(*x)?, path_coord(*y)?),
                );
            }
            GeometryPathCommand::Cubic {
                cp1x,
                cp1y,
                cp2x,
                cp2y,
                x,
                y,
            } => {
                path.curve_to(
                    (path_coord(*cp1x)?, path_coord(*cp1y)?),
                    (path_coord(*cp2x)?, path_coord(*cp2y)?),
                    (path_coord(*x)?, path_coord(*y)?),
                );
            }
            GeometryPathCommand::Close => path.close_path(),
        }
    }
    Ok(path)
}

fn path_coord(value: f64) -> Result<f64, String> {
    let value = value as f32;
    finite(value, "path coordinate").map(f64::from)
}

fn rectangle(x: f32, y: f32, w: f32, h: f32, name: &str) -> Result<Rect, String> {
    let (x, y) = (finite(x, name)?, finite(y, name)?);
    let (right, bottom) = (finite(x + positive_f32(w, name)?, name)?, finite(y + positive_f32(h, name)?, name)?);
    Ok(Rect::new(f64::from(x), f64::from(y), f64::from(right), f64::from(bottom)))
}

fn clip_rectangle(rect: DisplayRect) -> Result<Option<Rect>, String> {
    let (x, y) = (finite(rect.x, "clip x")?, finite(rect.y, "clip y")?);
    let (w, h) = (finite(rect.w, "clip width")?, finite(rect.h, "clip height")?);
    if w <= 0.0 || h <= 0.0 {
        return Ok(None);
    }
    let (right, bottom) = (finite(x + w, "clip right")?, finite(y + h, "clip bottom")?);
    Ok(Some(Rect::new(f64::from(x), f64::from(y), f64::from(right), f64::from(bottom))))
}

fn frame_dimension(value: f32, name: &str) -> Result<f64> {
    if !value.is_finite() || value <= 0.0 {
        anyhow::bail!("XLSX display-list {name} is invalid");
    }
    Ok(f64::from(value))
}

pub(super) fn finite(value: f32, name: &str) -> Result<f32, String> {
    value
        .is_finite()
        .then_some(value)
        .ok_or_else(|| format!("{name} is not finite"))
}

pub(super) fn positive_f32(value: f32, name: &str) -> Result<f32, String> {
    let value = finite(value, name)?;
    (value > 0.0)
        .then_some(value)
        .ok_or_else(|| format!("{name} is not positive"))
}

fn nonnegative_f32(value: f32, name: &str) -> Result<f32, String> {
    let value = finite(value, name)?;
    (value >= 0.0)
        .then_some(value)
        .ok_or_else(|| format!("{name} is negative"))
}

fn nonnegative(value: f32, name: &str) -> Result<f64, String> {
    nonnegative_f32(value, name).map(f64::from)
}

fn command_kind(command: &DrawCmd) -> &'static str {
    match command {
        DrawCmd::FillRect { .. } => "fillRect",
        DrawCmd::PatternFill { .. } => "patternFill",
        DrawCmd::Line { .. } => "line",
        DrawCmd::Path { .. } => "path",
        DrawCmd::Text { .. } => "text",
    }
}

