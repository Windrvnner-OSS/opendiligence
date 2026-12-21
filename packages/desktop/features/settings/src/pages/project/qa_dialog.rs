//! Picks the worksheet, heading row and columns of a workbook for the Q&A log. Nothing is saved
//! until the banker submits, and the server checks the choice against the workbook then.
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

use opencode_i18n::t;
use opencode_kit::project::{HeadingCell, HeadingRow, LogColumns, SelectedSheet, SheetCandidate};
use opencode_ui::palette::{Elevate as _, Pal, kit};
use opencode_ui::popup::PopupHost;
use opencode_ui::scroller::scroller;
use opencode_ui::widgets::{DialogSize, Fit, button, dialog_window, sized_modal};
use rune::{Align, Cx, El, Tx, col, row, spacer, text};
use rune_kit::ButtonVariant;
use serde_json::{Value, json};

use super::{COPY, SettingsHost, active_project_id, project_meta, workbook};
use crate::QA_LOG_OVERLAY_ID;
use crate::jobs::{SettingsJob, SettingsRequest};
use crate::pages::{SelectSpec, select_with_highlight};

/// The log's fields, as the server names them and as the dialog shows them.
const FIELDS: [(&str, &str); 10] = [
    ("number", "Number"),
    ("raised", "Date of Question"),
    ("party", "Asking Party"),
    ("category", "Category"),
    ("status", "Status"),
    ("priority", "Priority"),
    ("question", "Question"),
    ("date", "Response Date"),
    ("answer", "Answer"),
    ("reference", "Reference"),
];

#[derive(Default)]
pub(super) enum Dialog {
    #[default]
    Closed,
    Loading {
        file: String,
        attempt: u64,
    },
    Failed {
        file: String,
        message: String,
    },
    Choosing {
        choice: Choice,
        error: Option<String>,
    },
    Saving(Choice),
}

/// The workbook's sheets, each with the heading row and columns chosen for it so far.
pub(super) struct Choice {
    file: String,
    sheets: Vec<SheetCandidate>,
    current: usize,
}

#[derive(Clone, PartialEq)]
enum Pick {
    Sheet(usize),
    Row(u32),
    /// A field and its heading, or `None` when it isn't in this sheet.
    Column(&'static str, Option<String>),
}

enum Event<'a> {
    Open {
        file: String,
        attempt: u64,
    },
    Loaded {
        attempt: u64,
        result: Result<Vec<SheetCandidate>, String>,
        saved: Option<&'a SelectedSheet>,
    },
    Pick(Pick),
    Submit,
    Saved,
    SaveFailed(String),
    Cancel,
    /// Settings left the page.
    Leave,
}

impl Dialog {
    /// Moves the dialog on. A submitted choice comes back as the log to save.
    fn step(&mut self, event: Event<'_>) -> Option<Value> {
        let mut save = None;
        *self = match (std::mem::take(self), event) {
            (_, Event::Open { file, attempt }) => Self::Loading { file, attempt },
            (
                Self::Loading { file, attempt: asked },
                Event::Loaded { attempt, result, saved },
            ) if asked == attempt => match result {
                Ok(sheets) => Self::Choosing {
                    choice: Choice::new(file, sheets, saved),
                    error: None,
                },
                Err(message) => Self::Failed { file, message },
            },
            (Self::Choosing { mut choice, .. }, Event::Pick(pick)) => {
                choice.pick(pick);
                Self::Choosing { choice, error: None }
            }
            (Self::Choosing { choice, .. }, Event::Submit) if ready(choice.sheet()) => {
                let sheet = choice.sheet();
                save = Some(json!({
                    "file": choice.file,
                    "sheet": sheet.name,
                    "create": false,
                    "columns": sheet.columns,
                }));
                Self::Saving(choice)
            }
            (Self::Saving(choice), Event::SaveFailed(message)) => Self::Choosing {
                choice,
                error: Some(message),
            },
            // The save is already with the server, so closing now could not undo it.
            (state @ Self::Saving(_), Event::Cancel) => state,
            (Self::Saving(_), Event::Saved) | (_, Event::Cancel | Event::Leave) => Self::Closed,
            (state, _) => state,
        };
        save
    }
}

