//! Settings › Preferences › Your instructions and settings, in the installed app: the folder the
//! service reads the user's own `AGENTS.md`, `opencode.json` and skills from, and what is wrong with them.

use std::path::{MAIN_SEPARATOR, PathBuf};

use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, Tx, col, text};
use rune_kit::ButtonVariant;
use serde_json::Value;

use super::BODY;
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};
use crate::{list, setting_with};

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
        let lines = |field: &str| {
            let lists = folders.iter().filter_map(|entry| entry["experimental"][field].as_array());
            lists.flatten().filter_map(|line| line.as_str().map(str::to_owned)).collect()
        };
        let mut own = Self { folder: folders.first()?["path"].as_str()?.to_owned(), followed: lines("instructions"), problems: Vec::new() };
        own.problems = lines("problems").iter().map(|problem| own.short(problem)).collect();
        Some(own)
    }

    /// `words` with the paths in the folder given from there, because its own path is long.
    pub fn short(&self, words: &str) -> String {
        words.replace(&format!("{}{MAIN_SEPARATOR}", self.folder), "")
    }
}

/// Reads them when the service connects, when its settings, instruction files or skills change, and when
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
        let more = match next.problems.len() {
            1 => String::new(),
            n => format!("\nSettings → Preferences lists all {n} things to correct."),
        };
        s.toast_fail("Check your settings and skills".into(), format!("{}{more}", next.problems[0]));
    }
}

/// `inside` names a folder in it, which is made when it isn't there yet.
fn open(s: &mut dyn SettingsHost, inside: Option<&str>) {
    let Some(mut folder) = s.settings_pages().own_files.as_ref().map(|own| PathBuf::from(&own.folder)) else { return };
    folder.extend(inside);
    let made = inside.map_or(Ok(()), |_| std::fs::create_dir_all(&folder).map_err(|error| error.to_string()));
    let folder = folder.display().to_string();
    if let Err(error) = made.and_then(|()| s.reveal_path(&folder)) {
        s.toast_fail("The folder can't be opened".into(), format!("{folder}: {error}"));
    }
}

/// Shows the folder, or the one `inside` it, once it is known.
pub fn folder_button<H: SettingsHost + 'static>(s: &H, p: &Pal, inside: Option<&'static str>) -> Option<El> {
    s.settings_pages().own_files.as_ref()?;
    Some(button(s.reveal_label(), ButtonVariant::Neutral).on_press(move |s: &mut H, _: &mut Tx| open(s, inside)).build(&kit(p)).key("settings-own-files-open"))
}

pub fn section<H: SettingsHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let own = s.settings_pages().own_files.as_ref()?;
    let line = |words: &str| text(words.to_owned()).font(BODY).color(p.muted).wrap();
    let about = col()
        .gap(8.0)
        .child(line("Put an AGENTS.md file with your standing instructions in this folder. Every chat follows it. Your other OpenCode settings go in opencode.json. They can't change the AI provider."))
        .child(line("MCP servers go under mcp in opencode.json. A local server starts in this folder, not in the deal folder. The assistant can use every tool of a server without asking you first."))
        .children(own.followed.iter().map(|path| line(&format!("Following {path}")).color(p.text)))
        .children(own.problems.iter().map(|problem| line(problem).color(p.danger)));
    let row = setting_with(p, "settings-own-files", "Your instructions and settings", about, folder_button(s, p, None)?, false);
    Some(super::section(p, "settings-own-files-section", None, list(p, "settings-own-files-list", vec![row])))
}
