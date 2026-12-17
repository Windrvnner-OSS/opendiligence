//! Settings › Models' manual model IDs: the IDs the user added by hand to the installed
//! connection while its model list was unavailable, each with Remove, and a field that has the
//! server test one more ID before it saves it. The model list below and the picker show the
//! saved IDs as ordinary rows; nothing here selects a model.

use opencode_kit::integration::{InstallationState, Integration, MODEL_TEST_NOTICE, ModelTest};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets;
use rune::machine::{Attempt, Seq};
use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::{ButtonVariant, TextInput};

use super::{BODY, NAME_REGULAR};
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};

/// What the section holds while Settings is open (`pages::State::manual`).
#[derive(Default)]
pub struct Entry {
    /// The model ID being typed.
    pub input: TextEdit,
    pub state: State,
    seq: Seq,
}

/// One request at a time: a test of the typed ID, or the removal of a saved one.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum State {
    #[default]
    Idle,
    Testing { attempt: Attempt, model: String },
    Removing { attempt: Attempt, model: String },
    /// How the last test ended, until the next edit or press.
    Passed { model: String, how: ModelTest },
    /// What stopped the last test or removal, until the next edit or press.
    Refused(String),
}

#[derive(Clone, Debug)]
pub enum Event {
    Edited,
    /// Test model was pressed, with the ID as typed.
    Test(String),
    Remove(String),
    Tested { attempt: Attempt, result: Result<ModelTest, String> },
    Removed { attempt: Attempt, result: Result<(), String> },
}

#[derive(Debug, PartialEq)]
pub enum Effect {
    Test { attempt: Attempt, model: String },
    Remove { attempt: Attempt, model: String },
    /// The saved IDs changed: the catalogs are read again.
    Sync,
}

/// An answer counts only for the request that is out; a press counts only while none is.
pub fn step(state: &mut State, seq: &mut Seq, event: Event) -> Option<Effect> {
    let (next, effect) = match (&*state, event) {
        (State::Passed { .. } | State::Refused(_), Event::Edited) => (State::Idle, None),
        (State::Idle | State::Passed { .. } | State::Refused(_), Event::Test(typed)) => {
            // Only the outside is trimmed: the ID goes to the provider exactly as typed.
            let model = typed.trim().to_owned();
            if model.is_empty() {
                (State::Refused("Enter a model ID.".into()), None)
            } else {
                let attempt = seq.next();
                (State::Testing { attempt, model: model.clone() }, Some(Effect::Test { attempt, model }))
            }
        }
        (State::Idle | State::Passed { .. } | State::Refused(_), Event::Remove(model)) => {
            let attempt = seq.next();
            (State::Removing { attempt, model: model.clone() }, Some(Effect::Remove { attempt, model }))
        }
        (State::Testing { attempt, model }, Event::Tested { attempt: of, result }) if *attempt == of => match result {
            Ok(how) => (State::Passed { model: model.clone(), how }, Some(Effect::Sync)),
            Err(error) => (State::Refused(error), None),
        },
        (State::Removing { attempt, .. }, Event::Removed { attempt: of, result }) if *attempt == of => match result {
            Ok(()) => (State::Idle, Some(Effect::Sync)),
            Err(error) => (State::Refused(error), Some(Effect::Sync)),
        },
        _ => return None,
    };
    *state = next;
    effect
}

/// Runs one event through the section and its effect.
pub fn dispatch(host: &mut dyn SettingsHost, event: Event, tx: &mut Tx) {
    tx.instant();
    // Nothing leaves a window that may not write; the refusal shows where the result would.
    let event = match event {
        Event::Test(_) | Event::Remove(_) if !host.can_write() => {
            host.settings_pages_mut().manual.state = State::Refused(opencode_i18n::t!("rune.jobs.readOnly").into());
            return;
        }
        event => event,
    };
    let entry = &mut host.settings_pages_mut().manual;
    let Some(effect) = step(&mut entry.state, &mut entry.seq, event) else { return };
    // A passed ID is on the list above: the field is ready for the next one.
    if matches!(entry.state, State::Passed { .. }) {
        entry.input = TextEdit::new("");
    }
    let Some(integration) = installed(host).map(|(i, ..)| i.id.clone()) else { return };
    match effect {
        Effect::Test { attempt, model } => host.spawn_job(SettingsJob::ActiveServer(SettingsRequest::TestModel { integration, attempt, model })),
        Effect::Remove { attempt, model } => host.spawn_job(SettingsJob::ActiveServer(SettingsRequest::RemoveModel { integration, attempt, model })),
        Effect::Sync => host.sync_catalogs(None),
    }
}

