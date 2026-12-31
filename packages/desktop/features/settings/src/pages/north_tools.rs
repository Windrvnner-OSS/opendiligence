//! Settings › Providers › North. Only a deliberate inspection reads the backend's snapshot.
//! Snapshots describe the previous request. Switches affect subsequent requests.
use opencode_kit::integration::{NorthAction, NorthGroup, NorthTool, NorthTools};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::scroller::scroller;
use opencode_ui::widgets::button;
use rune::{El, TextEdit, Tx, col, row, rule, text};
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
    detail: Detail,
}

enum Detail {
    Closed,
    Inspect(usize),
    Edit { index: usize, field: Box<TextEdit>, error: Option<String> },
}

impl Detail {
    fn index(&self) -> Option<usize> {
        match self {
            Self::Closed => None,
            Self::Inspect(index) | Self::Edit { index, .. } => Some(*index),
        }
    }
}

fn current_definition(tool: &NorthTool) -> &str {
    tool.edited.as_deref().or(tool.original.as_deref()).unwrap_or(&tool.definition)
}

enum Event {
    Close,
    Refresh,
    Reset,
    Group(NorthGroup),
    Tool(usize),
    Inspect(usize),
    Edit,
    Apply,
    Cancel,
    Restore,
    Settled(u64, Result<Box<NorthTools>, String>),
}

impl State {
    fn field_mut(&mut self) -> Option<&mut TextEdit> {
        match &mut self.phase {
            Phase::Open(Panel { detail: Detail::Edit { field, .. }, .. }) => Some(field),
            _ => None,
        }
    }

    pub(crate) fn blur(&mut self) {
        if let Some(field) = self.field_mut() {
            field.focused = false;
        }
    }

    pub(crate) fn close(&mut self) {
        let _ = self.step(Event::Close);
    }

    pub(crate) fn settle(&mut self, attempt: u64, result: Result<Box<NorthTools>, String>) {
        let _ = self.step(Event::Settled(attempt, result));
    }

