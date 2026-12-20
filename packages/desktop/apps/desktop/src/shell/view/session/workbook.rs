//! Native recovery for the most recent completed workbook save in this chat.
//! Only tool metadata can offer the action. Assistant prose never creates a button.
use std::collections::VecDeque;

use opencode_kernel::Slot;
use opencode_kit::model::{Message, Part, ToolStatus};
use opencode_ui::focus::FocusExt;
use rune::{El, TextStyle, Tx, row, text};
use session_view::timeline::MessageFooterInfo;

use super::stamps;
use crate::{App, Route, palette::Pal, status_toast};

const LABEL: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0);
const UNDO: &str = "Restore previous version";
const MAX_RESULTS: usize = 32;
const MAX_ID_BYTES: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Pending,
    Restored,
    Changed,
    Stale,
}

struct RestoreResult {
    session: Box<str>,
    save: Box<str>,
    outcome: Outcome,
}

static RESULTS: Slot<VecDeque<RestoreResult>> = Slot::new();

pub(crate) fn prune_workbook_restores(app: &mut App) {
    let Some(results) = app.kernel.slots.try_untracked(&RESULTS) else {
        return;
    };
    let route = rune::Tracked::untracked(&app.route);
    let tabs = rune::Tracked::untracked(&app.tabs);
    let stale: Vec<_> = results
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| {
            if entry.outcome == Outcome::Pending {
                return None;
            }
            let open = app.ancestors(&entry.session).any(|id| {
                matches!(route, Route::Session { id: shown, .. } if shown == id)
                    || tabs.iter().any(|tab| !tab.is_draft() && tab.id == id)
            });
            (!open).then_some(index)
        })
        .collect();
    let keep = results.len() - stale.len();
    if keep == 0 {
        app.kernel.slots.remove(&RESULTS);
    } else if !stale.is_empty() || results.capacity() > keep * 4 {
        let results = app.kernel.slots.get_mut(&RESULTS);
        for index in stale.into_iter().rev() {
            results.remove(index);
        }
        if results.capacity() > results.len() * 4 {
            results.shrink_to(results.len() * 2);
        }
    }
}

#[cfg(feature = "perf-monitor")]
pub(crate) fn workbook_restore_bytes(app: &App) -> usize {
    let Some(results) = app.kernel.slots.try_untracked(&RESULTS) else {
        return 0;
    };
    results.capacity() * std::mem::size_of::<RestoreResult>()
        + results
            .iter()
            .map(|entry| entry.session.len() + entry.save.len())
            .sum::<usize>()
}

pub(super) fn version(app: &App, session: &str) -> u64 {
    let Some((message, part)) = stamps::last_save(app, session) else {
        return 0;
    };
    let slots = &app.kernel.slots;
    let changes = slots
        .try_untracked(&RESULTS)
        .map_or(0, |_| slots.version(&RESULTS));
    1 + ((message as u64) << 32) + ((part as u64) << 16) + changes
}

pub(super) fn action(app: &App, p: &Pal, info: &MessageFooterInfo<'_>) -> Option<El> {
    if !info.completed || !app.can_write() || !app.live_server_ref()?.is_local() {
        return None;
    }
    let session = info.session_id;
    let (mi, pi) = stamps::last_save(app, session)?;
    let t = rune::Tracked::untracked(&app.transcripts).get(session)?;
    let start = t.hot_index_of(info.message_id)?;
    if mi < start
        || t.next_turn_boundary_from(start)
            .is_some_and(|end| mi >= end)
    {
        return None;
    }
    let Message::Assistant(step) = t.messages.get(mi)? else {
        return None;
    };
    let Part::Tool(tool) = step.parts.get(pi)? else {
        return None;
    };
    if tool.name != "qa_write" || tool.status != ToolStatus::Completed {
        return None;
    }
    let metadata = tool.payload.metadata();
    let save = &metadata["restore"];
    let id = save["id"].as_str()?;
    let file = save["file"].as_str()?;
    if session.len() > MAX_ID_BYTES || id.len() > MAX_ID_BYTES {
        return None;
    }
    let outcome = app
        .kernel
        .slots
        .try_untracked(&RESULTS)
        .and_then(|results| {
            results.iter().find(|entry| {
                entry.session.as_ref() == session
                    && (entry.save.as_ref() == id || entry.outcome == Outcome::Pending)
            })
        })
        .map(|entry| entry.outcome);
    let label = match outcome {
        Some(Outcome::Pending) => "Restoring…",
        Some(Outcome::Restored) => "Previous version restored",
        Some(Outcome::Changed) => "Nothing was restored. Newer edits were kept.",
        Some(Outcome::Stale) => "Nothing was restored. This save is no longer current.",
        None => UNDO,
    };
    let face = row()
        .key("workbook-restore")
        .h(30.0)
        .px(10.0)
        .center_y()
        .radius(6.0)
        .child(text(label).font(LABEL).color(p.text));
    let control = if outcome.is_some() {
        face
    } else {
        let session = session.to_owned();
        let id = id.to_owned();
        face.role("button")
            .label_static(UNDO)
            .focus_default(p)
            .fill(p.hover)
            .hover(p.pressed)
            .on_press(move |app: &mut App, tx: &mut Tx| restore(app, &session, &id, tx))
    };
    Some(
        row().w_full().gap(8.0).center_y().child(control).child(
            text(file.to_owned())
                .font(LABEL)
                .color(p.muted)
                .grow(1.0)
                .truncate(),
        ),
    )
}

