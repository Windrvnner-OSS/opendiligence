//! Settings › Preferences › Your instructions and settings, in the installed app: the folder the
//! service reads the user's own `AGENTS.md` and `opencode.json` from, and what is wrong with them.

use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, Tx, col, text};
use rune_kit::ButtonVariant;
use serde_json::Value;

use super::BODY;
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};
use crate::{list, setting_with};

const MODEL_CHOICES: &str = "Your model choices couldn't be read. Please choose them again in Settings → Roles.";

/// The folder and the problems the service last reported (`GET /api/config`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OwnFiles {
    folder: String,
    /// The instruction files and addresses the chats follow.
    followed: Vec<String>,
    problems: Vec<String>,
}

impl OwnFiles {
    /// The user's folder is the lowest layer, so it comes before one an administrator manages.
    pub fn parse(entries: &[Value]) -> Option<Self> {
        let folders: Vec<&Value> = entries.iter().filter(|entry| entry["type"] == "directory").collect();
        let lines = |field: &str| -> Vec<String> {
            let lists = folders.iter().filter_map(|entry| entry["experimental"][field].as_array());
            lists.flatten().filter_map(|line| line.as_str().map(str::to_owned)).collect()
        };
        // The model choices are the app's own file, so its name says nothing to the user.
        let problems = lines("problems").into_iter().map(|line| if super::roles::unread(&line) { MODEL_CHOICES.to_owned() } else { line }).collect();
        Some(Self { folder: folders.first()?["path"].as_str()?.to_owned(), followed: lines("instructions"), problems })
    }
}

/// Reads them when the service connects, when its settings or instruction files change, and when
/// the page opens.
pub fn load(s: &mut dyn SettingsHost) {
    if cfg!(not(target_arch = "wasm32")) {
        s.spawn_job(SettingsJob::ActiveServer(SettingsRequest::LoadOwnFiles));
    }
}

/// A new problem also shows as a notice: the user edits these files outside the app.
pub fn loaded(s: &mut dyn SettingsHost, next: OwnFiles, tx: &mut Tx) {
    tx.instant();
    let last = s.settings_pages_mut().own_files.replace(next.clone());
    if !next.problems.is_empty() && last.is_none_or(|last| last.problems != next.problems) {
        s.toast_fail("Check your settings".into(), next.problems.join("\n"));
    }
}

fn open(s: &mut dyn SettingsHost) {
    let Some(folder) = s.settings_pages().own_files.as_ref().map(|own| own.folder.clone()) else { return };
    if let Err(error) = s.reveal_path(&folder) {
        s.toast_fail("The folder can't be opened".into(), error);
    }
}

/// Shows the folder, once it is known. Skills go in its `skills` folder.
pub fn folder_button<H: SettingsHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    s.settings_pages().own_files.as_ref()?;
    Some(button(s.reveal_label(), ButtonVariant::Neutral).on_press(|s: &mut H, _: &mut Tx| open(s)).build(&kit(p)).key("settings-own-files-open"))
}

pub fn section<H: SettingsHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let own = s.settings_pages().own_files.as_ref()?;
    let line = |words: &str| text(words.to_owned()).font(BODY).color(p.muted).wrap();
    let about = col()
        .gap(8.0)
        .child(line("Put an AGENTS.md file with your standing instructions in this folder. Every chat follows it. Your other OpenCode settings go in opencode.json. They can't change the AI provider."))
        .children(own.followed.iter().map(|path| line(&format!("Following {path}")).color(p.text)))
        .children(own.problems.iter().map(|problem| line(problem).color(p.danger)));
    let row = setting_with(p, "settings-own-files", "Your instructions and settings", about, folder_button(s, p)?, false);
    Some(super::section(p, "settings-own-files-section", None, list(p, "settings-own-files-list", vec![row])))
}
