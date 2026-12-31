//! Replaces a North token the deployment stopped accepting. The local server holds the rejected
//! message and names the renewal it waits for (`Installation::renewal`). The sign-in runs out of
//! sight, and the browser shows only when North or the company asks the user for something.

use std::time::Duration;

use opencode_kernel::{AppOverlays as _, KernelBuilder, OverlayRegistration, Slot};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::{self, BODY, DialogSize, Fit};
use rune::{Cx, El, Tx, row, spacer, text};
use rune_kit::ButtonVariant;
use serde_json::json;

use super::PROVIDER;
use crate::App;
use crate::connect::installation;
use crate::jobs::Apply;

const OVERLAY_ID: &str = "dialog.north_renewal";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum State {
    #[default]
    Idle,
    /// Signing in out of sight. The first failure gets a second try with a new engine.
    Hidden { id: String, retried: bool },
    /// The page needs the user, so it is on screen.
    Shown { id: String },
    Submitting { id: String },
    /// Answered or given up. The server drops the renewal next, and it isn't tried twice.
    Settled { id: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Event {
    /// The renewal the server waits for now.
    Wanted(Option<String>),
    NeedsUser,
    SignedIn(Result<String, String>),
    Submitted(Result<(), String>),
    Cancelled,
    /// The user signs in through Connect instead. Its login settles the same renewal.
    HandedOver,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Effect {
    Open,
    Show,
    Hide,
    /// Closes the browser.
    Close,
    Submit(String),
    /// Lets the waiting message fail now rather than at the server's limit.
    GiveUp { id: String, why: Option<String> },
}

impl State {
    fn id(&self) -> Option<&str> {
        match self {
            Self::Idle => None,
            Self::Hidden { id, .. } | Self::Shown { id } | Self::Submitting { id } | Self::Settled { id } => Some(id),
        }
    }

    /// Ends the sign-in, if one runs, and then does `next`.
    fn leave(&self, next: Vec<Effect>) -> Vec<Effect> {
        let end = match self {
            Self::Hidden { .. } => vec![Effect::Close],
            Self::Shown { .. } => vec![Effect::Hide, Effect::Close],
            Self::Idle | Self::Submitting { .. } | Self::Settled { .. } => vec![],
        };
        [end, next].concat()
    }
}

fn step(state: State, event: Event) -> (State, Vec<Effect>) {
    match (&state, event) {
        (_, Event::Wanted(id)) if state.id() == id.as_deref() => (state, vec![]),
        // Its answer is still on the way, and settles whichever renewal the server waits for.
        (State::Submitting { .. }, Event::Wanted(None)) => (state, vec![]),
        (State::Submitting { .. }, Event::Wanted(Some(id))) => (State::Submitting { id }, vec![]),
        (_, Event::Wanted(None)) => (State::Idle, state.leave(vec![])),
        (_, Event::Wanted(Some(id))) => (State::Hidden { id, retried: false }, state.leave(vec![Effect::Open])),
        (State::Hidden { id, .. }, Event::NeedsUser) => (State::Shown { id: id.clone() }, vec![Effect::Show]),
        (State::Hidden { id, .. } | State::Shown { id }, Event::SignedIn(Ok(token))) => {
            (State::Submitting { id: id.clone() }, state.leave(vec![Effect::Submit(token)]))
        }
        (State::Hidden { id, retried: false }, Event::SignedIn(Err(_))) => {
            (State::Hidden { id: id.clone(), retried: true }, state.leave(vec![Effect::Open]))
        }
        (State::Hidden { id, .. } | State::Shown { id }, Event::SignedIn(Err(why))) => {
            (State::Settled { id: id.clone() }, state.leave(vec![Effect::GiveUp { id: id.clone(), why: Some(why) }]))
        }
        (State::Hidden { id, .. } | State::Shown { id }, Event::Cancelled) => {
            (State::Settled { id: id.clone() }, state.leave(vec![Effect::GiveUp { id: id.clone(), why: None }]))
        }
        (State::Hidden { id, .. } | State::Shown { id }, Event::HandedOver) => {
            (State::Settled { id: id.clone() }, state.leave(vec![]))
        }
        (State::Submitting { id }, Event::Submitted(Ok(()))) => (State::Settled { id: id.clone() }, vec![]),
        (State::Submitting { id }, Event::Submitted(Err(why))) => {
            (State::Settled { id: id.clone() }, vec![Effect::GiveUp { id: id.clone(), why: Some(why) }])
        }
        _ => (state, vec![]),
    }
}

static RENEWAL: Slot<State> = Slot::new();

fn dispatch(s: &mut App, event: Event, tx: &mut Tx) {
    let state = s.kernel.slots.get_mut(&RENEWAL);
    let (next, effects) = step(std::mem::take(state), event);
    *state = next;
    for effect in effects {
        match effect {
            Effect::Open => {
                let result = addresses(s)
                    .map(|(portal, api)| (portal.to_owned(), api.to_owned()))
                    .ok_or_else(|| "Check the North addresses for this installation.".to_owned())
                    .and_then(|(portal, api)| super::open(s, &portal, &api));
                if let Err(why) = result {
                    dispatch(s, Event::SignedIn(Err(why)), tx);
                }
            }
            Effect::Show => {
                s.on_overlay_opened(OVERLAY_ID, tx.focused().map(str::to_owned));
                s.composer.focused = false;
            }
            Effect::Hide => {
                s.on_overlay_closed(OVERLAY_ID);
                if crate::auto_focus_composer(tx) {
                    s.composer.focused = s.has_composer() && !s.settings_open();
                }
            }
            Effect::Close => super::close(s),
            Effect::Submit(token) => submit(s, token),
            Effect::GiveUp { id, why } => {
                s.job(move |srv| {
                    // The server also gives up by itself, so a lost answer only takes longer.
                    srv.oauth_cancel(PROVIDER, &id, None).ok();
                    Box::new(|_: &mut App, _: &mut Tx| {}) as Apply
                });
                if let Some(why) = why {
                    crate::status_toast::fail(s, "Couldn’t renew your North sign-in", &why);
                }
            }
        }
    }
}

fn addresses(s: &App) -> Option<(&str, &str)> {
    let (i, _) = installation::connection(s)?;
    i.installation.as_ref()?.north_addresses()
}

fn submit(s: &App, token: String) {
    let Some((portal, api)) = addresses(s) else { return };
    let answer = json!({ "baseURL": portal, "apiURL": api, "authentication": "browser" });
    s.job(move |srv| {
        let result = srv.connect_key(PROVIDER, None, &token, Some(&answer), None).map_err(|refusal| refusal.message);
        Box::new(move |s: &mut App, tx: &mut Tx| dispatch(s, Event::Submitted(result), tx)) as Apply
    });
}

pub(super) fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let wanted = installation::connection(s)
        .filter(|(i, _)| i.id == PROVIDER)
        .and_then(|(i, _)| i.installation.as_ref()?.renewal.clone());
    let state = s.kernel.slots.untracked(&RENEWAL);
    if wanted.is_none() && *state == State::Idle {
        return false;
    }
    if wanted.as_deref() != state.id() {
        // Only one window renews: the one in use, where a page that needs the user is seen.
        let starts = wanted.is_some() && !matches!(state, State::Submitting { .. });
        if starts && !ready(s) {
            tx.wake_after(Duration::from_secs(1));
            return false;
        }
        dispatch(s, Event::Wanted(wanted), tx);
        return true;
    }
    let event = match (state, super::result(s)) {
        (State::Hidden { .. } | State::Shown { .. }, Some(result)) => Event::SignedIn(result),
        (State::Hidden { .. }, None) if super::needs_user(s, now) => Event::NeedsUser,
        _ => return false,
    };
    dispatch(s, event, tx);
    true
}

/// Only one window renews: the one in use, where a page that needs the user is seen.
fn ready(s: &App) -> bool {
    s.can_write()
        && !super::claimed()
        && !s.window.is_settings()
        && crate::windows::focused_main().is_none_or(|(id, ..)| id == s.window.id)
}

/// Connect is about to sign in to North in this window.
pub(crate) fn hand_over(s: &mut App, tx: &mut Tx) {
    dispatch(s, Event::HandedOver, tx);
}

fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    if !matches!(s.kernel.slots.get(&RENEWAL), State::Shown { .. }) {
        return Vec::new();
    }
    let Some(page) = super::view(s, p) else { return Vec::new() };
    let title = "Sign in to North again";
    let intro = text("Your North sign-in expired and needs you to continue. Your message is sent once you’re signed in.")
        .font(BODY).color(p.muted).wrap().px(16.0).pt(12.0);
    let cancel = widgets::button(opencode_i18n::t!("common.cancel"), ButtonVariant::Ghost)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Cancelled, tx))
        .build(&kit(p)).key("north-renewal-cancel");
    let manual = widgets::button("Paste a token instead", ButtonVariant::Neutral)
        .on_press(|s: &mut App, tx: &mut Tx| {
            hand_over(s, tx);
            s.open_connect(Some(PROVIDER), true, tx);
        })
        .build(&kit(p)).key("north-renewal-manual");
    let surface = opencode_ui::dialog::compact_list_surface(p, "north-renewal-dialog", title.to_owned())
        .child(intro)
        .child(page)
        .child(row().w_full().center_y().gap(8.0).padding(12.0).wrap().child(cancel).child(spacer()).child(manual))
        // A stray press beside it mustn't drop a sign-in the user is finishing.
        .modal_tx(true, |_: &mut App, _| {});
    widgets::sized_modal("north-renewal", p, DialogSize::XLarge, Fit::Fixed, widgets::dialog_window(cx, s.effective_zoom()), surface)
}

pub(crate) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&RENEWAL);
    builder.register_overlay(
        OverlayRegistration::<App>::new(OVERLAY_ID)
            .with_render(crate::overlays::layer::ELEVATED_DIALOG, |s, cx| view(s, &crate::palette::pal(s.dark(cx)), cx))
            .with_dismiss(|s, tx| dispatch(s, Event::Cancelled, tx)),
    );
}
