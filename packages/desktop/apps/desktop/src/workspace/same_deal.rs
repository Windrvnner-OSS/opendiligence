//! One folder can have several addresses: a mapped drive and its server's path, or
//! `/Volumes/Deals-1` after a remount. The server opens the one deal kept in it whichever was used
//! (`experimental.project.open`, behind `same_deal`), and this says when that moved the deal.
//!
//! The only question is about a deal whose old address now has another folder. It is a toast with
//! one answer. Closing it decides nothing, so opening the folder again asks again.

use std::time::Duration;

use opencode_kit::path;
use rune::Tx;
use rune::machine::Effects;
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

/// Where opening one folder stands. It travels with the folder's request, so two never mix.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    /// The folder was opened, or the user answered, and the server looks for its deal.
    Looking,
    /// A running chat holds the move back: the same request is sent again until it ends.
    Waiting,
    /// The deal is open, or only the user can go on.
    Settled,
}

/// What the server answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Event {
    Moved,
    Combined,
    /// A chat runs in one of the deals.
    Busy,
    /// The old address now has a different folder.
    Unsure,
    /// The deal is where it was.
    Kept,
    /// The request worked, but not this part of it.
    Unanswered,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Effect {
    SayMoved,
    SayCombined,
    SayWaiting,
    SayFailed,
    Ask,
    /// Hides the entry an address without a deal of its own left in the list.
    HideEmpty,
    LookAgain,
}

impl Event {
    fn of(found: &Value) -> Event {
        match found["status"].as_str() {
            Some("moved") => Event::Moved,
            Some("combined") => Event::Combined,
            Some("waiting") => Event::Busy,
            Some("ask") => Event::Unsure,
            Some(_) => Event::Kept,
            None => Event::Unanswered,
        }
    }
}

fn step(state: &mut State, event: Event) -> Effects<Effect> {
    let from = std::mem::replace(state, if event == Event::Busy { State::Waiting } else { State::Settled });
    match (from, event) {
        (State::Settled, _) => {
            *state = State::Settled;
            Effects::none()
        }
        (State::Looking, Event::Busy) => Effects::two(Effect::SayWaiting, Effect::LookAgain),
        // The notice already said it waits.
        (State::Waiting, Event::Busy) => Effects::one(Effect::LookAgain),
        (_, Event::Moved) => Effects::one(Effect::SayMoved),
        (_, Event::Combined) => Effects::one(Effect::SayCombined),
        (_, Event::Unsure) => Effects::one(Effect::Ask),
        (_, Event::Kept) => Effects::one(Effect::HideEmpty),
        (_, Event::Unanswered) => Effects::one(Effect::SayFailed),
    }
}

/// A folder being opened.
#[derive(Clone, Debug)]
struct Folder {
    directory: String,
    /// Where a draft that should follow the deal is now.
    shown: String,
    /// The user's, when they had been asked.
    answer: Option<Value>,
    state: State,
}

/// `directory` was opened and the window shows the address the server answered: says what
/// happened to its deal. An older server answers nothing.
pub(crate) fn opened(app: &mut App, directory: &str, found: &Value, tx: &mut Tx) {
    if found.is_null() {
        return;
    }
    let folder = Folder {
        directory: directory.to_owned(),
        shown: directory.to_owned(),
        answer: None,
        state: State::Looking,
    };
    advance(app, folder, found, tx);
}

pub(crate) fn answered(app: &App, answer: Answer) {
    let folder = Folder {
        shown: answer.directory.clone(),
        directory: answer.directory,
        answer: Some(json!({ "previousID": answer.previous, "same": answer.same })),
        state: State::Looking,
    };
    look(app, folder, Duration::ZERO);
}

/// Opens the folder again after `delay`. Nothing the user looks at changes while it waits.
fn look(app: &App, folder: Folder, delay: Duration) {
    app.job_after(delay, move |server| {
        let result = server.open_project(&folder.directory, folder.answer.as_ref());
        Box::new(move |app: &mut App, tx: &mut Tx| match result {
            Err(error) => status_toast::from_wire(app, error),
            Ok((location, projects, found)) => {
                let still = folder.state == State::Waiting && Event::of(&found) == Event::Busy;
                if !still && !found.is_null() {
                    app.apply_project_opened(&folder.shown, location, projects, None, tx);
                }
                advance(app, folder, &found, tx);
            }
        }) as Apply
    });
}

fn advance(app: &mut App, mut folder: Folder, found: &Value, tx: &mut Tx) {
    let kept = found["directory"].as_str().unwrap_or(&folder.directory).to_owned();
    let previous = &found["previous"][0];
    let old = previous["canonical"].as_str().unwrap_or_default();
    let name = previous["name"].as_str().unwrap_or_else(|| path::basename(old));
    for effect in step(&mut folder.state, Event::of(found)) {
        match effect {
            Effect::SayMoved => {
                hide_joined(app, found, tx);
                // Without the user's answer, a deal moves only when its old address couldn't be reached.
                let reason = if folder.answer.is_none() {
                    format!("{old} couldn't be reached. If the folder is there again later, both addresses open this deal.")
                } else {
                    String::new()
                };
                status_toast::say(app, format!("{name} is now at {kept}"), reason);
            }
            Effect::SayCombined => {
                hide_joined(app, found, tx);
                let stays = deal_name(app, &kept);
                status_toast::say(
                    app,
                    combined_title(found, &stays),
                    format!("All chats are in {stays} at {kept}, with the file access and Q&A setup you changed last."),
                );
            }
            Effect::SayWaiting => status_toast::say(
                app,
                format!("{name} has a chat running"),
                format!("The deal moves to {} when it ends.", folder.directory),
            ),
            Effect::SayFailed => status_toast::say(app, "Could not move the deal", "Open the folder again to retry."),
            Effect::Ask => ask(app, &folder.directory, previous, name, old),
            Effect::HideEmpty => {
                // The deal is kept at another address, so an entry for this one would be empty.
                let empty = app
                    .projects
                    .iter()
                    .find(|p| !path::same(&folder.directory, &kept) && path::same(&p.directory, &folder.directory))
                    .map(|p| p.id.clone());
                if let Some(id) = empty {
                    app.hide_project(&id, tx);
                }
            }
            Effect::LookAgain => {
                let shown = kept.clone();
                look(app, Folder { shown, ..folder.clone() }, RETRY);
            }
        }
    }
}

fn deal_name(app: &App, directory: &str) -> String {
    let project = app.projects.iter().find(|p| path::same(&p.directory, directory));
    project.map_or_else(|| path::basename(directory).to_owned(), crate::settings::pages::projects::name)
}

/// Names every deal that is now part of the one called `stays`.
fn combined_title(found: &Value, stays: &str) -> String {
    let mut names = Vec::new();
    for deal in found["previous"].as_array().into_iter().flatten() {
        let name = deal["name"].as_str().unwrap_or_else(|| path::basename(deal["canonical"].as_str().unwrap_or_default()));
        if name != stays && !names.contains(&name) {
            names.push(name);
        }
    }
    match names.as_slice() {
        // The same folder name at several addresses.
        [] => format!("{stays}: chats from all its addresses are together"),
        [name] => format!("{name} and {stays} are now one deal"),
        [first @ .., last] => format!("{}, {last} and {stays} are now one deal", first.join(", ")),
    }
}

fn hide_joined(app: &mut App, found: &Value, tx: &mut Tx) {
    let joined = found["previous"].as_array().into_iter().flatten();
    for id in joined.filter_map(|deal| deal["projectID"].as_str()) {
        app.hide_project(id, tx);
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
