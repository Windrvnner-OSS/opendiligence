//! One folder can have several addresses: a mapped drive and its server's path, or
//! `/Volumes/Deals-1` after a remount. The server opens the one deal kept in it whichever was used
//! (`experimental.project.open`, behind `same_deal`), and this says when that moved the deal.
//!
//! The only question is about a deal whose old address now has another folder. It is a toast with
//! one answer. Closing it decides nothing, so opening the folder again asks again.

use std::time::Duration;

use opencode_kit::path;
use rune::Tx;
use serde_json::{Value, json};

use crate::App;
use crate::jobs::Apply;
use crate::status_toast::{self, DesktopToastAction, Entry, ToastButton};

/// How often a move that waits for a running chat is tried again.
const RETRY: Duration = Duration::from_secs(10);

/// The user's answer to whether the deal known as `previous` is the one in `directory`.
#[derive(Clone, Debug)]
pub struct Answer {
    directory: String,
    previous: String,
    same: bool,
}

#[cfg(feature = "perf-monitor")]
impl Answer {
    pub(crate) fn estimated_bytes(&self) -> usize {
        self.directory.capacity() + self.previous.capacity()
    }
}

/// `directory` was opened and the window shows the address the server answered: says what
/// happened to its deal. `answer` is the user's, when they had been asked.
pub(crate) fn opened(
    app: &mut App,
    directory: &str,
    found: &Value,
    answer: Option<Value>,
    tx: &mut Tx,
) {
    let (Some(kept), Some(status)) = (found["directory"].as_str(), found["status"].as_str()) else {
        return;
    };
    let previous = &found["previous"][0];
    let old = previous["canonical"].as_str().unwrap_or_default();
    let name = previous["name"]
        .as_str()
        .unwrap_or_else(|| path::basename(old));
    match status {
        "moved" | "combined" => {
            let joined = found["previous"].as_array().into_iter().flatten();
            for id in joined.filter_map(|deal| deal["projectID"].as_str()) {
                app.hide_project(id, tx);
            }
            let (title, more) = if status == "moved" {
                (format!("{name} is now at {kept}"), String::new())
            } else {
                (
                    format!("{name}: chats from both addresses are together"),
                    format!("The deal is at {kept}, with the file access and Q&A setup you changed last."),
                )
            };
            status_toast::say(app, title, more);
        }
        "waiting" => {
            status_toast::say(
                app,
                format!("{name} has a chat running"),
                format!("The deal moves to {directory} when it ends."),
            );
            reopen(app, directory.to_owned(), kept.to_owned(), answer, RETRY);
        }
        "ask" => ask(app, directory, previous, name, old),
        _ => {
            // The deal is kept at another address, so an entry for this one would be empty.
            let empty = app
                .projects
                .iter()
                .find(|p| !path::same(directory, kept) && path::same(&p.directory, directory))
                .map(|p| p.id.clone());
            if let Some(id) = empty {
                app.hide_project(&id, tx);
            }
        }
    }
}

fn ask(app: &mut App, directory: &str, previous: &Value, name: &str, old: &str) {
    let Some(id) = previous["projectID"].as_str() else {
        return;
    };
    let answer = |same| {
        DesktopToastAction::SameDeal(Answer {
            directory: directory.to_owned(),
            previous: id.to_owned(),
            same,
        })
    };
    let question = format!(
        "This folder has the files of {name}, but {old} is now a different folder. Move the deal's chats, file access, tracked changes and Q&A setup here?"
    );
    let entry = Entry {
        buttons: vec![
            ToastButton::primary("Move here", answer(true)).with_key("toast-same-deal-yes"),
            ToastButton::secondary("Keep separate", answer(false)).with_key("toast-same-deal-no"),
        ],
        ..Entry::new("Same deal?", Some(question), true)
    };
    status_toast::show(app, entry, None);
}

pub(crate) fn answered(app: &App, answer: Answer) {
    let said = json!({ "previousID": answer.previous, "same": answer.same });
    let shown = answer.directory.clone();
    reopen(app, answer.directory, shown, Some(said), Duration::ZERO);
}

/// Opens `directory` again after `delay`. A draft still in `shown` follows the deal, and nothing
/// else the user looks at changes.
fn reopen(app: &App, directory: String, shown: String, answer: Option<Value>, delay: Duration) {
    app.job_after(delay, move |server| {
        let result = server.open_project(&directory, answer.as_ref());
        Box::new(move |app: &mut App, tx: &mut Tx| match result {
            Err(error) => status_toast::from_wire(app, error),
            Ok((_, _, found)) if found.is_null() => status_toast::say(
                app,
                "Could not move the deal",
                "Open the folder again to retry.",
            ),
            // The notice already said it waits.
            Ok((_, _, found)) if found["status"] == "waiting" && !delay.is_zero() => {
                reopen(app, directory, shown, answer, delay);
            }
            Ok((location, projects, found)) => {
                app.apply_project_opened(&shown, location, projects, None, tx);
                opened(app, &directory, &found, answer, tx);
            }
        }) as Apply
    });
}
