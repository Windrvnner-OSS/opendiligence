//! Settings › Models › Add model: the installed connection takes one exact model ID at a time,
//! checked as Connect checks it, and forgets an ID the user entered without touching a listed model.

use opencode_kit::integration::{InstallationState, Integration};
use opencode_kit::model::Model;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, TextEdit, Tx, col, row, spacer, text};
use rune_kit::{ButtonVariant, TextInput};

use super::{BODY, catalog, section};
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};

#[derive(Debug, Default)]
pub enum Phase {
    #[default]
    Idle,
    Adding {
        attempt: u64,
    },
    Failed(String),
}

#[derive(Debug, Default)]
pub struct State {
    pub field: TextEdit,
    pub phase: Phase,
    /// Names the latest add; an answer for an older one is stale.
    pub attempt: u64,
}

pub enum Event {
    Submit,
    Settled { attempt: u64, result: Result<(), String> },
}

/// The one transition: returns the model ID to send, if any.
pub fn step(state: &mut State, event: Event) -> Option<String> {
    match (&state.phase, event) {
        (Phase::Adding { .. }, Event::Submit) => None,
        (_, Event::Submit) => {
            let model = state.field.text.trim().to_owned();
            if model.is_empty() {
                state.phase = Phase::Failed("Enter a model ID.".into());
                return None;
            }
            state.attempt += 1;
            state.phase = Phase::Adding { attempt: state.attempt };
            Some(model)
        }
        (Phase::Adding { attempt }, Event::Settled { attempt: at, result }) if *attempt == at => {
            state.phase = match result {
                Ok(()) => {
                    state.field = TextEdit::new("");
                    Phase::Idle
                }
                Err(e) => Phase::Failed(e),
            };
            None
        }
        _ => None,
    }
}

/// The installed, locked connection.
fn installed(s: &dyn SettingsHost) -> Option<&Integration> {
    s.integrations(None)?.iter().map(AsRef::as_ref).find(|i| {
        i.installation.as_ref().is_some_and(|it| it.manual_models && matches!(it.state, InstallationState::Locked { .. }))
    })
}

fn submit(s: &mut dyn SettingsHost, tx: &mut Tx) {
    tx.instant();
    if !super::providers::require_writable(s) {
        return;
    }
    let Some(provider) = installed(s).map(|i| i.id.clone()) else { return };
    let st = &mut s.settings_pages_mut().model_entry;
    let Some(model) = step(st, Event::Submit) else { return };
    let attempt = st.attempt;
    let server = s.settings_pages().server.key.clone();
    s.spawn_job(SettingsJob::ActiveServer(SettingsRequest::AddModel { server, provider, model, attempt }));
}

/// Forgets an entered ID; the provider's own list keeps any model it names.
pub(super) fn remove(s: &mut dyn SettingsHost, m: &Model, tx: &mut Tx) {
    tx.instant();
    if !super::providers::require_writable(s) {
        return;
    }
    let server = s.settings_pages().server.key.clone();
    s.spawn_job(SettingsJob::ActiveServer(SettingsRequest::RemoveModel { server, provider: m.provider().to_owned(), model: m.id().to_owned() }));
}

pub fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let integration = installed(s)?;
    // A sign-in confirms from the account's grants only; a key may need a test message.
    let test = integration.accounts().first().is_some_and(|a| a.method == "key");
    let st = &s.settings_pages().model_entry;
    let adding = matches!(st.phase, Phase::Adding { .. });
    let disabled = adding || !s.can_write();
    let error = match &st.phase {
        Phase::Failed(e) => Some(e.clone()),
        _ => None,
    };
    let field = TextInput::new(&st.field)
        .large()
        .spellcheck(false)
        .disabled(disabled)
        .label("Model ID")
        .placeholder("Enter the model ID shown by your provider")
        .width(None)
        .selection_style(p.field_selection)
        .invalid(error.is_some())
        .on_edit_opt(|s: &mut H| Some(&mut s.settings_pages_mut().model_entry.field));
    let field = if let Some(e) = &error { field.description(e) } else { field };
    let action = button("Add model", ButtonVariant::Submit)
        .disabled(disabled)
        .on_press(|s: &mut H, tx: &mut Tx| submit(s, tx))
        .build(&kit(p))
        .key("settings-model-add")
        .busy(adding);
    let mut out = col()
        .w_full()
        .gap(8.0)
        .py(16.0)
        .child(text("Model ID").font(BODY).color(p.muted))
        .child(field.build(&kit(p)).key("settings-model-id"));
    if let Some(e) = error {
        out = out.child(text(e).role("alert").font(BODY).color(p.danger).wrap());
    }

    let hint = test.then(|| text("OpenDiligence may send a short message to verify model access.").font(BODY).color(p.muted).wrap().shrink());
    let content = out.child(row().w_full().center_y().gap(8.0).children(hint).child(spacer()).child(action));
    Some(section(p, "settings-model-entry", Some(&integration.name), catalog(p, "settings-model-form", vec![content])))
}
