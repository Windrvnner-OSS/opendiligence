//! What the user should know about while the Automations page is closed: a run that waits for them or failed.

use std::collections::HashMap;

use opencode_kit::model::{AutomationAction, AutomationInfo, AutomationOutcome, AutomationProblem, AutomationStatus, AutomationTarget};
use opencode_kit::servers::ServerKey;
use opencode_ui::palette::Pal;
use rune::{El, el};
use serde_json::Value;

use super::AUTOMATIONS;
use crate::App;

/// The automation whose message a chat is answering.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Run {
    pub id: String,
    pub name: String,
    pub number: u64,
}

/// The runs in progress on the active server, by chat.
pub type Runs = HashMap<String, Run>;

/// Follows which chats answer an automation's message, from the events that every chat sends.
pub fn event(s: &mut App, ty: &str, data: &Value, session: &str) {
    let item = &data["item"];
    let started = (ty == "session.inbox.enqueued" && item["payload"]["metadata"]["source"] == "automation")
        .then(|| &item["payload"]["metadata"]["automation"])
        .and_then(|run| {
            Some(Run { id: run["id"].as_str()?.to_owned(), name: run["name"].as_str()?.to_owned(), number: run["run"].as_u64()? })
        });
    if let Some(run) = started {
        s.kernel.slots.get_mut(&AUTOMATIONS).runs.insert(session.to_owned(), run);
        return;
    }
    let ended = matches!(ty, "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted" | "session.deleted")
        || (ty == "session.inbox.enqueued" && item["type"] == "user");
    if ended && s.kernel.slots.untracked(&AUTOMATIONS).runs.contains_key(session) {
        s.kernel.slots.get_mut(&AUTOMATIONS).runs.remove(session);
    }
}

/// The automation that `session`, or the chat it belongs to, is running for.
pub fn run<'a>(s: &'a App, session: &str) -> Option<&'a Run> {
    let runs = &s.kernel.slots.get(&AUTOMATIONS).runs;
    runs.get(session).or_else(|| runs.get(s.root_of(session)))
}

/// The chat an automation's runs go to, or start their subagent from.
pub fn chat(row: &AutomationInfo) -> Option<&str> {
    match &row.action {
        AutomationAction::Prompt { to: AutomationTarget::Session(id), .. } => Some(id),
        AutomationAction::Prompt { .. } | AutomationAction::Code { .. } => row.session_id.as_deref(),
        AutomationAction::Shell { .. } => None,
    }
}

/// What the automation's chat waits for, if it waits for the user. An automation that has ended counts only while its
/// last run goes on.
pub fn waiting(s: &App, server: &ServerKey, row: &AutomationInfo) -> Option<&'static str> {
    if server != crate::servers::runtime::active(s) || row.status == AutomationStatus::Paused {
        return None;
    }
    let chat = chat(row)?;
    if row.status == AutomationStatus::Done && !s.kernel.slots.get(&AUTOMATIONS).runs.values().any(|run| run.id == row.id) {
        return None;
    }
    match s.family_requests(chat) {
        (Some(_), _) => Some("Waiting for your approval"),
        (None, Some(_)) => Some("Waiting for your answer"),
        (None, None) => None,
    }
}

pub fn failed(row: &AutomationInfo) -> bool {
    row.last_outcome == Some(AutomationOutcome::Failed)
}

/// Why the Automations button is marked, if some automation needs the user.
fn needs_you(s: &App) -> Option<&'static str> {
    let rows = || s.kernel.slots.get(&AUTOMATIONS).servers.iter().flat_map(|(key, srv)| srv.rows.iter().map(move |row| (key, row)));
    if rows().any(|(server, row)| waiting(s, server, row).is_some()) {
        return Some("An automation is waiting for you");
    }
    let broken = |row: &AutomationInfo| match row.problem {
        Some(AutomationProblem::ChatDeleted) => true,
        Some(AutomationProblem::FolderUnavailable) => row.status == AutomationStatus::Active,
        Some(AutomationProblem::ProviderRetrying) | None => failed(row),
    };
    rows().any(|(_, row)| broken(row)).then_some("An automation has a problem")
}

/// Marks an Automations button whose 16 pt icon starts at `x`, and says why.
pub fn mark(s: &App, p: &Pal, button: El, x: f32) -> El {
    let Some(why) = needs_you(s) else { return button };
    let title = opencode_i18n::t!("automations.title");
    button
        .label(format!("{title}, {why}"))
        .help(why)
        .child(el().absolute(x + 11.0, 5.0).size(7.0, 7.0).radius(3.5).fill(p.warning).a11y_hidden())
}

/// The automations in `next` with a failure that `before` didn't have yet.
pub fn newly_failed(before: &[AutomationInfo], next: &[AutomationInfo]) -> Vec<AutomationInfo> {
    next.iter()
        .filter(|row| {
            failed(row) && before.iter().any(|old| old.id == row.id && (!failed(old) || old.run_count != row.run_count))
        })
        .cloned()
        .collect()
}