    /// Retain the rows and disable editing during a save. Only display server-confirmed values.
    fn step(&mut self, event: Event) -> Option<NorthAction> {
        let change = match (&mut self.phase, event) {
            (_, Event::Close) => {
                self.phase = Phase::Closed;
                return None;
            }
            (Phase::Pending(previous), Event::Settled(attempt, result)) if self.attempt == attempt => {
                let old = previous.take();
                self.phase = match result {
                    Ok(snapshot) => {
                        // A chat may have replaced the snapshot during a save. Follow the name, never its old index.
                        let detail = old.as_ref()
                            .and_then(|panel| panel.snapshot.tools.get(panel.detail.index()?))
                            .and_then(|tool| snapshot.tools.iter().position(|t| t.name == tool.name && t.group == tool.group))
                            .map_or(Detail::Closed, Detail::Inspect);
                        Phase::Open(Panel { snapshot, detail })
                    }
                    Err(message) => match old {
                        Some(Panel { snapshot, detail: Detail::Edit { index, field, .. } }) => {
                            Phase::Open(Panel { snapshot, detail: Detail::Edit { index, field, error: Some(message) } })
                        }
                        _ => Phase::Failed(message),
                    },
                };
                return None;
            }
            (Phase::Pending(_), _) | (_, Event::Settled(..)) => return None,
            (Phase::Open(panel), Event::Apply) => {
                let Detail::Edit { index, field, .. } = &panel.detail else { return None };
                let name = panel.snapshot.tools[*index].name.clone();
                NorthAction::Edit { name, definition: Some(field.text.clone()) }
            }
            (Phase::Open(panel), Event::Cancel) => {
                if let Detail::Edit { index, .. } = panel.detail {
                    panel.detail = Detail::Inspect(index);
                }
                return None;
            }
            (Phase::Open(Panel { detail: Detail::Edit { .. }, .. }), _) => return None,
            (_, Event::Refresh) => NorthAction::Read,
            (_, Event::Reset) => NorthAction::Reset,
            (Phase::Open(panel), Event::Inspect(index)) => {
                panel.detail = if panel.detail.index() == Some(index) { Detail::Closed } else { Detail::Inspect(index) };
                return None;
            }
            (Phase::Open(panel), Event::Edit) => {
                let index = panel.detail.index()?;
                let tool = panel.snapshot.tools.get(index).filter(|t| t.group == NorthGroup::Local)?;
                let field = Box::new(TextEdit::new(current_definition(tool)));
                panel.detail = Detail::Edit { index, field, error: None };
                return None;
            }
            (Phase::Open(panel), Event::Restore) => {
                let tool = panel.snapshot.tools.get(panel.detail.index()?).filter(|t| t.group == NorthGroup::Local)?;
                NorthAction::Edit { name: tool.name.clone(), definition: None }
            }
            (Phase::Open(panel), Event::Group(group)) => {
                let mut disabled = panel.snapshot.disabled.clone();
                match group {
                    NorthGroup::Local => disabled.local = !disabled.local,
                    NorthGroup::Hosted => disabled.hosted = !disabled.hosted,
                }
                NorthAction::Filter(disabled)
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
                NorthAction::Filter(disabled)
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

fn dispatch(s: &mut dyn SettingsHost, event: Event, tx: &mut Tx) {
    tx.instant();
    if !matches!(event, Event::Refresh | Event::Inspect(_) | Event::Cancel) && !providers::require_writable(s) {
        return;
    }
    let Some(provider) = s.integrations(None).and_then(|list| list.first()) else { return };
    let Some(install) = provider.installation.as_ref().filter(|_| provider.id == "cohere-north") else { return };
    let installation = install.id.clone();
    let state = &mut s.settings_pages_mut().north_tools;
    let Some(action) = state.step(event) else { return };
    let request = SettingsRequest::NorthTools { installation, action, attempt: state.attempt };
    s.spawn_job(SettingsJob::ActiveServer(request));
}

pub(super) fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> El {
    let phase = &s.settings_pages().north_tools.phase;
    let pending = matches!(phase, Phase::Pending(_));
    let panel = match phase {
        Phase::Open(panel) | Phase::Pending(Some(panel)) => Some(panel),
        _ => None,
    };
    let locked = pending || panel.is_some_and(|panel| matches!(panel.detail, Detail::Edit { .. }));
    let editing = s.can_write() && !locked;
    let inspect = button(if panel.is_some() { "Refresh" } else { "Inspect tools" }, ButtonVariant::Neutral)
        .disabled(locked)
        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Refresh, tx))
        .build(&kit(p))
        .key("north-tools-inspect")
        .busy(pending);
    let reset = button("Reset to defaults", ButtonVariant::Neutral)
        .disabled(!editing)
        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Reset, tx))
        .build(&kit(p))
        .key("north-tools-reset");
    let mut body = col().w_full().padding(16.0).gap(12.0)
        .child(col().w_full().gap(4.0)
            .child(text("North tool diagnostics").font(NAME).color(p.text))
            .child(text("Changes apply across projects for this North account until you reset them or restart the server.")
                .font(BODY).color(p.muted).wrap()))
        .child(row().w_full().gap(8.0).flex_wrap().child(inspect).child(reset));
    if let Phase::Failed(error) = phase {
        return body.child(text(error.clone()).role("alert").font(BODY).color(p.danger).wrap());
    }
    let Some(panel) = panel else { return body };
    let snapshot = &panel.snapshot;
    let disabled = &snapshot.disabled;
    for (group, label, off) in [
        (NorthGroup::Local, "Local tools", disabled.local),
        (NorthGroup::Hosted, "North-hosted tools", disabled.hosted),
    ] {
        let toggle = crate::switch(p, &format!("north-group-{group:?}"), !off).label(label)
            .disabled(!editing)
            .on_press(move |s: &mut H, tx: &mut Tx| dispatch(s, Event::Group(group), tx));
        body = body.child(row().w_full().center_y().gap(12.0).min_h(28.0)
            .child(text(label).font(NAME).color(p.text).grow(1.0).shrink().wrap())
            .child(toggle));
    }
    if snapshot.modified > 0 {
        body = body.child(text(format!("Edited definitions: {}", snapshot.modified)).font(BODY).color(p.muted));
    }
    if snapshot.tools.is_empty() {
        let message = if snapshot.captured {
            "No tools were available for the last request."
        } else {
            "Send a message in a North chat, then refresh to see its tools."
        };
        return body.child(text(message).font(BODY).color(p.muted).wrap());
    }
    body = body.child(rule(0.5, p.border)).child(text("Last request").font(NAME).color(p.text));
    for (index, tool) in snapshot.tools.iter().enumerate() {
        let (group, off, names) = match tool.group {
            NorthGroup::Local => ("Local", disabled.local, &disabled.functions),
            NorthGroup::Hosted => ("North-hosted", disabled.hosted, &disabled.north),
        };
        let mut status = match tool.sent {
            Some(at) => format!("{group} · Sent as tools[{at}]"),
            None => format!("{group} · Not sent"),
        };
        if tool.edited.is_some() {
            status.push_str(" · Edited");
        }
        let toggle = crate::switch(p, &format!("north-tool-{index}"), !off && !names.contains(&tool.name))
            .label(format!("{group} {}", tool.name))
            .disabled(!editing || off)
            .on_press(move |s: &mut H, tx: &mut Tx| dispatch(s, Event::Tool(index), tx));
        let expanded = panel.detail.index() == Some(index);
        let show = button(if expanded { "Hide JSON" } else { "View JSON" }, ButtonVariant::GhostMuted)
            .disabled(locked)
            .on_press(move |s: &mut H, tx: &mut Tx| dispatch(s, Event::Inspect(index), tx))
            .build(&kit(p))
            .key(format!("north-json-{index}"));
        let title = col().grow(1.0).shrink().min_w(0.0).gap(4.0)
            .child(text(tool.name.clone()).font(NAME).color(p.text).wrap())
            .child(text(status).font(BODY).color(p.muted).wrap());
        body = body.child(row().w_full().center_y().gap(12.0).child(title).child(show).child(toggle));
        if expanded {
            let definition = tool.definition.clone();
            let key = format!("north-copy-{index}");
            let copy = button(if s.is_copied(&key) { "Copied" } else { "Copy last JSON" }, ButtonVariant::Neutral)
                .on_press(move |s: &mut H, tx: &mut Tx| {
                    tx.copy(definition.clone());
                    s.mark_copied(&key, tx);
                })
                .build(&kit(p));
            if let Detail::Edit { field, error, .. } = &panel.detail {
                body = body.child(editor::<H>(p, index, field, error.as_deref(), pending, s.can_write()));
            } else if tool.group == NorthGroup::Local {
                let edit = button("Edit JSON", ButtonVariant::Neutral)
                    .disabled(!editing)
                    .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Edit, tx))
                    .build(&kit(p)).key("north-edit");
                let mut actions = row().w_full().gap(8.0).flex_wrap().child(edit);
                if tool.edited.is_some() {
                    actions = actions.child(button("Reset definition", ButtonVariant::Neutral)
                        .disabled(!editing)
                        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Restore, tx))
                        .build(&kit(p)).key("north-restore"));
                }
                body = body.child(actions);
                let current = current_definition(tool);
                if current != tool.definition {
                    let label = if tool.edited.is_some() { "Saved definition" } else { "Default definition" };
                    body = body.child(text(label).font(NAME).color(p.text))
                        .child(json_preview::<H>(p, format!("north-current-{index}"), current));
                }
            }
            let label = if tool.sent.is_some() { "Last request" } else { "Not sent" };
            body = body.child(row().w_full().center_y().gap(8.0).flex_wrap()
                .child(text(label).font(NAME).color(p.text).grow(1.0))
                .child(copy))
                .child(json_preview::<H>(p, format!("north-last-{index}"), &tool.definition));
        }
    }
    body
}

