//! Asks for the name and password of this computer's proxy. The local server says which proxy wants
//! them (`Installation::proxies`), keeps them and sends them only there.

use opencode_kernel::{AppOverlays as _, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::integration::Proxy;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::style::UI_MED;
use opencode_ui::widgets::{self, BODY, DialogSize, Fit};
use rune::{Cx, El, TextEdit, Tx, row, spacer, text};
use rune_kit::{ButtonVariant, TextInput};
use serde_json::json;

use super::installation;
use crate::App;
use crate::jobs::Apply;

const OVERLAY_ID: &str = "dialog.proxy";
/// The server's reserved ID for these sign-ins (`ProxyLogin.id`).
const ID: &str = "opendiligence-proxy";
const NAME_KEY: &str = "proxy-username";
const PASSWORD_KEY: &str = "proxy-password";

#[derive(Default)]
enum State {
    #[default]
    Idle,
    Open(Box<Form>),
    /// Answered. The server drops this question next.
    Settled { asks: Option<u64> },
}

struct Form {
    proxy: Proxy,
    username: TextEdit,
    password: TextEdit,
}

enum Event {
    /// The proxy the server asks about now, if any.
    Asked(Option<Proxy>),
    /// Opened from Settings.
    Open(Proxy),
    /// `save`, `remove` or `close`.
    Answer(&'static str),
    /// The answer couldn't be saved.
    Failed(Box<Form>),
}

enum Effect {
    Show,
    Hide,
    Send(&'static str, Box<Form>),
}

fn step(state: State, event: Event) -> (State, Vec<Effect>) {
    match (state, event) {
        (State::Idle | State::Settled { .. }, Event::Open(proxy) | Event::Asked(Some(proxy))) => {
            let username = TextEdit::new(proxy.username.as_deref().unwrap_or_default());
            (State::Open(Box::new(Form { proxy, username, password: TextEdit::default() })), vec![Effect::Show])
        }
        (State::Settled { .. }, Event::Failed(form)) => (State::Open(form), vec![Effect::Show]),
        (State::Settled { .. }, Event::Asked(None)) => (State::Idle, vec![]),
        // Answered in another window, or there is a newer question.
        (State::Open(_), Event::Asked(_)) => (State::Idle, vec![Effect::Hide]),
        (State::Open(form), Event::Answer(action)) => {
            (State::Settled { asks: form.proxy.asks }, vec![Effect::Hide, Effect::Send(action, form)])
        }
        (state, _) => (state, vec![]),
    }
}

static PROXY: Slot<State> = Slot::new();

fn dispatch(s: &mut App, event: Event, tx: &mut Tx) {
    let state = s.kernel.slots.get_mut(&PROXY);
    let (next, effects) = step(std::mem::take(state), event);
    *state = next;
    for effect in effects {
        match effect {
            Effect::Show => {
                s.on_overlay_opened(OVERLAY_ID, tx.focused().map(str::to_owned));
                s.composer.focused = false;
                tx.focus(NAME_KEY, true);
            }
            Effect::Hide => s.on_overlay_closed(OVERLAY_ID),
            Effect::Send(action, form) => s.job(move |srv| {
                let answer = json!({ "action": action, "address": form.proxy.address, "username": form.username.text.trim() });
                let result = srv.connect_key(ID, None, &form.password.text, Some(&answer), None);
                Box::new(move |s: &mut App, tx: &mut Tx| {
                    let Err(refusal) = result else { return };
                    crate::status_toast::fail(s, "Couldn’t change your proxy sign-in", &refusal.message);
                    if action != "close" {
                        dispatch(s, Event::Failed(form), tx);
                    }
                }) as Apply
            }),
        }
    }
}

fn proxies(s: &App) -> &[Proxy] {
    installation::connection(s).and_then(|(i, _)| i.installation.as_ref()).map_or(&[], |it| &it.proxies)
}

pub(super) fn poll(s: &mut App, _now: f64, tx: &mut Tx) -> bool {
    let asked = proxies(s).iter().find(|proxy| proxy.asks.is_some());
    let asks = asked.and_then(|proxy| proxy.asks);
    let due = match s.kernel.slots.untracked(&PROXY) {
        State::Idle => asks.is_some() && installation::in_front(s),
        State::Settled { asks: answered } => asks != *answered && (asks.is_none() || installation::in_front(s)),
        State::Open(form) => form.proxy.asks.is_some() && asks != form.proxy.asks,
    };
    if due {
        let asked = asked.cloned();
        dispatch(s, Event::Asked(asked), tx);
    }
    due
}

/// Changes or removes the sign-in for a proxy, from Settings.
pub(crate) fn open(s: &mut App, address: &str, tx: &mut Tx) {
    if let Some(proxy) = proxies(s).iter().find(|proxy| proxy.address == address).cloned() {
        dispatch(s, Event::Open(proxy), tx);
    }
}

fn form(s: &mut App) -> Option<&mut Form> {
    match s.kernel.slots.get_mut(&PROXY) {
        State::Open(form) => Some(form),
        _ => None,
    }
}

fn submit(s: &mut App, tx: &mut Tx) {
    if form(s).is_some_and(|form| !form.username.text.trim().is_empty()) {
        dispatch(s, Event::Answer("save"), tx);
    }
}

fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let State::Open(form) = s.kernel.slots.get(&PROXY) else { return Vec::new() };
    let k = &kit(p);
    let note = |copy: &str| text(copy.to_owned()).font(BODY).color(p.muted).wrap();
    let field = |edit: &TextEdit, label: &'static str| {
        TextInput::new(edit).large().width(None).spellcheck(false).label(label).placeholder(label).selection_style(p.field_selection)
    };
    let username = field(&form.username, "Name")
        .on_edit_opt(|s: &mut App| self::form(s).map(|form| &mut form.username))
        .on_submit(|_: &mut App, tx: &mut Tx| tx.focus(PASSWORD_KEY, true))
        .build(k).key(NAME_KEY);
    let password = field(&form.password, "Password").secure()
        .on_edit_opt(|s: &mut App| self::form(s).map(|form| &mut form.password))
        .on_submit(submit)
        .build(k).key(PASSWORD_KEY);
    let answer = |label: &str, variant: ButtonVariant, action: &'static str| {
        widgets::button(label.to_owned(), variant)
            .on_press(move |s: &mut App, tx: &mut Tx| dispatch(s, Event::Answer(action), tx))
            .build(k).key(format!("proxy-{action}"))
    };
    let sign_in = widgets::button("Sign in", ButtonVariant::Submit)
        .disabled(form.username.text.trim().is_empty())
        .on_press(submit).build(k).key("proxy-save");
    let title = "Sign in to this computer’s proxy";
    let card = widgets::dialog_card(p, widgets::DialogKind::Form).key("proxy-dialog").label(title).padding(16.0).gap(12.0)
        .child(text(title).font(UI_MED).color(p.text).wrap())
        .child(note("The network settings of this computer use this proxy, and it asks for a name and password:"))
        .child(text(form.proxy.host().to_owned()).font(UI_MED).color(p.text).wrap_anywhere())
        .children(form.proxy.refused.then(|| text("The proxy didn’t accept this name and password.").font(BODY).color(p.danger).wrap()))
        .child(username)
        .child(password)
        .child(note("OpenDiligence saves them in this computer’s credential store and sends them only to this proxy."))
        .children((!form.proxy.encrypted()).then(|| note("The connection to this proxy isn’t encrypted, so others on the network may be able to read them.")))
        .child(row().w_full().gap(8.0).center_y()
            .children(form.proxy.username.is_some().then(|| answer("Remove", ButtonVariant::Danger, "remove")))
            .child(spacer())
            .child(answer(opencode_i18n::t!("common.cancel"), ButtonVariant::Ghost, "close"))
            .child(sign_in))
        // A stray press beside it mustn't drop what the user typed.
        .modal_tx(true, |_: &mut App, _| {});
    widgets::sized_modal("proxy", p, DialogSize::Normal, Fit::Content, widgets::dialog_window(cx, s.effective_zoom()), card)
}

pub(super) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&PROXY);
    builder.register_overlay(
        OverlayRegistration::<App>::new(OVERLAY_ID)
            .with_render(crate::overlays::layer::ELEVATED_DIALOG, |s, cx| view(s, &crate::palette::pal(s.dark(cx)), cx))
            .with_dismiss(|s, tx| dispatch(s, Event::Answer("close"), tx)),
    );
}
