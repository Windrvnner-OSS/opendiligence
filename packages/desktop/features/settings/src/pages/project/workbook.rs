//! The project selection owns the saved destination. Choosing a path here only
//! drafts a binding. Core checks grants and file identity before any write.
use std::collections::BTreeMap;
use std::path::{Component, Path};
use std::sync::Arc;

use opencode_kit::project::{ProjectSelection, SelectedSheet};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, FileDialogOptions, FileDialogResult, Tx, col, row, text};
use rune_kit::ButtonVariant;
use serde_json::{Value, json};

use super::access::{self, Access};
use super::{COPY, SettingsHost, TITLE, active_project_id, patch, qa_dialog};
use crate::pages::{Page, ghost_button};

#[derive(Default)]
pub(super) enum Draft {
    #[default]
    Saved,
    Confirm {
        before: Arc<ProjectSelection>,
        change: Change,
    },
}

pub(super) enum Change {
    New(String),
    Activate(usize),
    Remove,
}

enum Event {
    Ask(Arc<ProjectSelection>, Change),
    Confirm(Arc<ProjectSelection>),
    Cancel,
}

impl Draft {
    fn step(&mut self, event: Event) -> Option<Change> {
        match event {
            Event::Ask(before, change) if matches!(self, Self::Saved) => {
                if matches!(change, Change::Activate(index) if index >= before.experimental.qa.len()) {
                    return None;
                }
                *self = Self::Confirm { before, change };
            }
            Event::Confirm(current) => {
                if let Self::Confirm { before, change } = std::mem::take(self)
                    && before == current
                {
                    return Some(change);
                }
            }
            Event::Cancel => *self = Self::Saved,
            Event::Ask(..) => {}
        }
        None
    }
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
    selection
        .folders
        .iter()
        .find(|name| !is_archive_folder(name))
}

/// The same names as `isArchiveFolder` in `packages/core/src/diligence/archive.ts`, such as "1.2 Archive".
fn is_archive_folder(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(prefix) = lower
        .strip_suffix("archives")
        .or_else(|| lower.strip_suffix("archive"))
    else {
        return false;
    };
    let number = prefix.trim_end_matches(|c: char| c.is_whitespace() || "._–—-".contains(c));
    prefix.is_empty()
        || number.len() < prefix.len()
            && number
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// The open project and its access, while its Q&A log can be changed.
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
        s.settings_pages_mut()
            .project
            .workbook
            .step(Event::Ask(selection, Change::New(file)));
        return;
    }
    qa_dialog::open(
        s,
        id,
        qa_dialog::Target {
            file,
            before: selection,
        },
    );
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

#[derive(Clone, Copy, Debug)]
pub enum Issue {
    Missing,
    Unavailable,
}

pub type Issues = BTreeMap<String, Issue>;

/// Runs on the local settings worker. Only a definite absence means "missing".
/// Check one component at a time so a replaced folder link cannot redirect the probe.
pub(crate) fn check(dir: &str, selection: &ProjectSelection) -> Issues {
    let mut issues = Issues::new();
    for log in &selection.experimental.qa {
        if log.create {
            continue;
        }
        if !allowed(selection, &log.file, false) {
            issues.insert(log.file.clone(), Issue::Unavailable);
            continue;
        }
        let mut path = Path::new(dir).to_owned();
        let mut parts = log.file.split('/').peekable();
        while let Some(part) = parts.next() {
            path.push(part);
            let issue = match path.symlink_metadata() {
                Ok(meta) => {
                    #[cfg(windows)]
                    let link = {
                        use std::os::windows::fs::MetadataExt;
                        meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
                    };
                    #[cfg(not(windows))]
                    let link = meta.is_symlink();
                    let expected = if parts.peek().is_some() {
                        meta.is_dir()
                    } else {
                        meta.is_file()
                    };
                    if !link && expected {
                        continue;
                    }
                    Issue::Unavailable
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Issue::Missing,
                Err(_) => Issue::Unavailable,
            };
            issues.insert(log.file.clone(), issue);
            break;
        }
    }
    issues
}

fn name(log: &SelectedSheet) -> String {
    format!("{} · {}", log.file, log.sheet)
}

fn covered(log: &SelectedSheet, item: &str, folder: bool) -> bool {
    if folder {
        log.file.split_once('/').is_some_and(|(top, _)| top == item)
    } else {
        log.file == item
    }
}

/// Revoking a grant must never implicitly pick the last remaining legacy log.
pub(super) fn blocked(selection: &ProjectSelection, item: &str, folder: bool) -> bool {
    let logs = &selection.experimental.qa;
    logs.len() > 1 && logs.iter().any(|log| covered(log, item, folder))
}

pub(super) fn warning(selection: &ProjectSelection, item: &str, folder: bool) -> String {
    if blocked(selection, item, folder) {
        return " This affects saved Q&A logs. Cancel and choose one log or clear the saved choices first.".into();
    }
    if let [log] = selection.experimental.qa.as_slice()
        && covered(log, item, folder)
    {
        let consequence = if log.create {
            "The new workbook won’t be created."
        } else {
            "Restore will no longer be available. No workbook or archive is deleted."
        };
        return format!(" This also unsets the Q&A log {}. {consequence}", name(log));
    }
    String::new()
}

pub(super) fn replacement(saved: &[SelectedSheet]) -> Option<&'static str> {
    match saved {
        [] => None,
        [log] if log.create => Some("This replaces the planned Q&A log."),
        [_] => Some(
            "This replaces the current Q&A log. Restore will no longer be available for the old log. No workbook or archive is deleted.",
        ),
        _ => Some(
            "Only this log will be active. Other saved choices and their Restore actions will be removed. Workbooks and archives stay on disk.",
        ),
    }
}

