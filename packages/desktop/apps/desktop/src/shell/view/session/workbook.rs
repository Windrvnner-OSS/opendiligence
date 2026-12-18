//! Native recovery for the most recent completed workbook save in this chat.
//! Only tool metadata can offer the action. Assistant prose never creates a button.
use std::collections::HashMap;

use opencode_kernel::Slot;
use opencode_kit::model::{Message, Part, ToolStatus};
use opencode_ui::focus::FocusExt;
use rune::{El, TextStyle, Tx, row, text};
use session_view::timeline::MessageFooterInfo;

use super::stamps;
use crate::{App, palette::Pal, status_toast};

const LABEL: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0);
const UNDO: &str = "Restore previous version";

#[derive(Clone, Copy)]
enum Outcome {
    Pending,
    Restored,
    Changed,
    Stale,
}

static RESULTS: Slot<HashMap<String, (String, Outcome)>> = Slot::new();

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
    let outcome = app
        .kernel
        .slots
        .try_untracked(&RESULTS)
        .and_then(|results| results.get(session))
        .filter(|(saved, _)| saved == id)
        .map(|(_, state)| *state);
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
    if !app.can_write()
        || !app.live_server_ref().is_some_and(|server| server.is_local())
        || session_view::TimelineHost::displayed_session_id(app) != Some(session)
    {
        return;
    }
    let results = app.kernel.slots.get_or_default(&RESULTS);
    if results.get(session).is_some_and(|(save, _)| save == id) {
        return;
    }
    tx.instant();
    results.insert(session.to_owned(), (id.to_owned(), Outcome::Pending));
    let (session, id) = (session.to_owned(), id.to_owned());
    app.job(move |server| {
        let path = format!("/api/session/{session}/workbook/restore");
        let result = server.write("POST", &path, Some(serde_json::json!({ "saveID": id })));
        Box::new(move |app: &mut App, tx: &mut Tx| {
            tx.instant();
            let results = app.kernel.slots.get_or_default(&RESULTS);
            let Some((pending, outcome)) = results.get_mut(&session) else {
                return;
            };
            if pending != &id {
                return;
            }
            match result.as_ref().ok().and_then(|v| v["status"].as_str()) {
                Some("restored") => *outcome = Outcome::Restored,
                Some("changed") => *outcome = Outcome::Changed,
                Some("stale") => *outcome = Outcome::Stale,
                other => {
                    results.remove(&session);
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
        })
    });
}
