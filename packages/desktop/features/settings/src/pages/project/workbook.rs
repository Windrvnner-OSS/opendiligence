//! The project selection owns the saved destination. Choosing a path here only
//! drafts a binding. Core checks grants and file identity before any write.
use std::path::{Component, Path};
use std::sync::atomic::{AtomicU64, Ordering};

use opencode_kit::project::ProjectSelection;
use opencode_ui::{palette::Pal, popup::PopupHost};
use rune::{El, FileDialogOptions, FileDialogResult, Tx, col, row, text};
use serde_json::json;

use super::access::Access;
use super::{COPY, Field, SettingsHost, TITLE, active_project_id, patch, project_meta};
use crate::jobs::{SettingsJob, SettingsRequest, SheetCandidate};
use crate::pages::{Page, ghost_button, select_some};

#[derive(Default)]
pub(super) enum Draft {
    #[default]
    Saved,
    New(String),
    Loading {
        file: String,
        attempt: u64,
    },
    Ready {
        file: String,
        sheets: Vec<SheetCandidate>,
        selected: Option<String>,
    },
    Failed {
        file: String,
        message: String,
    },
}

enum Event {
    New(String),
    Load {
        file: String,
        attempt: u64,
    },
    Loaded {
        attempt: u64,
        result: Result<Vec<SheetCandidate>, String>,
    },
    Select(String),
    Reset,
}