impl Choice {
    /// Starts on the saved sheet of the same file, else on the one that looks most like a log.
    fn new(file: String, mut sheets: Vec<SheetCandidate>, saved: Option<&SelectedSheet>) -> Self {
        let saved = saved.filter(|log| log.file == file);
        let current = (0..sheets.len())
            .min_by_key(|&i| {
                let sheet = &sheets[i];
                let other = saved.is_none_or(|log| log.sheet != sheet.name);
                (other, !sheet.usable, sheet.reason.is_some(), sheet.header.is_none())
            })
            .unwrap_or_default();
        if let Some(log) = saved
            && let Some(columns) = &log.columns
            && sheets[current].name == log.sheet
        {
            restore(&mut sheets[current], columns);
        }
        Self { file, sheets, current }
    }

    fn sheet(&self) -> &SheetCandidate {
        &self.sheets[self.current]
    }

    fn pick(&mut self, pick: Pick) {
        let sheet = &mut self.sheets[self.current];
        match pick {
            Pick::Sheet(index) => self.current = index,
            Pick::Row(row) => {
                sheet.header = Some(row);
                sheet.reason = None;
            }
            Pick::Column(field, heading) => {
                sheet.columns.insert(field.to_owned(), heading);
                if field == "question" {
                    sheet.reason = None;
                }
            }
        }
    }
}

/// Starts `sheet` from the saved columns, on the row that still has the most of their headings.
fn restore(sheet: &mut SheetCandidate, columns: &LogColumns) {
    let found = |row: &HeadingRow| {
        let headings = columns.values().flatten();
        headings.filter(|heading| row.cells.iter().any(|cell| cell.text == **heading)).count()
    };
    if let Some(row) = sheet.rows.iter().rev().max_by_key(|row| found(row)).filter(|row| found(row) > 0) {
        sheet.header = Some(row.row);
    }
    // The saved Question column answers a reason that none was recognized.
    if sheet.usable && !sheet.columns.contains_key("question") {
        sheet.reason = None;
    }
    sheet.columns = columns.clone();
}

fn cells(sheet: &SheetCandidate) -> &[HeadingCell] {
    let row = sheet.rows.iter().find(|row| Some(row.row) == sheet.header);
    row.map_or(&[], |row| &row.cells)
}

/// What `field` is set to. A heading that isn't in the heading row leaves it unset.
fn chosen<'a>(sheet: &'a SheetCandidate, field: &str) -> Option<&'a Option<String>> {
    let heading = sheet.columns.get(field)?;
    let found = heading.as_ref().is_none_or(|text| cells(sheet).iter().any(|cell| cell.text == *text));
    found.then_some(heading)
}

fn ready(sheet: &SheetCandidate) -> bool {
    sheet.usable
        && FIELDS.iter().all(|(field, _)| chosen(sheet, field).is_some())
        && matches!(chosen(sheet, "question"), Some(Some(_)))
}

/// Runs `event` and keeps the overlay stack in step with the dialog.
fn dispatch(s: &mut dyn SettingsHost, event: Event<'_>) -> Option<Value> {
    let dialog = &mut s.settings_pages_mut().project.qa_dialog;
    let was_open = !matches!(dialog, Dialog::Closed);
    let save = dialog.step(event);
    let is_open = !matches!(dialog, Dialog::Closed);
    if is_open && !was_open {
        s.on_overlay_opened(QA_LOG_OVERLAY_ID, None);
    } else if was_open && !is_open {
        s.on_overlay_closed(QA_LOG_OVERLAY_ID);
    }
    save
}

/// Opens on `file` and asks the server for its sheets.
pub(super) fn open(s: &mut dyn SettingsHost, id: String, file: String) {
    static NEXT_ATTEMPT: AtomicU64 = AtomicU64::new(0);
    let attempt = NEXT_ATTEMPT.fetch_add(1, Ordering::Relaxed);
    dispatch(s, Event::Open { file: file.clone(), attempt });
    s.spawn_job(SettingsJob::ActiveServer(SettingsRequest::LoadWorkbookSheets { id, file, attempt }));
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
    tx.instant();
    let selection = project_meta(id).selection;
    let saved = selection.as_ref().and_then(|selection| selection.experimental.qa.as_deref());
    dispatch(s, Event::Loaded { attempt, result, saved });
}

