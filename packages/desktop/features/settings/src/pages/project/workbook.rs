//! The project selection owns the saved destination. Choosing a path here only
//! drafts a binding. Core checks grants and file identity before any write.
use std::path::{Component, Path};
use std::sync::Arc;

use opencode_kit::project::{ProjectSelection, SelectedSheet};
use opencode_ui::palette::Pal;
use rune::{El, FileDialogOptions, FileDialogResult, Tx, col, row, text};
use serde_json::{Value, json};

use super::access::{self, Access};
use super::{COPY, SettingsHost, TITLE, active_project_id, patch, qa_dialog};
use crate::pages::{Page, ghost_button};

#[derive(Default)]
pub(super) enum Draft {
    #[default]
    Saved,
    New(String),
}

fn xlsx(file: &str) -> bool {
    Path::new(file)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("xlsx"))
}

fn allowed(selection: &ProjectSelection, file: &str, create: bool) -> bool {
    if !xlsx(file)
        || file.contains(['\\', ':'])
        || file.chars().any(char::is_control)
        || file.split('/').any(|part| matches!(part, "" | "." | ".."))
    {
        return false;
    }
    match file.split_once('/') {
        Some((folder, _)) => selection.folders.iter().any(|name| name == folder),
        None => !create && selection.files.iter().any(|name| name == file),
    }
}

/// Where a new log starts. The app selects the Archive folder it creates, but a new log doesn't belong there.
fn new_log_folder(selection: &ProjectSelection) -> Option<&String> {
    selection.folders.iter().find(|name| !is_archive_folder(name))
}

/// The same names as `isArchiveFolder` in `packages/core/src/diligence/archive.ts`, such as "1.2 Archive".
fn is_archive_folder(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(prefix) = lower.strip_suffix("archives").or_else(|| lower.strip_suffix("archive")) else {
        return false;
    };
    let number = prefix.trim_end_matches(|c: char| c.is_whitespace() || "._–—-".contains(c));
    prefix.is_empty()
        || number.len() < prefix.len()
            && number.split('.').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// The open project and its access, while its logs can be changed.
pub(super) fn target(s: &dyn SettingsHost) -> Option<(String, Arc<ProjectSelection>)> {
    let project = &s.settings_pages().project;
    if project.server.as_ref() != Some(&s.active_server_key())
        || !matches!(project.access, Access::Ready(_))
    {
        return None;
    }
    access::editable_selection(s)
}

fn choose(s: &mut dyn SettingsHost, file: String, create: bool, tx: &mut Tx) {
    let Some((id, selection)) = target(s) else {
        return;
    };
    tx.instant();
    if !allowed(&selection, &file, create) {
        s.toast_fail(
            "Choose an Excel workbook".into(),
            "Use a selected .xlsx file or a path inside a selected folder. New logs must be inside a selected folder."
                .into(),
        );
        return;
    }
    if create {
        s.settings_pages_mut().project.workbook = Draft::New(file);
        return;
    }
    qa_dialog::open(s, id, qa_dialog::Target { file, sheet: None });
}

fn pick<H: SettingsHost + 'static>(s: &mut dyn SettingsHost, create: bool, tx: &mut Tx) {
    let Some((id, selection)) = target(s) else {
        return;
    };
    let root = Path::new(&s.settings_pages().project.dir).to_owned();
    let directory = if create {
        let Some(first) = new_log_folder(&selection) else {
            return;
        };
        root.join(first)
    } else {
        root.clone()
    };
    let options = FileDialogOptions {
        title: if create {
            "Choose a new Q&A log location"
        } else {
            "Choose a Q&A log"
        }
        .into(),
        directory: Some(directory),
        file_name: create.then(|| "QA.xlsx".into()),
        add_to_recent: false,
        ..Default::default()
    }
    .filter("Excel workbook", &["xlsx"]);
    let server = s.active_server_key();
    let done = move |s: &mut H, result: FileDialogResult, tx: &mut Tx| {
        if !s.settings_open()
            || s.active_server_key() != server
            || !matches!(&s.settings_pages().page, Page::Project(dir, super::Tab::General) if Path::new(dir) == root)
            || active_project_id(s).as_ref() != Some(&id)
            || Path::new(&s.settings_pages().project.dir) != root
        {
            return;
        }
        let path = match result {
            Ok(Some(path)) => path,
            Ok(None) => return,
            Err(_) => {
                return s.toast_fail(
                    "Could not open the file picker".into(),
                    "Check your desktop file picker and try again.".into(),
                );
            }
        };
        let file = path
            .strip_prefix(root)
            .ok()
            .and_then(|path| {
                path.components()
                    .map(|part| match part {
                        Component::Normal(name) => name.to_str(),
                        _ => None,
                    })
                    .collect::<Option<Vec<_>>>()
            })
            .unwrap_or_default()
            .join("/");
        choose(s, file, create, tx);
    };
    if create {
        tx.save_file(options, done);
    } else {
        tx.open_file(options, done);
    }
}