impl Draft {
    fn step(&mut self, event: Event) -> bool {
        match event {
            Event::New(file) => *self = Self::New(file),
            Event::Load { file, attempt } => *self = Self::Loading { file, attempt },
            Event::Loaded { attempt, result } => {
                let Self::Loading {
                    file,
                    attempt: pending,
                } = self
                else {
                    return false;
                };
                if *pending != attempt {
                    return false;
                }
                let file = std::mem::take(file);
                *self = match result {
                    Ok(sheets) => Self::Ready {
                        file,
                        sheets,
                        selected: None,
                    },
                    Err(message) => Self::Failed { file, message },
                };
            }
            Event::Select(name) => {
                let Self::Ready {
                    sheets, selected, ..
                } = self
                else {
                    return false;
                };
                if !sheets
                    .iter()
                    .any(|sheet| sheet.eligible && sheet.name == name)
                {
                    return false;
                }
                *selected = Some(name);
            }
            Event::Reset => *self = Self::Saved,
        }
        true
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

fn writable(s: &dyn SettingsHost) -> bool {
    let project = &s.settings_pages().project;
    s.can_write()
        && project.server.as_ref() == Some(&s.active_server_key())
        && matches!(project.access, Access::Ready(_))
}

fn choose(s: &mut dyn SettingsHost, file: String, create: bool, tx: &mut Tx) {
    if !writable(s) {
        return;
    }
    let Some(id) = active_project_id(s) else {
        return;
    };
    let Some(selection) = project_meta(&id).selection else {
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
            .step(Event::New(file));
        return;
    }
    static NEXT_ATTEMPT: AtomicU64 = AtomicU64::new(0);
    let attempt = NEXT_ATTEMPT.fetch_add(1, Ordering::Relaxed);
    s.settings_pages_mut().project.workbook.step(Event::Load {
        file: file.clone(),
        attempt,
    });
    s.spawn_job(SettingsJob::ActiveServer(
        SettingsRequest::LoadWorkbookSheets { id, file, attempt },
    ));
}

pub(crate) fn sheets_loaded(
    s: &mut dyn SettingsHost,
    id: &str,
    attempt: u64,
    result: Result<Vec<SheetCandidate>, String>,
    tx: &mut Tx,
) {
    if active_project_id(s).as_deref() != Some(id)
        || s.settings_pages().project.server.as_ref() != Some(&s.active_server_key())
    {
        return;
    }
    if s.settings_pages_mut()
        .project
        .workbook
        .step(Event::Loaded { attempt, result })
    {
        tx.instant();
    }
}

fn retry(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Draft::Failed { file, .. } = &s.settings_pages().project.workbook else {
        return;
    };
    let file = file.clone();
    choose(s, file, false, tx);
}

fn select_sheet(s: &mut dyn SettingsHost, name: &str, _tx: &mut Tx) {
    if !writable(s) {
        return;
    }
    s.settings_pages_mut()
        .project
        .workbook
        .step(Event::Select(name.to_owned()));
}

fn pick<H: SettingsHost + 'static>(s: &mut dyn SettingsHost, create: bool, tx: &mut Tx) {
    if !writable(s) {
        return;
    }
    let Some(id) = active_project_id(s) else {
        return;
    };
    let Some(selection) = project_meta(&id).selection else {
        return;
    };
    let root = Path::new(&s.settings_pages().project.dir).to_owned();
    let directory = if create {
        let Some(first) = selection.folders.first() else {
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
    if !writable(s) {
        return;
    }
    let Some(id) = active_project_id(s) else {
        return;
    };
    let Some(selection) = project_meta(&id).selection else {
        return;
    };
    let project = &mut s.settings_pages_mut().project;
    let qa = match &project.workbook {
        Draft::Saved => serde_json::Value::Null,
        Draft::New(file) if allowed(&selection, file, true) => {
            json!({ "file": file, "sheet": "Q&A", "create": true })
        }
        Draft::Ready {
            file,
            selected: Some(sheet),
            sheets,
        } if allowed(&selection, file, false)
            && sheets
                .iter()
                .any(|candidate| candidate.eligible && candidate.name == *sheet) =>
        {
            json!({ "file": file, "sheet": sheet, "create": false })
        }
        _ => return,
    };
    let Access::Ready(items) = &mut project.access else {
        return;
    };
    project.access = Access::Saving(std::mem::take(items));
    project.workbook.step(Event::Reset);
    let body = json!({
        "selection": { "folders": selection.folders, "files": selection.files, "experimental": { "qa": qa } },
    });
    patch(s, &id, Field::Workbook, body, tx);
}

pub(super) fn view<H: SettingsHost + PopupHost + 'static>(
    s: &H,
    p: &Pal,
    selection: &ProjectSelection,
) -> El {
    let enabled = writable(s);
    let draft = &s.settings_pages().project.workbook;
    let workbook = selection.experimental.qa.as_deref();
    let replacing = workbook.is_some();
    let saved = workbook.map_or_else(
        || {
            "Choose one workbook and sheet for Q&A updates. Other workbooks stay read-only."
                .to_owned()
        },
        |log| format!("{} · {}", log.file, log.sheet),
    );
    let mut body = col()
        .w_full()
        .pt(12.0)
        .gap(8.0)
        .child(text("Q&A log").font(TITLE).color(p.text))
        .child(text(saved).font(COPY).color(p.muted).wrap_anywhere());
    let (file, create) = match draft {
        Draft::Saved => {
            let folders = !selection.folders.is_empty();
            let can_choose = folders || selection.files.iter().any(|file| xlsx(file));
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
                            enabled && can_choose,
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
                        "Allow access to a folder below to create a new log."
                    } else {
                        "Allow access to an Excel file or folder below to choose a log."
                    };
                    text(hint).font(COPY).color(p.muted).wrap()
                }));
        }
        Draft::Loading { file, .. } | Draft::Ready { file, .. } | Draft::Failed { file, .. } => {
            (file, false)
        }
        Draft::New(file) => (file, true),
    };
    if replacing {
        body = body.child(
            text("Replacing the log leaves the previous workbook unchanged.")
                .font(COPY)
                .color(p.muted)
                .wrap(),
        );
    }
    body = body.child(text(file.clone()).font(COPY).color(p.text).wrap_anywhere());
    let can_bind = match draft {
        Draft::New(_) => {
            body = body.child(
                text("The Q&A sheet will be created on the first approved save.")
                    .font(COPY)
                    .color(p.muted)
                    .wrap(),
            );
            true
        }
        Draft::Loading { .. } => {
            body = body.child(
                text("Checking worksheets…")
                    .font(COPY)
                    .color(p.muted)
                    .role("status"),
            );
            false
        }
        Draft::Ready {
            sheets, selected, ..
        } if !sheets.is_empty() => {
            let options = std::iter::once((String::new(), "Choose a sheet".to_owned(), false))
                .chain(sheets.iter().map(|sheet| {
                    let label = if sheet.eligible {
                        sheet.name.clone()
                    } else {
                        format!("{} (unavailable)", sheet.name)
                    };
                    (sheet.name.clone(), label, enabled && sheet.eligible)
                }))
                .collect();
            body = body.child(select_some(
                s,
                p,
                "qa-sheet",
                "Q&A worksheet",
                options,
                selected.as_deref().unwrap_or(""),
                select_sheet,
            ));
            if !sheets.iter().any(|sheet| sheet.eligible) {
                body = body.child(
                    text("No worksheets in this workbook can be used as a Q&A log.")
                        .font(COPY)
                        .color(p.muted)
                        .wrap(),
                );
            }
            selected.is_some()
        }
        Draft::Ready { .. } => {
            body = body.child(
                text("No worksheets were found in this workbook.")
                    .font(COPY)
                    .color(p.muted)
                    .wrap(),
            );
            false
        }
        Draft::Failed { message, .. } => {
            body = body
                .child(
                    text(message)
                        .font(COPY)
                        .color(p.danger)
                        .role("alert")
                        .wrap(),
                )
                .child(ghost_button::<H>(
                    p,
                    "qa-retry-sheets",
                    "Retry",
                    None,
                    true,
                    enabled,
                    retry,
                ));
            false
        }
        Draft::Saved => false,
    };
    let valid = can_bind && allowed(selection, file, create);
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
                enabled && valid,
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
                    s.settings_pages_mut().project.workbook.step(Event::Reset);
                },
            )),
    )
}
