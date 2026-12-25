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

/// A run whose message waits in a chat's inbox.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Queued {
    message: String,
    run: Run,
}

/// What a chat does for automations.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Work {
    /// It is idle or works on something else, and gets to these later.
    Queued(Vec<Queued>),
    Answering { run: Run, queued: Vec<Queued> },
}

/// The automations' work on the active server, by chat.
pub type Runs = HashMap<String, Work>;

enum Event<'a> {
    Enqueued(Queued),
    /// With the run it belongs to when the list knows it, as the app may not have seen it queue.
    Delivered(&'a str, Option<Run>),
    Cancelled(&'a str),
    Ended,
}

fn step(state: &mut Work, event: Event) {
    let (Work::Queued(queued) | Work::Answering { queued, .. }) = state;
    match event {
        Event::Enqueued(next) => queued.push(next),
        Event::Delivered(message, known) => {
            let seen = queued.iter().position(|next| next.message == message).map(|at| queued.remove(at).run);
            if let Some(run) = seen.or(known) {
                *state = Work::Answering { run, queued: std::mem::take(queued) };
            }
        }
        Event::Cancelled(message) => queued.retain(|next| next.message != message),
        Event::Ended => *state = Work::Queued(std::mem::take(queued)),
    }
}

/// Follows which chats answer an automation's message, from the events that every chat sends.
pub fn event(s: &mut App, ty: &str, data: &Value, session: &str) {
    let message = data["inboxID"].as_str().unwrap_or_default();
    let event = match ty {
        "session.inbox.enqueued" => {
            let metadata = &data["item"]["payload"]["metadata"];
            if metadata["source"] != "automation" {
                return;
            }
            let run = &metadata["automation"];
            let (Some(id), Some(name), Some(number)) = (run["id"].as_str(), run["name"].as_str(), run["run"].as_u64()) else {
                return;
            };
            Event::Enqueued(Queued { message: message.to_owned(), run: Run { id: id.to_owned(), name: name.to_owned(), number } })
        }
        "session.inbox.delivered" => Event::Delivered(message, delivered(s, message)),
        "session.inbox.cancelled" => Event::Cancelled(message),
        "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted" => Event::Ended,
        "session.deleted" => {
            if s.kernel.slots.untracked(&AUTOMATIONS).runs.contains_key(session) {
                s.kernel.slots.get_mut(&AUTOMATIONS).runs.remove(session);
            }
            return;
        }
        _ => return,
    };
    if matches!(event, Event::Ended) {
        answered(s, session);
    }
    if !matches!(event, Event::Enqueued(_) | Event::Delivered(_, Some(_))) && !s.kernel.slots.untracked(&AUTOMATIONS).runs.contains_key(session) {
        return;
    }
    let answering = listed(s, session);
    let runs = &mut s.kernel.slots.get_mut(&AUTOMATIONS).runs;
    let work = runs.entry(session.to_owned()).or_insert_with(|| match answering {
        Some(run) => Work::Answering { run, queued: Vec::new() },
        None => Work::Queued(Vec::new()),
    });
    step(work, event);
    if matches!(work, Work::Queued(queued) if queued.is_empty()) {
        runs.remove(session);
    }
}

/// The run that sent `message`: its ID is `msg_<automation>_<number>`.
fn delivered(s: &App, message: &str) -> Option<Run> {
    let (id, number) = message.strip_prefix("msg_")?.rsplit_once('_')?;
    let number = number.parse().ok()?;
    let servers = &s.kernel.slots.untracked(&AUTOMATIONS).servers;
    let row = servers.get(crate::servers::runtime::active(s))?.rows.iter().find(|row| row.id == id)?;
    Some(Run { id: row.id.clone(), name: row.name.clone(), number })
}

/// The list can be half a minute old, so what it says about `session` ends with the run.
fn answered(s: &mut App, session: &str) {
    let server = crate::servers::runtime::active(s).clone();
    let stale = |row: &AutomationInfo| row.replying.as_ref().is_some_and(|reply| reply.session_id == session);
    if !s.kernel.slots.untracked(&AUTOMATIONS).servers.get(&server).is_some_and(|srv| srv.rows.iter().any(stale)) {
        return;
    }
    if let Some(srv) = s.kernel.slots.get_mut(&AUTOMATIONS).servers.get_mut(&server) {
        srv.rows.iter_mut().filter(|row| stale(row)).for_each(|row| row.replying = None);
    }
}

/// Events were missed, so a run may have ended unseen: the server's list says which chats still answer one.
pub fn resync(s: &mut App) {
    if !s.kernel.slots.untracked(&AUTOMATIONS).runs.is_empty() {
        s.kernel.slots.get_mut(&AUTOMATIONS).runs.clear();
    }
    let server = crate::servers::runtime::active(s).clone();
    super::source::invalidate_commands(s, &server, None, true);
}

/// Reads what the chats that still answer an automation wait for. A request from before the app started sends no event, and
/// without a tab nothing else asks for it.
pub fn read_requests(s: &mut App) {
    let servers = &s.kernel.slots.untracked(&AUTOMATIONS).servers;
    let rows = servers.get(crate::servers::runtime::active(s)).map_or(&[][..], |srv| &srv.rows);
    let chats: Vec<String> = rows.iter().filter_map(|row| Some(row.replying.as_ref()?.session_id.clone())).collect();
    for chat in chats {
        s.read_requests(&chat);
    }
}

/// The automation that `chat` still answers according to the list, for a run that began before the app saw its events.
fn listed(s: &App, chat: &str) -> Option<Run> {
    let servers = &s.kernel.slots.get(&AUTOMATIONS).servers;
    servers.get(crate::servers::runtime::active(s))?.rows.iter().find_map(|row| {
        let reply = row.replying.as_ref().filter(|reply| reply.session_id == chat)?;
        Some(Run { id: row.id.clone(), name: row.name.clone(), number: reply.run })
    })
}

/// The automation that `session`, or the chat that started it, is running for.
pub fn run(s: &App, session: &str) -> Option<Run> {
    let runs = &s.kernel.slots.get(&AUTOMATIONS).runs;
    opencode_feature_subagents::ancestors(s, session)
        .take(32)
        .find_map(|chat| match runs.get(chat) {
            Some(Work::Answering { run, .. }) => Some(Some(run.clone())),
            Some(Work::Queued(_)) => Some(None),
            None => listed(s, chat).map(Some),
        })
        .flatten()
}

/// Whether a chat in the family of `root` is running for an automation.
pub fn runs_in(s: &App, root: &str) -> bool {
    let state = s.kernel.slots.get(&AUTOMATIONS);
    let rows = state.servers.get(crate::servers::runtime::active(s)).map_or(&[][..], |srv| &srv.rows);
    let live = state.runs.iter().filter(|(_, work)| matches!(work, Work::Answering { .. })).map(|(chat, _)| chat);
    live.chain(rows.iter().filter_map(|row| row.replying.as_ref().map(|reply| &reply.session_id))).any(|chat| s.root_of(chat) == root)
}

/// The chat an automation's runs go to, or start their subagent from.
pub fn chat(row: &AutomationInfo) -> Option<&str> {
    match &row.action {
        AutomationAction::Prompt { to: AutomationTarget::Session(id), .. } => Some(id),
        AutomationAction::Prompt { .. } | AutomationAction::Code { .. } => row.session_id.as_deref(),
        AutomationAction::Shell { .. } => None,
    }
}

/// What the last run waits for, if it waits for the user.
pub fn waiting(s: &App, server: &ServerKey, row: &AutomationInfo) -> Option<&'static str> {
    if server != crate::servers::runtime::active(s) {
        return None;
    }
    let runs = &s.kernel.slots.get(&AUTOMATIONS).runs;
    // Each run of a helper has a chat of its own, so several can be busy at once.
    let live = runs.iter().filter(|(_, work)| matches!(work, Work::Answering { run, .. } if run.id == row.id)).map(|(chat, _)| chat);
    let mut asked = live.chain(row.replying.as_ref().map(|reply| &reply.session_id)).map(|chat| s.subtree_requests(chat));
    asked.find_map(|requests| match requests {
        (Some(_), _) => Some("Waiting for your approval"),
        (None, Some(_)) => Some("Waiting for your answer"),
        (None, None) => None,
    })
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
