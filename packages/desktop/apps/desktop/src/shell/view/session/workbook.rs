//! Native recovery for the most recent completed workbook save in this chat.
//! Only tool metadata can offer the action. Assistant prose never creates a button.
use std::collections::VecDeque;

use opencode_kernel::Slot;
use opencode_kit::model::{Message, Part, ToolStatus};
use opencode_ui::focus::FocusExt;
use opencode_ui::toast::{Entry, ToastHost};
use rune::{El, TextStyle, Tx, row, text};
use session_view::timeline::MessageFooterInfo;

use super::stamps;
use crate::{App, Route, palette::Pal, status_toast};

const LABEL: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0);
const UNDO: &str = "Restore previous version";
const MAX_RESULTS: usize = 32;
const MAX_ID_BYTES: usize = 256;

#[derive(Clone, Copy)]
enum State {
    Pending,
    Settled(Settled),
}

#[derive(Clone, Copy)]
enum Settled {
    Restored,
    Changed,
    Stale,
}

#[derive(Clone, Copy)]
enum Failure {
    Busy,
    Spawn,
    Locked,
    ReadOnly,
    DiskFull,
    Missing,
    ArchiveMissing,
    ArchiveChanged,
    NoBackup,
    Unchanged,
    Unavailable,
    Unconfirmed,
}

struct RestoreResult {
    session: Box<str>,
    save: Box<str>,
    state: State,
}

enum Event<'a> {
    Start {
        session: &'a str,
        save: &'a str,
    },
    Complete {
        session: &'a str,
        save: &'a str,
        result: Result<Settled, Failure>,
    },
    Prune {
        stale: &'a [usize],
    },
}

enum Effect {
    None,
    Request,
    Complete(Option<Failure>),
    Notify(Failure),
    DropSlot,
}

static RESULTS: Slot<VecDeque<RestoreResult>> = Slot::new();
/// The message about the last failed try in each chat, so that the next try can close it.
static NOTICES: Slot<VecDeque<(Box<str>, u64)>> = Slot::new();

fn step(results: &mut VecDeque<RestoreResult>, event: Event<'_>) -> Effect {
    match event {
        Event::Start { session, save } => {
            if let Some(index) = results
                .iter()
                .position(|entry| entry.session.as_ref() == session)
            {
                if matches!(results[index].state, State::Pending)
                    || results[index].save.as_ref() == save
                {
                    return Effect::None;
                }
                results.remove(index);
            }
            if results.len() == MAX_RESULTS {
                let Some(oldest) = results
                    .iter()
                    .position(|entry| matches!(entry.state, State::Settled(_)))
                else {
                    return Effect::Notify(Failure::Busy);
                };
                results.remove(oldest);
            }
            results.push_back(RestoreResult {
                session: session.into(),
                save: save.into(),
                state: State::Pending,
            });
            Effect::Request
        }
        Event::Complete {
            session,
            save,
            result,
        } => {
            let Some(index) = results.iter().position(|entry| {
                entry.session.as_ref() == session
                    && entry.save.as_ref() == save
                    && matches!(entry.state, State::Pending)
            }) else {
                return Effect::None;
            };
            match result {
                Ok(outcome) => {
                    results[index].state = State::Settled(outcome);
                    Effect::Complete(None)
                }
                Err(failure) => {
                    results.remove(index);
                    Effect::Complete(Some(failure))
                }
            }
        }
        Event::Prune { stale } => {
            for index in stale.iter().rev() {
                results.remove(*index);
            }
            if results.is_empty() {
                return Effect::DropSlot;
            }
            if results.capacity() > results.len() * 4 {
                results.shrink_to(results.len() * 2);
            }
            Effect::None
        }
    }
}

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
            if matches!(entry.state, State::Pending) {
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
    if keep != 0 && stale.is_empty() && results.capacity() <= keep * 4 {
        return;
    }
    let effect = step(
        app.kernel.slots.get_mut(&RESULTS),
        Event::Prune { stale: &stale },
    );
    if matches!(effect, Effect::DropSlot) {
        app.kernel.slots.remove(&RESULTS);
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
                    && (entry.save.as_ref() == id || matches!(entry.state, State::Pending))
            })
        })
        .map(|entry| entry.state);
    let label = match outcome {
        Some(State::Pending) => "Restoring…",
        Some(State::Settled(Settled::Restored)) => "Previous version restored",
        Some(State::Settled(Settled::Changed)) => "Nothing was restored. Newer edits were kept.",
        Some(State::Settled(Settled::Stale)) => {
            "Nothing was restored. This save is no longer current."
        }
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
    match step(
        app.kernel.slots.get_or_default(&RESULTS),
        Event::Start { session, save: id },
    ) {
        Effect::Request => {
            tx.instant();
            close_notice(app, session);
        }
        Effect::Notify(failure) => {
            tx.instant();
            notify(app, session, failure);
            return;
        }
        _ => return,
    }
    let (request_session, request_save) = (session.to_owned(), id.to_owned());
    // A server checkout may be refit while the write is running. Its response
    // must still be able to settle the window-owned pending entry.
    let deliver = app.deliverer();
    if rune::task::spawn("workbook-restore", move || {
        let response = server.restore_workbook(&request_session, &request_save);
        let result = match response.as_ref().ok().and_then(|v| v["status"].as_str()) {
            Some("restored") => Ok(Settled::Restored),
            Some("changed") => Ok(Settled::Changed),
            Some("stale") => Ok(Settled::Stale),
            Some("locked") => Err(Failure::Locked),
            Some("readonly") => Err(Failure::ReadOnly),
            Some("full") => Err(Failure::DiskFull),
            Some("missing") => Err(Failure::Missing),
            Some("archive-missing") => Err(Failure::ArchiveMissing),
            Some("archive-changed") => Err(Failure::ArchiveChanged),
            Some("backup") => Err(Failure::NoBackup),
            Some("unchanged") => Err(Failure::Unchanged),
            Some("unavailable") => Err(Failure::Unavailable),
            _ => Err(Failure::Unconfirmed),
        };
        deliver(Box::new(move |app: &mut App, tx: &mut Tx| {
            complete(app, tx, &request_session, &request_save, result);
        }));
    })
    .is_err()
    {
        complete(app, tx, session, id, Err(Failure::Spawn));
    }
}

