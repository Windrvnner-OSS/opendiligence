//! Settings › Providers › North. Only a deliberate inspection reads the backend's snapshot.
//! Snapshots describe the previous request. Switches affect subsequent requests.
use opencode_kit::integration::{NorthDisabled, NorthGroup, NorthTools};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, Tx, col, row, text};
use rune_kit::ButtonVariant;

use super::{BODY, NAME, providers};
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};

#[derive(Default)]
pub(crate) struct State {
    attempt: u64,
    phase: Phase,
}

#[derive(Default)]
enum Phase {
    #[default]
    Closed,
    Pending(Option<Panel>),
    Open(Panel),
    Failed(String),
}

struct Panel {
    snapshot: Box<NorthTools>,
    expanded: Option<usize>,
}

enum Event {
    Close,
    Refresh,
    Reset,
    Group(NorthGroup),
    Tool(usize),
    Inspect(usize),
    Settled(u64, Result<Box<NorthTools>, String>),
}

impl State {
    pub(crate) fn close(&mut self) {
        self.step(Event::Close);
    }

    pub(crate) fn settle(&mut self, attempt: u64, result: Result<Box<NorthTools>, String>) {
        self.step(Event::Settled(attempt, result));
    }

    /// Retain the rows and disable editing during a save. Only display server-confirmed values.
    fn step(&mut self, event: Event) -> Option<NorthDisabledChange> {
        let change = match (&mut self.phase, event) {
            (_, Event::Close) => {
                self.phase = Phase::Closed;
                return None;
            }
            (Phase::Pending(_), Event::Settled(attempt, result)) if self.attempt == attempt => {
                self.phase = match result {
                    Ok(snapshot) => Phase::Open(Panel { snapshot, expanded: None }),
                    Err(message) => Phase::Failed(message),
                };
                return None;
            }
            (Phase::Pending(_), _) | (_, Event::Settled(..)) => return None,
            (_, Event::Refresh) => NorthDisabledChange::Read,
            (_, Event::Reset) => NorthDisabledChange::Write(NorthDisabled::default()),
            (Phase::Open(panel), Event::Inspect(index)) => {
                panel.expanded = (panel.expanded != Some(index)).then_some(index);
                return None;
            }
            (Phase::Open(panel), Event::Group(group)) => {
                let mut disabled = panel.snapshot.disabled.clone();
                match group {
                    NorthGroup::Local => disabled.local = !disabled.local,
                    NorthGroup::Hosted => disabled.hosted = !disabled.hosted,
                }
                NorthDisabledChange::Write(disabled)
            }
            (Phase::Open(panel), Event::Tool(index)) => {
                let tool = panel.snapshot.tools.get(index)?;
                let mut disabled = panel.snapshot.disabled.clone();
                let names = match tool.group {
                    NorthGroup::Local => &mut disabled.functions,
                    NorthGroup::Hosted => &mut disabled.north,
                };
                if names.contains(&tool.name) {
                    names.retain(|name| name != &tool.name);
                } else {
                    names.push(tool.name.clone());
                }
                NorthDisabledChange::Write(disabled)
            }
            _ => return None,
        };
        self.attempt += 1;
        self.phase = Phase::Pending(match std::mem::take(&mut self.phase) {
            Phase::Open(panel) => Some(panel),
            _ => None,
        });
        Some(change)
    }
}

enum NorthDisabledChange {
    Read,
    Write(NorthDisabled),
}

fn dispatch(s: &mut dyn SettingsHost, event: Event, tx: &mut Tx) {
    tx.instant();
    if !matches!(event, Event::Refresh | Event::Inspect(_)) && !providers::require_writable(s) {
        return;
    }
    let Some(provider) = s.integrations(None).and_then(|list| list.first()) else { return };
    let Some(install) = provider.installation.as_ref().filter(|_| provider.id == "cohere-north") else { return };
    let installation = install.id.clone();
    let state = &mut s.settings_pages_mut().north_tools;
    let Some(change) = state.step(event) else { return };
    let disabled = match change {
        NorthDisabledChange::Read => None,
        NorthDisabledChange::Write(disabled) => Some(disabled),
    };
    let request = SettingsRequest::NorthTools { installation, disabled, attempt: state.attempt };
    s.spawn_job(SettingsJob::ActiveServer(request));
}