pub(crate) fn saved(s: &mut dyn SettingsHost) {
    dispatch(s, Event::Saved);
}

/// Save As and Clear selection save without the dialog, so their errors are a toast.
pub(crate) fn save_failed(s: &mut dyn SettingsHost, message: String) {
    if matches!(s.settings_pages().project.qa_dialog, Dialog::Saving(_)) {
        dispatch(s, Event::SaveFailed(message));
        return;
    }
    s.toast_say("Could not save the Q&A log selection".into(), message);
}

pub fn cancel(s: &mut dyn SettingsHost, tx: &mut Tx) {
    tx.instant();
    dispatch(s, Event::Cancel);
}

pub(crate) fn leave(s: &mut dyn SettingsHost) {
    dispatch(s, Event::Leave);
}

fn retry(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, _)) = workbook::target(s) else { return };
    let Dialog::Failed { file, .. } = &s.settings_pages().project.qa_dialog else { return };
    let file = file.clone();
    tx.instant();
    open(s, id, file);
}

fn submit(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, selection)) = workbook::target(s) else { return };
    let Some(qa) = dispatch(s, Event::Submit) else { return };
    tx.instant();
    workbook::bind(s, &id, &selection, qa, tx);
}

/// A labelled select that shows `unset` until one of its `options` is `current`.
fn select<H: SettingsHost + PopupHost + 'static>(
    s: &H,
    p: &Pal,
    label: &str,
    unset: &str,
    options: Vec<(Pick, String, bool)>,
    current: Option<Pick>,
) -> El {
    let at = options.iter().position(|(pick, ..)| Some(pick) == current.as_ref());
    let placeholder = at.is_none().then(|| (String::new(), unset.to_owned(), false));
    let (picks, rows): (Vec<_>, Vec<_>) =
        options.into_iter().enumerate().map(|(i, (pick, title, on))| (pick, (i.to_string(), title, on))).unzip();
    let at = at.map_or_else(String::new, |i| i.to_string());
    let control = select_with_highlight(
        s,
        p,
        SelectSpec {
            key: &format!("qa-log-{label}"),
            label,
            options: placeholder.into_iter().chain(rows).collect(),
            current: &at,
            pick: Rc::new(move |s, id, _| {
                if let Some(pick) = id.parse().ok().and_then(|i: usize| picks.get(i)) {
                    dispatch(s, Event::Pick(pick.clone()));
                }
            }),
            highlight: None,
            align: Align::Start,
        },
    );
    row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(text(label.to_owned()).font(COPY).color(p.muted).w(120.0))
        .child(control.shrink().min_w(0.0))
}

fn choices<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal, choice: &Choice, on: bool) -> Vec<El> {
    let note = |words: &str| text(words.to_owned()).font(COPY).color(p.muted).wrap();
    let sheet = choice.sheet();
    let sheets = choice.sheets.iter().enumerate().map(|(i, sheet)| {
        let title = match &sheet.reason {
            _ if sheet.usable => sheet.name.clone(),
            Some(reason) if reason.starts_with("This sheet is hidden") => format!("{} (hidden)", sheet.name),
            _ => format!("{} (protected)", sheet.name),
        };
        (Pick::Sheet(i), title, on)
    });
    let mut out = vec![select(s, p, "Worksheet", "", sheets.collect(), Some(Pick::Sheet(choice.current)))];
    out.extend(sheet.reason.as_deref().map(note));
    if !sheet.usable {
        return out;
    }
    let rows = sheet.rows.iter().map(|row| (Pick::Row(row.row), format!("Row {}", row.row), on));
    out.push(select(s, p, "Heading row", "Choose a row", rows.collect(), sheet.header.map(Pick::Row)));
    out.extend(FIELDS.iter().map(|&(field, label)| {
        let headings = cells(sheet).iter().map(|cell| {
            // Headings often have line breaks.
            let title = cell.text.split_whitespace().collect::<Vec<_>>().join(" ");
            (Pick::Column(field, Some(cell.text.clone())), title, on)
        });
        let options = std::iter::once((Pick::Column(field, None), "Not in this sheet".to_owned(), on)).chain(headings);
        let current = chosen(sheet, field).map(|heading| Pick::Column(field, heading.clone()));
        select(s, p, label, "Choose a column", options.collect(), current)
    }));
    if ["number", "status"].iter().any(|field| matches!(chosen(sheet, field), Some(None))) {
        out.push(note("Adding questions needs Number and Status columns. The model can add them."));
    }
    out
}