fn ask(s: &mut dyn SettingsHost, change: Change, tx: &mut Tx) {
    let Some((_, selection)) = target(s) else {
        return;
    };
    tx.instant();
    s.settings_pages_mut()
        .project
        .workbook
        .step(Event::Ask(selection, change));
}

fn confirm(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, selection)) = target(s) else {
        return;
    };
    let Some(change) = s
        .settings_pages_mut()
        .project
        .workbook
        .step(Event::Confirm(selection.clone()))
    else {
        return;
    };
    let log = match change {
        Change::New(file) => Some(json!({ "file": file, "sheet": "Q&A", "create": true })),
        Change::Activate(index) => {
            let Some(log) = selection.experimental.qa.get(index) else {
                return;
            };
            // The server retains the saved mapping and revision when columns are omitted.
            Some(json!({ "file": log.file, "sheet": log.sheet, "create": log.create }))
        }
        Change::Remove => None,
    };
    tx.instant();
    tx.focus_when_shown("qa-browse", tx.focus_visible());
    bind(s, &id, &selection, log, None, tx);
}

/// Keep the wire format compatible while only ever submitting zero or one log.
pub(super) fn bind(
    s: &mut dyn SettingsHost,
    id: &str,
    selection: &ProjectSelection,
    log: Option<Value>,
    attempt: Option<u64>,
    tx: &mut Tx,
) {
    let body = json!({
        "selection": { "folders": selection.folders, "files": selection.files, "experimental": { "qa": log.as_slice() } },
    });
    let access = &mut s.settings_pages_mut().project.access;
    if let access::Effect::Save { field, body } =
        access.step(access::Event::SaveWorkbook { body, attempt })
    {
        patch(s, id, field, body, tx);
    }
}

fn change(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, selection)) = target(s) else {
        return;
    };
    let [log] = selection.experimental.qa.as_slice() else {
        return;
    };
    let target = qa_dialog::Target {
        file: log.file.clone(),
        before: selection,
    };
    tx.instant();
    qa_dialog::open(s, id, target);
}