fn complete(
    app: &mut App,
    tx: &mut Tx,
    session: &str,
    save: &str,
    result: Result<Settled, Failure>,
) {
    let Some(results) = app.kernel.slots.try_get_mut(&RESULTS) else {
        return;
    };
    if let Effect::Complete(failure) = step(
        results,
        Event::Complete {
            session,
            save,
            result,
        },
    ) {
        tx.instant();
        if let Some(failure) = failure {
            notify(app, session, failure);
        }
        prune_workbook_restores(app);
    }
}

fn close_notice(app: &mut App, session: &str) {
    let Some(notices) = app.kernel.slots.try_get_mut(&NOTICES) else {
        return;
    };
    let Some(index) = notices.iter().position(|(of, _)| of.as_ref() == session) else {
        return;
    };
    let closed = notices.remove(index);
    if notices.is_empty() {
        app.kernel.slots.remove(&NOTICES);
    }
    if let Some((_, id)) = closed {
        status_toast::dismiss_id(app, id);
    }
}

fn notify(app: &mut App, session: &str, failure: Failure) {
    let message = match failure {
        Failure::Busy => "Wait for a workbook restore to finish and try again.",
        Failure::Spawn => "Could not start the workbook restore. Try again.",
        Failure::Locked => {
            "Nothing was restored. Close the workbook in Excel or LibreOffice and try again. If nobody has it open, delete its lock file (~$ or .~lock) in the same folder."
        }
        Failure::ReadOnly => {
            "Nothing was restored. The Q&A log or its folder is read-only, or you don't have permission for it."
        }
        Failure::DiskFull => "Nothing was restored. The disk is full.",
        Failure::Missing => {
            "Nothing was restored. The Q&A log or its folder can't be found. It may have been moved or deleted."
        }
        Failure::ArchiveMissing => {
            "Nothing was restored. The copy in the Archive folder is gone. If someone moved or renamed it, put it back and try again."
        }
        Failure::ArchiveChanged => {
            "Nothing was restored. The copy in the Archive folder was changed after the save."
        }
        Failure::NoBackup => {
            "Nothing was restored. The app's copy of the earlier version is gone or damaged. Look for an earlier version in the Archive folder beside the log."
        }
        Failure::Unchanged => "Nothing was restored. The Q&A log is unchanged. Try again.",
        Failure::Unavailable => "Nothing was restored. The workbook could not be verified.",
        Failure::Unconfirmed => {
            "Could not confirm the result. Check the workbook before trying again."
        }
    };
    let (title, description) =
        status_toast::noted(app, "Restore unavailable".into(), message.into());
    let id = status_toast::show(app, Entry::new(title, description, true), None);
    app.announce_urgent();
    let notices = app.kernel.slots.get_or_default(&NOTICES);
    notices.retain(|(of, _)| of.as_ref() != session);
    if notices.len() == MAX_RESULTS {
        notices.pop_front();
    }
    notices.push_back((session.into(), id));
}
