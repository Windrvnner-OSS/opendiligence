//! OpenDiligence on the same whole-point grid as OpenCode's new-session mark.
//! The splash traces these same contours before revealing the filled letters.
use std::sync::OnceLock;

use rune::{Direction, El, Path, Shape, canvas, row};

use crate::palette::Pal;

pub(super) const WIDTH: f32 = 110.0;
pub(super) const HEIGHT: f32 = 14.0;

// One compound path per letter so the splash draws each at the same rate.
// Counters wind in the opposite direction from their surrounding stems.
const LETTERS: [&str; 13] = [
    "M6 4H2V10H6V4ZM8 12H0V2H8V12Z",
    "M12 10H16V4H12V10ZM18 12H12V14H10V2H18V12Z",
    "M28 8H22V10H28V12H20V2H28V8ZM22 6H26V4H22V6Z",
    "M36 4H32V12H30V2H36V4ZM38 12H36V4H38V12Z",
    "M46 4H42V10H46V4ZM48 12H40V2H46V0H48V12Z",
    "M50 0H52V2H50ZM50 4H52V12H50Z",
    "M54 0H56V12H54Z",
    "M58 0H60V2H58ZM58 4H60V12H58Z",
    "M68 4H64V8H68V4ZM70 14H62V12H68V10H62V2H70V14Z",
    "M80 8H74V10H80V12H72V2H80V8ZM74 6H78V4H74V6Z",
    "M88 4H84V12H82V2H88V4ZM90 12H88V4H90V12Z",
    "M100 4H94V10H100V12H92V2H100V4Z",
    "M110 8H104V10H110V12H102V2H110V8ZM104 6H108V4H104V6Z",
];

pub(super) fn paths() -> &'static [Path; LETTERS.len()] {
    static PARSED: OnceLock<[Path; LETTERS.len()]> = OnceLock::new();
    PARSED.get_or_init(|| LETTERS.map(Path::from_svg))
}

/// Fit to the same 80% span as the upstream mark, including narrow project panes.
pub(super) fn size(panel: f32) -> [f32; 2] {
    let available = (panel - 48.0).max(0.0);
    let pitch = (0.8 * available.min(720.0) / WIDTH).round().max(1.0).min(available / WIDTH);
    [WIDTH * pitch, HEIGHT * pitch]
}

pub(super) fn view(p: &Pal, panel: f32) -> El {
    let [w, h] = size(if panel > 0.0 { panel } else { 1280.0 });
    let (stem, weak) = crate::egg::view::letter_colors(p);
    let mut mark = Shape::new().view_box(WIDTH, HEIGHT);
    for path in paths() {
        mark = mark.fill_path_crisp(path, stem.alpha(stem.a * 0.16));
    }
    // The lower halves of the counters carry OpenCode's second, lighter tone.
    for rect in [
        [2., 6., 4., 4.], [12., 6., 4., 4.], [22., 8., 6., 2.], [32., 6., 4., 6.],
        [42., 6., 4., 4.], [64., 6., 4., 2.], [74., 8., 6., 2.], [84., 6., 4., 6.],
        [94., 6., 6., 4.], [104., 8., 6., 2.],
    ] {
        mark = mark.rect(rect, weak.alpha(weak.a * 0.16));
    }
    row().key("wordmark-row").w_full().justify_center().child(
        canvas(mark).key("wordmark").size(w, h).dir(Direction::Ltr).unmirrored().role("img").label("OpenDiligence"),
    )
}