/// The installed connection, where its key goes, and the IDs saved by hand on it.
fn installed(s: &dyn SettingsHost) -> Option<(&Integration, &str, &[String])> {
    s.integrations(None)?.iter().find_map(|i| match &i.installation.as_ref()?.state {
        InstallationState::Locked { base_url, manual_models, .. } => Some((&**i, base_url.as_str(), manual_models.as_slice())),
        _ => None,
    })
}

fn test(host: &mut dyn SettingsHost, tx: &mut Tx) {
    let typed = host.settings_pages().manual.input.text.clone();
    dispatch(host, Event::Test(typed), tx);
}

/// The section, for an installed connection only. A sign-in gets the reason it has no field.
pub fn section<H: SettingsHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let (integration, destination, saved) = installed(s)?;
    let account = integration.connections.iter().find(|c| c.credential)?;
    if account.method != "key" {
        let why = "This sign-in uses only the models on its account list. A model that is missing can be used once the account list recovers.";
        return Some(super::section(p, "settings-manual-models", Some("Manual model IDs"), crate::about(p, why).wrap()));
    }
    let entry = &s.settings_pages().manual;
    let busy = matches!(entry.state, State::Testing { .. } | State::Removing { .. });
    let mut rows: Vec<El> = saved.iter().map(|id| saved_row::<H>(p, id, busy)).collect();
    let (typed, outcome, failed) = match &entry.state {
        State::Testing { model, .. } => (model.as_str(), Some("Waiting for the model's reply.".to_owned()), false),
        State::Removing { model, .. } => (entry.input.text.trim(), Some(format!("Removing {model}.")), false),
        State::Passed { model, how: ModelTest::Listed } => {
            (entry.input.text.trim(), Some(format!("The model list already offers {model}. Nothing was sent and nothing needs saving.")), false)
        }
        // Also the answer for an ID that was saved already, which is not tested again.
        State::Passed { model, .. } => (entry.input.text.trim(), Some(format!("{model} is saved for this connection.")), false),
        State::Refused(message) => (entry.input.text.trim(), Some(message.clone()), true),
        State::Idle => (entry.input.text.trim(), None, false),
    };
    let input = TextInput::new(&entry.input)
        .placeholder("Enter the exact model ID")
        .label("Model ID")
        .width(None)
        .height(28.0)
        .spellcheck(false)
        .disabled(busy)
        .invalid(failed)
        .selection_style(p.field_selection)
        .on_edit(|s: &mut H| &mut s.settings_pages_mut().manual.input)
        .on_change(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Edited, tx))
        .on_submit(|s: &mut H, tx: &mut Tx| test(s, tx))
        .build(&kit(p))
        .key("settings-manual-model-input");
    let press = widgets::button("Test model", ButtonVariant::Neutral)
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| test(s, tx))
        .build(&kit(p))
        .key("settings-manual-model-test")
        .busy(matches!(entry.state, State::Testing { .. }));
    let sends = format!("Provider: {}\nDestination: {destination}\nModel ID: {typed}", integration.name);
    rows.push(
        col()
            .key("settings-manual-model-add")
            .w_full()
            .py(16.0)
            .gap(8.0)
            .child(row().w_full().gap(8.0).center_y().child(input.grow(1.0).shrink().min_w(0.0)).child(press))
            .child(text(sends).key("settings-manual-model-target").font(BODY).color(p.text).wrap())
            .child(crate::about(p, MODEL_TEST_NOTICE).key("settings-manual-model-notice").wrap())
            .children(outcome.map(|words| {
                let line = text(words).key("settings-manual-model-result").font(BODY).wrap();
                if failed { line.role("alert").color(p.danger) } else { line.role("status").color(p.text) }
            })),
    );
    Some(super::section(p, "settings-manual-models", Some("Manual model IDs"), super::catalog(p, "settings-manual-models-list", rows)))
}

fn saved_row<H: SettingsHost + 'static>(p: &Pal, id: &str, busy: bool) -> El {
    let model = id.to_owned();
    let remove = widgets::button("Remove", ButtonVariant::Ghost)
        .disabled(busy)
        .on_press(move |s: &mut H, tx: &mut Tx| dispatch(s, Event::Remove(model.clone()), tx))
        .build(&kit(p))
        .key(format!("settings-manual-model-remove-{id}"));
    row()
        .key(format!("settings-manual-model-{id}"))
        .w_full()
        .py(12.0)
        .gap(16.0)
        .center_y()
        .child(text(id.to_owned()).font(NAME_REGULAR).color(p.text).grow(1.0).shrink().min_w(0.0).truncate().help_when_truncated(id.to_owned()).help_above())
        .child(remove)
}