pub fn view<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    let dialog = &s.settings_pages().project.qa_dialog;
    let failed = |message: &str| text(message.to_owned()).font(COPY).color(p.danger).role("alert").wrap();
    let (file, choice, status) = match dialog {
        Dialog::Closed => return Vec::new(),
        Dialog::Loading { file, .. } => {
            let checking = text("Checking worksheets…").font(COPY).color(p.muted).role("status");
            (file, None, Some(checking))
        }
        Dialog::Failed { file, message } => (file, None, Some(failed(message))),
        Dialog::Choosing { choice, error } => (&choice.file, Some(choice), error.as_deref().map(failed)),
        Dialog::Saving(choice) => (&choice.file, Some(choice), None),
    };
    let on = matches!(dialog, Dialog::Choosing { .. }) && workbook::target(s).is_some();
    let k = &kit(p);
    let title = "Q&A log";
    let header = row()
        .w_full()
        .px(16.0)
        .pt(16.0)
        .items_start()
        .child(text(title).font(opencode_ui::dialog::TITLE).color(p.text).grow(1.0))
        .child(crate::dialog_close_button::<H>(p, "qa-log-close", |s: &mut H, tx: &mut Tx| cancel(s, tx)));
    // The title, an error and the buttons stay put while the choices scroll in a small window.
    let body = scroller("qa-log-choices").build::<H>(
        p,
        col().w_full().shrink().min_h(0.0).mt(12.0).mb(16.0),
        col()
            .w_full()
            .px(16.0)
            .gap(10.0)
            .child(text(file.clone()).font(COPY).color(p.text).wrap_anywhere())
            .children(choice.map(|choice| choices(s, p, choice, on)).unwrap_or_default()),
    );
    let cancel_button = button(t!("common.cancel"), ButtonVariant::Neutral)
        .disabled(matches!(dialog, Dialog::Saving(_)))
        .on_press(|s: &mut H, tx: &mut Tx| cancel(s, tx))
        .build(k)
        .key("qa-log-cancel")
        .autofocus();
    let again = matches!(dialog, Dialog::Failed { .. }).then(|| {
        button(t!("common.retry"), ButtonVariant::Neutral)
            .on_press(|s: &mut H, tx: &mut Tx| retry(s, tx))
            .build(k)
            .key("qa-log-retry")
    });
    let submit_button = button("Use this log", ButtonVariant::Contrast)
        .disabled(!on || !choice.is_some_and(|choice| ready(choice.sheet())))
        .on_press(|s: &mut H, tx: &mut Tx| submit(s, tx))
        .build(k)
        .key("qa-log-submit");
    let inner = col()
        .w_full()
        .shrink()
        .min_h(0.0)
        .clip_rounded(12.0)
        .child(header)
        .child(body)
        .children(status.map(|status| col().w_full().px(16.0).pb(16.0).child(status)))
        .child(row().w_full().padding(16.0).gap(8.0).child(spacer()).child(cancel_button).children(again).child(submit_button));
    let card = col()
        .key("qa-log-card")
        .role("dialog")
        .label_static(title)
        .radius(12.0)
        .fill(p.layer1)
        .elevate(p.overlay)
        .modal_tx(true, |s: &mut H, tx: &mut Tx| cancel(s, tx))
        .child(inner);
    sized_modal("qa-log", p, DialogSize::Normal, Fit::Content, dialog_window(cx, s.zoom()), card)
}
