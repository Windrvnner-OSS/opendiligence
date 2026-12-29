//! What "Allow always" saved for the project. Rules can only be removed here; the agent then asks again.
use opencode_kit::client::Server;
use opencode_kit::integration::location_query;
use opencode_kit::model::SaveScope;
use opencode_kit::wire_error::WireError;
use opencode_ui::palette::Pal;
use rune::{El, Tx, col, row, text};
use serde_json::Value;

use super::{COPY, SettingsHost, TITLE};
use crate::jobs::{SettingsJob, SettingsRequest};
use crate::pages::ghost_button;

#[derive(Clone, Debug)]
pub struct Rule {
    id: String,
    action: String,
    resource: String,
}

/// Each state holds the rules last read; only `Ready` ones can be removed.
pub enum Allowed {
    Loading(Vec<Rule>),
    Ready(Vec<Rule>),
    Removing(Vec<Rule>),
    Failed(Vec<Rule>),
}

impl Default for Allowed {
    fn default() -> Self {
        Self::Loading(Vec::new())
    }
}

enum Event {
    Load,
    Remove(String),
    Synced(Result<Vec<Rule>, WireError>),
}

enum Effect {
    None,
    Sync { remove: Option<String> },
}

impl Allowed {
    fn rules(&self) -> &[Rule] {
        let (Self::Loading(rules) | Self::Ready(rules) | Self::Removing(rules) | Self::Failed(rules)) = self;
        rules
    }

    fn take(&mut self) -> Vec<Rule> {
        let (Self::Loading(rules) | Self::Ready(rules) | Self::Removing(rules) | Self::Failed(rules)) = self;
        std::mem::take(rules)
    }

    fn step(&mut self, event: Event) -> Effect {
        match event {
            Event::Load => {
                // The removal's reply brings the list too.
                if matches!(self, Self::Removing(_)) { return Effect::None; }
                *self = Self::Loading(self.take());
                Effect::Sync { remove: None }
            }
            Event::Remove(id) => {
                if !matches!(self, Self::Ready(_)) { return Effect::None; }
                *self = Self::Removing(self.take());
                Effect::Sync { remove: Some(id) }
            }
            Event::Synced(result) => {
                *self = match result {
                    Ok(rules) => Self::Ready(rules),
                    Err(_) => Self::Failed(self.take()),
                };
                Effect::None
            }
        }
    }
}

/// Removes rule `remove`, if any, and reads what the project still allows.
pub fn sync(server: &Server, dir: &str, remove: Option<&str>) -> Result<Vec<Rule>, WireError> {
    if let Some(id) = remove {
        server.write("DELETE", &format!("/api/permission/saved/{id}"), None)?;
    }
    let reply = server.get(&format!("/api/permission/saved{}", location_query(Some(dir))))?;
    let field = |rule: &Value, name: &str| rule[name].as_str().map(str::to_owned);
    Ok(reply["data"].as_array().into_iter().flatten().filter_map(|rule| {
        Some(Rule { id: field(rule, "id")?, action: field(rule, "action")?, resource: field(rule, "resource")? })
    }).collect())
}

/// Loading starts as the page opens, which draws it anyway.
pub fn load(s: &mut dyn SettingsHost) {
    let effect = s.settings_pages_mut().project.allowed.step(Event::Load);
    run(s, effect);
}

pub fn synced(s: &mut dyn SettingsHost, dir: &str, result: Result<Vec<Rule>, WireError>, tx: &mut Tx) {
    let project = &s.settings_pages().project;
    if project.server.as_ref() != Some(&s.active_server_key()) || project.dir != dir { return; }
    let effect = s.settings_pages_mut().project.allowed.step(Event::Synced(result));
    run(s, effect);
    tx.instant();
}

fn run(s: &mut dyn SettingsHost, effect: Effect) {
    let Effect::Sync { remove } = effect else { return };
    let dir = s.settings_pages().project.dir.clone();
    s.spawn_job(SettingsJob::ActiveServer(SettingsRequest::SyncAllowed { dir, remove }));
}

/// The project page's row, or nothing while no rule is saved.
pub fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let state = &s.settings_pages().project.allowed;
    let failed = matches!(state, Allowed::Failed(_));
    if state.rules().is_empty() && !failed { return None; }
    let enabled = s.can_write() && matches!(state, Allowed::Ready(_));
    let body = col().w_full().py(16.0).gap(8.0)
        .child(text("Always allowed").font(TITLE).color(p.text))
        .child(text("The agent does these in this project without asking. After you remove one, it asks again.").font(COPY).color(p.muted).wrap())
        .children(state.rules().iter().map(|rule| {
            let name = label(rule);
            let id = rule.id.clone();
            row().key(format!("allowed-{id}")).w_full().center_y().gap(8.0)
                .child(text(name.clone()).font(COPY).color(p.text).grow(1.0).wrap_anywhere())
                .child(ghost_button::<H>(p, "allowed-remove", "Remove", None, false, enabled, move |s, tx| {
                    let effect = s.settings_pages_mut().project.allowed.step(Event::Remove(id.clone()));
                    tx.instant();
                    run(s, effect);
                }).label(format!("Remove {name}")))
        }))
        .children(failed.then(|| {
            text("Could not update this list. Open this page again to retry.").font(COPY).color(p.danger).wrap()
        }));
    Some(body)
}

/// The action as the approval showed it, and what it covers unless that's everything.
fn label(rule: &Rule) -> String {
    if rule.action == "read" && rule.resource == "*" {
        return SaveScope::PROJECT_READ.to_owned();
    }
    let action = if rule.action == "read" { "Read files that need approval" } else { &rule.action };
    if rule.resource == "*" { action.to_owned() } else { format!("{action}: {}", rule.resource) }
}