/// A saved log as the server knows it. It keeps the saved columns when none are sent.
fn entry(log: &SelectedSheet) -> Value {
    json!({ "file": log.file, "sheet": log.sheet, "create": log.create })
}

fn save_new(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, selection)) = target(s) else {
        return;
    };
    let project = &mut s.settings_pages_mut().project;
    let Draft::New(file) = &project.workbook else {
        return;
    };
    if !allowed(&selection, file, true) {
        return;
    }
    let mut logs: Vec<_> = selection.experimental.qa.iter().map(entry).collect();
    logs.push(json!({ "file": file, "sheet": "Q&A", "create": true }));
    project.workbook = Draft::Saved;
    // The pressed button goes away, and focus would move to the project's name.
    tx.focus_when_shown("qa-browse", tx.focus_visible());
    bind(s, &id, &selection, logs, None, tx);
}

fn remove(s: &mut dyn SettingsHost, index: usize, tx: &mut Tx) {
    let Some((id, selection)) = target(s) else {
        return;
    };
    let mut logs: Vec<_> = selection.experimental.qa.iter().map(entry).collect();
    if index >= logs.len() {
        return;
    }
    logs.remove(index);
    tx.focus_when_shown("qa-browse", tx.focus_visible());
    bind(s, &id, &selection, logs, None, tx);
}

/// Saves the dialog's `log` in the place of the one it was opened to change, or after the others.
pub(super) fn save_chosen(
    s: &mut dyn SettingsHost,
    id: &str,
    selection: &ProjectSelection,
    target: &qa_dialog::Target,
    log: Value,
    attempt: u64,
    tx: &mut Tx,
) {
    let saved = &selection.experimental.qa;
    let is = |saved: &SelectedSheet, sheet: Option<&str>| {
        saved.file == target.file && Some(saved.sheet.as_str()) == sheet
    };
    let changed = saved.iter().position(|saved| is(saved, target.sheet.as_deref()));
    let others = saved
        .iter()
        .enumerate()
        .filter(|&(i, saved)| Some(i) != changed && !is(saved, log["sheet"].as_str()));
    let mut logs: Vec<_> = others.map(|(_, saved)| entry(saved)).collect();
    logs.insert(changed.unwrap_or(logs.len()).min(logs.len()), log);
    bind(s, id, selection, logs, Some(attempt), tx);
}

/// Saves `logs` as the project's logs, for the dialog numbered `attempt` if it asked.
fn bind(
    s: &mut dyn SettingsHost,
    id: &str,
    selection: &ProjectSelection,
    logs: Vec<Value>,
    attempt: Option<u64>,
    tx: &mut Tx,
) {
    let body = json!({
        "selection": { "folders": selection.folders, "files": selection.files, "experimental": { "qa": logs } },
    });
    let access = &mut s.settings_pages_mut().project.access;
    if let access::Effect::Save { field, body } = access.step(access::Event::SaveWorkbook { body, attempt }) {
        patch(s, id, field, body, tx);
    }
}

