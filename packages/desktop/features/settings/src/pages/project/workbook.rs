//! The project selection owns the saved destination. Choosing a path here only
//! drafts a binding. Core checks grants and file identity before any write.
use std::path::{Component, Path};
use std::sync::Arc;

use opencode_kit::project::ProjectSelection;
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

/// The open project and its access, while its log can be changed.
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
    s.settings_pages_mut().project.missing_log = None;
    qa_dialog::open(s, id, file);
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

fn save(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, selection)) = target(s) else {
        return;
    };
    let project = &mut s.settings_pages_mut().project;
    let qa = match &project.workbook {
        Draft::Saved => Value::Null,
        Draft::New(file) if allowed(&selection, file, true) => {
            json!({ "file": file, "sheet": "Q&A", "create": true })
        }
        Draft::New(_) => return,
    };
    project.workbook = Draft::Saved;
    // The pressed button goes away, and focus would move to the project's name.
    tx.focus_when_shown("qa-browse", tx.focus_visible());
    bind(s, &id, &selection, qa, None, tx);
}

/// Saves `qa` as the project's log, for the dialog numbered `attempt` if it asked.
pub(super) fn bind(
    s: &mut dyn SettingsHost,
    id: &str,
    selection: &ProjectSelection,
    qa: Value,
    attempt: Option<u64>,
    tx: &mut Tx,
) {
    let body = json!({
        "selection": { "folders": selection.folders, "files": selection.files, "experimental": { "qa": qa } },
    });
    let access = &mut s.settings_pages_mut().project.access;
    if let access::Effect::Save { field, body } = access.step(access::Event::SaveWorkbook { body, attempt }) {
        patch(s, id, field, body, tx);
    }
}

pub(super) fn view<H: SettingsHost + 'static>(
    s: &H,
    p: &Pal,
    selection: &ProjectSelection,
) -> El {
    let enabled = target(s).is_some();
    let saving = matches!(s.settings_pages().project.access, Access::Saving(_));
    let workbook = selection.experimental.qa.as_deref();
    let replacing = workbook.is_some();
    let missing = workbook.is_some_and(|log| s.settings_pages().project.missing_log.as_ref() == Some(&log.file));
    let saved = workbook.map_or_else(
        || {
            "Choose one workbook and sheet for Q&A updates. Other workbooks stay read-only."
                .to_owned()
        },
        |log| {
            if missing {
                format!("{} is missing. Put it back, or choose another workbook.", log.file)
            } else {
                format!("{} · {}", log.file, log.sheet)
            }
        },
    );
    let mut body = col()
        .w_full()
        .pt(12.0)
        .gap(8.0)
        .child(text("Q&A log").font(TITLE).color(p.text))
        .child(text(saved).font(COPY).color(if missing { p.danger } else { p.muted }).wrap_anywhere());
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
                            if replacing {
                                "Change workbook…"
                            } else {
                                "Choose workbook…"
                            },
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
                        ))
                        .children(replacing.then(|| {
                            ghost_button::<H>(
                                p,
                                "qa-clear",
                                "Clear selection",
                                None,
                                true,
                                enabled,
                                save,
                            )
                        })),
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
    if replacing {
        body = body.child(
            text("Replacing the log leaves the previous workbook unchanged.")
                .font(COPY)
                .color(p.muted)
                .wrap(),
        );
    }
    body = body
        .child(text(file.clone()).font(COPY).color(p.text).wrap_anywhere())
        .child(
            text("The Q&A sheet will be created on the first approved save.")
                .font(COPY)
                .color(p.muted)
                .wrap(),
        );
    body.child(
        row()
            .w_full()
            .gap(6.0)
            .child(ghost_button::<H>(
                p,
                "qa-bind",
                if replacing {
                    "Replace log"
                } else {
                    "Use this log"
                },
                None,
                false,
                enabled && allowed(selection, file, true),
                save,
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