fn restore(app: &mut App, session: &str, id: &str, tx: &mut Tx) {
    if !app.can_write() || session_view::TimelineHost::displayed_session_id(app) != Some(session) {
        return;
    }
    let Some(server) = app
        .live_server_ref()
        .filter(|server| server.is_local())
        .cloned()
    else {
        return;
    };
    let results = app.kernel.slots.get_or_default(&RESULTS);
    if let Some(index) = results
        .iter()
        .position(|entry| entry.session.as_ref() == session)
    {
        if results[index].outcome == Outcome::Pending || results[index].save.as_ref() == id {
            return;
        }
        results.remove(index);
    }
    if results.len() == MAX_RESULTS {
        let Some(oldest) = results
            .iter()
            .position(|entry| entry.outcome != Outcome::Pending)
        else {
            tx.instant();
            status_toast::fail(
                app,
                "Restore unavailable",
                "Wait for a workbook restore to finish and try again.",
            );
            return;
        };
        results.remove(oldest);
    }
    tx.instant();
    results.push_back(RestoreResult {
        session: session.into(),
        save: id.into(),
        outcome: Outcome::Pending,
    });
    let (session, id) = (session.to_owned(), id.to_owned());
    // A server checkout may be refit while the write is running. Its response
    // must still be able to settle the window-owned pending entry.
    let deliver = app.deliverer();
    if rune::task::spawn("workbook-restore", move || {
        let path = format!("/api/experimental/session/{session}/workbook/restore");
        let result = server.write("POST", &path, Some(serde_json::json!({ "saveID": id })));
        deliver(Box::new(move |app: &mut App, tx: &mut Tx| {
            tx.instant();
            let Some(results) = app.kernel.slots.try_get_mut(&RESULTS) else { return };
            let Some(index) = results.iter().position(|entry| {
                entry.session.as_ref() == session.as_str()
                    && entry.save.as_ref() == id.as_str()
                    && entry.outcome == Outcome::Pending
            }) else {
                return;
            };
            match result.as_ref().ok().and_then(|v| v["status"].as_str()) {
                Some("restored") => results[index].outcome = Outcome::Restored,
                Some("changed") => results[index].outcome = Outcome::Changed,
                Some("stale") => results[index].outcome = Outcome::Stale,
                other => {
                    results.remove(index);
                    let message = match other {
                        Some("locked") => {
                            "Nothing was restored. Close the workbook in Excel or LibreOffice and try again."
                        }
                        Some("unavailable") => {
                            "Nothing was restored. The workbook or its private backup could not be verified."
                        }
                        _ => {
                            "Could not confirm the result. Check the workbook before trying again."
                        }
                    };
                    status_toast::fail(app, "Restore unavailable", message);
                }
            }
            prune_workbook_restores(app);
        }));
    }).is_err() {
        app.kernel.slots.get_mut(&RESULTS).pop_back();
        prune_workbook_restores(app);
        status_toast::fail(app, "Restore unavailable", "Could not start the workbook restore. Try again.");
    }
}