fn change(s: &mut dyn SettingsHost, index: usize, tx: &mut Tx) {
    let Some((id, selection)) = target(s) else {
        return;
    };
    let Some(log) = selection.experimental.qa.get(index) else {
        return;
    };
    tx.instant();
    qa_dialog::open(s, id, qa_dialog::Target { file: log.file.clone(), sheet: Some(log.sheet.clone()) });
}

pub(super) fn view<H: SettingsHost + 'static>(
    s: &H,
    p: &Pal,
    selection: &ProjectSelection,
) -> El {
    let enabled = target(s).is_some();
    let saving = matches!(s.settings_pages().project.access, Access::Saving(_));
    let logs = selection.experimental.qa.iter().enumerate().map(|(i, log)| {
        let name = format!("{} · {}", log.file, log.sheet);
        // A new log has nothing to choose from until its first save.
        let change = (!log.create).then(|| {
            ghost_button::<H>(p, &format!("qa-change-{i}"), "Change…", None, false, enabled, move |s, tx| {
                change(s, i, tx)
            })
        });
        let remove = ghost_button::<H>(p, &format!("qa-remove-{i}"), "Remove", None, true, enabled, move |s, tx| {
            remove(s, i, tx)
        });
        row()
            .key(format!("qa-log-{i}"))
            .w_full()
            .center_y()
            .gap(6.0)
            .child(text(name).font(COPY).color(p.text).grow(1.0).wrap_anywhere())
            .children(change)
            .child(remove)
    });
    let body = col()
        .w_full()
        .pt(12.0)
        .gap(8.0)
        .child(text("Q&A logs").font(TITLE).color(p.text))
        .child(
            text("Choose the workbooks and sheets for Q&A updates. Other workbooks stay read-only.")
                .font(COPY)
                .color(p.muted)
                .wrap(),
        )
        .children(logs);
    let file = match &s.settings_pages().project.workbook {
        Draft::Saved => {
            let folders = new_log_folder(selection).is_some();
            let can_choose = !selection.folders.is_empty() || selection.files.iter().any(|file| xlsx(file));
            return body
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .child(ghost_button::<H>(
                            p,
                            "qa-browse",
                            "Choose workbook…",
                            None,
                            false,
                            // Keeps the focus during a save.
                            (enabled || saving) && can_choose,
                            |s, tx| pick::<H>(s, false, tx),
                        ))
                        .child(ghost_button::<H>(
                            p,
                            "qa-new",
                            "Save As…",
                            None,
                            false,
                            enabled && folders,
                            |s, tx| pick::<H>(s, true, tx),
                        )),
                )
                .children((!folders).then(|| {
                    let hint = if can_choose {
                        "In Agent file access, select a folder to create a new log."
                    } else {
                        "In Agent file access, select an Excel file or folder to choose a log."
                    };
                    text(hint).font(COPY).color(p.muted).wrap()
                }));
        }
        Draft::New(file) => file,
    };
    body.child(text(file.clone()).font(COPY).color(p.text).wrap_anywhere())
        .child(
            text("The Q&A sheet will be created on the first approved save.")
                .font(COPY)
                .color(p.muted)
                .wrap(),
        )
        .child(
            row()
                .w_full()
                .gap(6.0)
                .child(ghost_button::<H>(
                    p,
                    "qa-bind",
                    "Use this log",
                    None,
                    false,
                    enabled && allowed(selection, file, true),
                    save_new,
                ))
                .child(ghost_button::<H>(
                    p,
                    "qa-cancel",
                    "Cancel",
                    None,
                    true,
                    true,
                    |s, tx| {
                        tx.instant();
                        tx.focus_when_shown("qa-browse", tx.focus_visible());
                        s.settings_pages_mut().project.workbook = Draft::Saved;
                    },
                )),
        )
}