const JSON_HEIGHT: f32 = 14.0 * 20.0;

fn json_preview<H: SettingsHost + 'static>(p: &Pal, key: String, definition: &str) -> El {
    let content = text(definition.to_owned()).w_full().font(BODY.mono()).color(p.text).wrap();
    scroller(key).build::<H>(p, col().w_full().max_h(JSON_HEIGHT), content)
}

fn editor<H: SettingsHost + 'static>(p: &Pal, index: usize, field: &TextEdit, error: Option<&str>, pending: bool, writable: bool) -> El {
    let input = opencode_ui::style::field(field, BODY.mono())
        .key("north-tool-definition")
        .w_full().min_h(JSON_HEIGHT)
        .spellcheck(false)
        .line_home_end(true)
        .color(p.text)
        .caret(p.text, p.selection)
        .selection_style(p.field_selection)
        .label_static("Local tool JSON")
        .disabled(pending || !writable)
        .on_edit_opt(|s: &mut H| s.settings_pages_mut().north_tools.field_mut());
    let scroll = scroller(format!("north-editor-{index}")).stable_gutter()
        .build::<H>(p, col().w_full().h(JSON_HEIGHT), input);
    let border = if error.is_some() { p.danger } else if field.focused { p.v2.border_focus } else { p.border_muted };
    let apply = button("Apply", ButtonVariant::Submit)
        .disabled(pending || !writable)
        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Apply, tx))
        .build(&kit(p)).key("north-apply").busy(pending);
    let cancel = button("Cancel", ButtonVariant::Neutral)
        .disabled(pending)
        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Cancel, tx))
        .build(&kit(p)).key("north-cancel");
    col().w_full().gap(8.0)
        .child(col().w_full().padding(8.0).radius(6.0).fill(p.bg_base).box_shadow(Pal::ring_in(border)).child(scroll))
        .children(error.map(|message| text(message.to_owned()).role("alert").font(BODY).color(p.danger).wrap()))
        .child(row().gap(8.0).child(apply).child(cancel))
}
