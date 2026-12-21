//! One jump belongs to one document. The engine's layout and the mounted
//! viewport can arrive in either order, and neither alone can reveal a cell.

use office_protocol::Request;

use super::{Cell, Selection, Sheet, UI, UiEffect, engine, send_asks};

#[derive(Default)]
pub(super) enum State {
    #[default]
    Idle,
    WaitingForOpen {
        sheet: String,
        cell: Cell,
    },
    WaitingForGrid(Cell),
    WaitingForLayout(Cell),
    WaitingForViewport(Cell),
    Applied,
}

pub(super) enum Event<'a> {
    Citation { sheet: String, cell: Cell },
    Opened(&'a [String]),
    Link { from: usize, to: usize, cell: Cell },
    Switch(usize),
    LayoutReady,
    ViewportReady,
    ViewportLost,
    Cancel,
}

pub(super) enum Effect {
    None,
    Layout(usize),
    MissingSheet,
    SelectDefault,
    GoTo(Cell),
}

pub(super) fn step(state: &mut State, event: Event<'_>) -> Effect {
    let (next, effect) = match (&*state, event) {
        (_, Event::Citation { sheet, cell }) => {
            (State::WaitingForOpen { sheet, cell }, Effect::None)
        }
        (_, Event::Opened([]) | Event::Cancel) => (State::Idle, Effect::None),
        (State::WaitingForOpen { sheet, cell }, Event::Opened(sheets)) => {
            match sheets.iter().position(|name| name == sheet) {
                Some(index) => (State::WaitingForGrid(*cell), Effect::Layout(index)),
                None => (State::Idle, Effect::MissingSheet),
            }
        }
        (_, Event::Opened(_)) => (State::Idle, Effect::Layout(0)),
        (_, Event::Switch(index)) => (State::Idle, Effect::Layout(index)),
        (_, Event::Link { from, to, cell }) if from == to => (State::Applied, Effect::GoTo(cell)),
        (_, Event::Link { to, cell, .. }) => (State::WaitingForGrid(cell), Effect::Layout(to)),
        (State::Idle, Event::LayoutReady) => (State::Idle, Effect::SelectDefault),
        (State::WaitingForGrid(cell), Event::LayoutReady) => {
            (State::WaitingForViewport(*cell), Effect::None)
        }
        (State::WaitingForGrid(cell), Event::ViewportReady) => {
            (State::WaitingForLayout(*cell), Effect::None)
        }
        (State::WaitingForLayout(cell), Event::ViewportLost) => {
            (State::WaitingForGrid(*cell), Effect::None)
        }
        (State::WaitingForLayout(cell), Event::LayoutReady)
        | (State::WaitingForViewport(cell), Event::ViewportReady) => {
            (State::Applied, Effect::GoTo(*cell))
        }
        _ => return Effect::None,
    };
    *state = next;
    effect
}

/// Run the transition's effects outside the machine. A sheet switch retires
/// any outstanding frames and the old grid's selection and scroll requests.
pub(super) fn apply(id: u64, sheet: &mut Sheet, effect: Effect) -> bool {
    let index = match effect {
        Effect::None => return false,
        Effect::SelectDefault => {
            if let Some(ask) = sheet.grid.select(Selection::default()) {
                send_asks(id, sheet.index, vec![ask]);
            }
            return true;
        }
        Effect::GoTo(cell) => {
            let Some(layout) = &sheet.layout else {
                return false;
            };
            send_asks(id, sheet.index, sheet.grid.go_to(cell, layout));
            return true;
        }
        Effect::Layout(index) => index,
        Effect::MissingSheet => {
            UI.with_borrow_mut(|ui| {
                ui.push(UiEffect::Toast(
                    "The cited sheet is no longer available.".to_owned(),
                ))
            });
            0
        }
    };
    *sheet = Sheet {
        index,
        ticket: sheet.ticket,
        shown_ticket: sheet.ticket,
        ratio: sheet.ratio,
        ..Sheet::default()
    };
    engine::send(
        Request::Layout {
            doc_id: id,
            sheet: index,
        },
        None,
    );
    true
}