pub(super) fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> El {
    let phase = &s.settings_pages().north_tools.phase;
    let pending = matches!(phase, Phase::Pending(_));
    let editing = s.can_write() && !pending;
    let panel = match phase {
        Phase::Open(panel) | Phase::Pending(Some(panel)) => Some(panel),
        _ => None,
    };
    let inspect = button(if panel.is_some() { "Refresh" } else { "Inspect tools" }, ButtonVariant::Neutral)
        .disabled(pending)
        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Refresh, tx))
        .build(&kit(p))
        .key("north-tools-inspect")
        .busy(pending);
    let reset = button("Reset to defaults", ButtonVariant::Neutral)
        .disabled(!editing)
        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Reset, tx))
        .build(&kit(p))
        .key("north-tools-reset");
    let mut body = col().w_full().padding(16.0).gap(10.0)
        .child(text("North tool diagnostics").font(NAME).color(p.text))
        .child(text("Temporarily limit tools for this account across projects. Changes apply to the next request and clear on server restart. Reset removes all diagnostic limits. Existing permissions still apply.").font(BODY).color(p.muted).wrap())
        .child(row().w_full().gap(8.0).flex_wrap().child(inspect).child(reset));
    if let Phase::Failed(error) = phase {
        return body.child(text(error.clone()).role("alert").font(BODY).color(p.danger).wrap());
    }
    let Some(panel) = panel else { return body };
    let snapshot = &panel.snapshot;
    let hint = if snapshot.captured {
        "Last request, including failed attempts. Refresh after each chat. Switches affect all definitions with the same name in a group."
    } else {
        "Send a normal North chat, then refresh to see individual tool definitions, even if the request failed."
    };
    body = body.child(text(hint).font(BODY).color(p.muted).wrap());
    let disabled = &snapshot.disabled;
    for (group, label, off) in [
        (NorthGroup::Local, "Local tools", disabled.local),
        (NorthGroup::Hosted, "North-hosted tools", disabled.hosted),
    ] {
        let toggle = crate::switch(p, &format!("north-group-{group:?}"), !off).label(label)
            .disabled(!editing)
            .on_press(move |s: &mut H, tx: &mut Tx| dispatch(s, Event::Group(group), tx));
        body = body.child(row().w_full().center_y().gap(8.0).pt(8.0)
            .child(text(label).font(NAME).color(p.text).grow(1.0).shrink().wrap())
            .child(toggle));
    }
    body = body.child(text("North web tools also require local webfetch.").font(BODY).color(p.muted).wrap());
    if snapshot.captured && snapshot.tools.is_empty() {
        return body.child(text("No tools were available for this request.").font(BODY).color(p.muted).wrap());
    }
    for (index, tool) in snapshot.tools.iter().enumerate() {
        let (group, off, names) = match tool.group {
            NorthGroup::Local => ("Local", disabled.local, &disabled.functions),
            NorthGroup::Hosted => ("North-hosted", disabled.hosted, &disabled.north),
        };
        let status = match tool.sent {
            Some(at) => format!("{group} · Sent as tools[{at}]"),
            None => format!("{group} · Not sent"),
        };
        let toggle = crate::switch(p, &format!("north-tool-{index}"), !off && !names.contains(&tool.name))
            .label(format!("{group} {}", tool.name))
            .disabled(!editing || off)
            .on_press(move |s: &mut H, tx: &mut Tx| dispatch(s, Event::Tool(index), tx));
        let expanded = panel.expanded == Some(index);
        let show = button(if expanded { "Hide JSON" } else { "View JSON" }, ButtonVariant::GhostMuted)
            .disabled(pending)
            .on_press(move |s: &mut H, tx: &mut Tx| dispatch(s, Event::Inspect(index), tx))
            .build(&kit(p))
            .key(format!("north-json-{index}"));
        let title = col().grow(1.0).shrink().min_w(0.0)
            .child(text(tool.name.clone()).font(NAME).color(p.text).wrap())
            .child(text(status).font(BODY).color(p.muted).wrap());
        body = body.child(row().w_full().center_y().gap(8.0).child(title).child(show).child(toggle));
        if expanded {
            let definition = tool.definition.clone();
            let key = format!("north-copy-{index}");
            let copy = button(if s.is_copied(&key) { "Copied" } else { "Copy JSON" }, ButtonVariant::Neutral)
                .on_press(move |s: &mut H, tx: &mut Tx| {
                    tx.copy(definition.clone());
                    s.mark_copied(&key, tx);
                })
                .build(&kit(p));
            body = body.child(copy).child(text(tool.definition.clone()).font(BODY).color(p.text).wrap());
        }
    }
    body
}