pub(super) fn view<H: SettingsHost + 'static>(s: &H, p: &Pal, selection: &ProjectSelection) -> El {
    let settings = &s.settings_pages().project;
    let enabled = target(s).is_some();
    let saving = matches!(settings.access, Access::Saving(_));
    let saved = &selection.experimental.qa;
    let hint = match saved.as_slice() {
        [] => "No Q&A log selected. Choose a workbook or create a new log.",
        [_] => "Only this sheet receives Q&A updates. Other selected workbooks stay read-only.",
        _ => {
            "This project has several saved choices. No log is active. Choose one before saving or restoring."
        }
    };
    let mut body = col()
        .w_full()
        .pt(12.0)
        .gap(8.0)
        .child(text("Q&A log").font(TITLE).color(p.text))
        .child(text(hint).font(COPY).color(p.muted).wrap());
    let editing = enabled && matches!(settings.workbook, Draft::Saved);
    for (i, log) in saved.iter().enumerate() {
        let (status, color) = if log.create {
            ("New workbook. Created only after approval of the first save.", p.muted)
        } else if matches!(settings.access, Access::Unavailable) {
            (
                "Could not check this workbook. Check file access and reopen Settings.",
                p.danger,
            )
        } else {
            match settings.workbook_issues.get(&log.file) {
                Some(Issue::Missing) => (
                    "Workbook missing. Put it back or choose another workbook.",
                    p.danger,
                ),
                Some(Issue::Unavailable) => (
                    "Could not check this workbook. Check the folder and file access.",
                    p.danger,
                ),
                None => ("", p.muted),
            }
        };
        let action = if saved.len() > 1 {
            Some(ghost_button::<H>(
                p,
                &format!("qa-use-{i}"),
                "Choose…",
                None,
                false,
                editing,
                move |s, tx| ask(s, Change::Activate(i), tx),
            ))
        } else if !log.create {
            Some(ghost_button::<H>(
                p,
                "qa-change",
                "Edit mapping…",
                None,
                false,
                editing,
                change,
            ))
        } else {
            None
        };
        body = body
            .child(
                row()
                    .key(format!("qa-log-{i}"))
                    .w_full()
                    .center_y()
                    .gap(6.0)
                    .child(
                        text(name(log))
                            .font(COPY)
                            .color(p.text)
                            .grow(1.0)
                            .wrap_anywhere(),
                    )
                    .children(action),
            )
            .children((!status.is_empty()).then(|| text(status).font(COPY).color(color).wrap()));
    }
    if !saved.is_empty() {
        let label = if saved.len() == 1 {
            "Remove…"
        } else {
            "Clear saved choices…"
        };
        body = body.child(
            ghost_button::<H>(p, "qa-remove", label, None, true, editing, |s, tx| {
                ask(s, Change::Remove, tx)
            })
            .self_start(),
        );
    }
    if let Draft::Confirm { before, change } = &settings.workbook {
        let (question, label, variant) = match change {
            Change::New(file) => (
                format!("Use {file}? The Q&A sheet will be created on the first approved save."),
                "Use this log",
                ButtonVariant::Contrast,
            ),
            Change::Activate(index) => (
                format!(
                    "Use {} as the Q&A log?",
                    name(&before.experimental.qa[*index])
                ),
                "Use this log",
                ButtonVariant::Contrast,
            ),
            Change::Remove => {
                let question = match before.experimental.qa.as_slice() {
                    [log] if log.create => format!("Remove {}? The new workbook won’t be created.", name(log)),
                    [log] => format!("Remove {} as the Q&A log? Restore will no longer be available. No workbook or archive is deleted.", name(log)),
                    _ => "Clear all saved Q&A choices? Their Restore actions will be removed. Workbooks and archives stay on disk.".to_owned(),
                };
                (question, "Confirm removal", ButtonVariant::Danger)
            }
        };
        let consequence = if before.as_ref() != selection {
            Some("The selection changed. Cancel and review the current settings.")
        } else if matches!(change, Change::Remove) {
            None
        } else {
            replacement(saved)
        };
        // Keep the original control in place, disabled. A second click there cannot confirm.
        let cancel = button("Cancel", ButtonVariant::Ghost)
            .on_press(|s: &mut H, tx: &mut Tx| {
                tx.instant();
                tx.focus_when_shown("qa-browse", tx.focus_visible());
                s.settings_pages_mut().project.workbook.step(Event::Cancel);
            })
            .build(&kit(p));
        let yes = button(label, variant)
            .disabled(!enabled || before.as_ref() != selection)
            .on_press(|s: &mut H, tx: &mut Tx| confirm(s, tx))
            .build(&kit(p));
        return body
            .child(text(question).font(COPY).color(p.text).wrap_anywhere())
            .children(consequence.map(|note| text(note).font(COPY).color(p.muted).wrap()))
            .child(row().gap(8.0).child(cancel).child(yes));
    }
    let folders = new_log_folder(selection).is_some();
    let can_choose = !selection.folders.is_empty() || selection.files.iter().any(|file| xlsx(file));
    let label = if saved.is_empty() {
        "Choose workbook…"
    } else {
        "Change workbook…"
    };
    body.child(
        row()
            .w_full()
            .center_y()
            .gap(6.0)
            .child(ghost_button::<H>(
                p,
                "qa-browse",
                label,
                None,
                false,
                (enabled || saving) && can_choose,
                |s, tx| pick::<H>(s, false, tx),
            ))
            .child(ghost_button::<H>(
                p,
                "qa-new",
                "New log…",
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
    }))
}
