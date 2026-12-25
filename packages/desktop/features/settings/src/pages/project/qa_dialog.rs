//! Picks the worksheet, heading row and columns of a workbook for the Q&A log. Nothing is saved
//! until the banker submits, and the server checks the choice against the workbook then.
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

use opencode_i18n::t;
use opencode_kit::client::{Server, WORKBOOK_TIMEOUT};
use opencode_kit::project::{HeadingRow, LogColumns, SelectedSheet, SheetCandidate};
use opencode_kit::wire_error::{WireError, WireKind};
use opencode_search::query::percent_encode;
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
    Loading { target: Target, attempt: u64 },
    Failed { target: Target, message: String },
    Choosing { choice: Choice, error: Option<String> },
    Saving(Choice),
}

/// A workbook, and the sheet of the saved log that the choice takes the place of.
#[derive(Clone)]
pub(super) struct Target {
    pub(super) file: String,
    pub(super) sheet: Option<String>,
}

/// The workbook's sheets. Each keeps its heading row, and each row the columns chosen in it.
pub(super) struct Choice {
    target: Target,
    attempt: u64,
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
    Open { target: Target, attempt: u64 },
    Loaded { attempt: u64, result: Result<Vec<SheetCandidate>, String>, saved: &'a [SelectedSheet] },
    Pick(Pick),
    Submit,
    /// The save came back, with why it failed.
    Settled(Option<String>),
    Close,
}

impl Dialog {
    /// Moves the dialog on. A submitted choice comes back as the log to save, with its attempt and target.
    fn step(&mut self, event: Event<'_>) -> Option<(u64, Target, Value)> {
        let mut save = None;
        *self = match (std::mem::take(self), event) {
            (_, Event::Open { target, attempt }) => Self::Loading { target, attempt },
            (Self::Loading { target, attempt: asked }, Event::Loaded { attempt, result, saved }) if asked == attempt => match result {
                Ok(sheets) => Self::Choosing { choice: Choice::new(target, attempt, sheets, saved), error: None },
                Err(message) => Self::Failed { target, message },
            },
            (Self::Choosing { mut choice, .. }, Event::Pick(pick)) => {
                choice.pick(pick);
                Self::Choosing { choice, error: None }
            }
            (Self::Choosing { choice, .. }, Event::Submit) if ready(choice.sheet()) => {
                let sheet = choice.sheet();
                let log = json!({
                    "file": choice.target.file,
                    "sheet": sheet.name,
                    "create": false,
                    "columns": heading_row(sheet).map(|row| &row.columns),
                });
                save = Some((choice.attempt, choice.target.clone(), log));
                Self::Saving(choice)
            }
            (Self::Saving(choice), Event::Settled(Some(message))) => Self::Choosing { choice, error: Some(message) },
            (Self::Saving(_), Event::Settled(None)) | (_, Event::Close) => Self::Closed,
            (state, _) => state,
        };
        save
    }
}

impl Choice {
    /// Starts on the sheet of the log to change, else on the first other one the app can read as a log.
    fn new(target: Target, attempt: u64, mut sheets: Vec<SheetCandidate>, saved: &[SelectedSheet]) -> Self {
        let log = |sheet: &SheetCandidate| saved.iter().find(|log| log.file == target.file && log.sheet == sheet.name);
        let current = (0..sheets.len())
            .min_by_key(|&i| {
                let sheet = &sheets[i];
                let other = target.sheet.as_ref() != Some(&sheet.name);
                // Many logs start with a cover sheet, which has no likely heading row.
                (other, !sheet.usable, log(sheet).is_some(), sheet.reason.is_some(), sheet.header.is_none())
            })
            .unwrap_or_default();
        for sheet in &mut sheets {
            sheet.header = sheet.header.or(sheet.rows.first().map(|row| row.row));
            if let Some(columns) = log(sheet).and_then(|log| log.columns.as_ref()) && sheet.usable {
                restore(sheet, columns);
            }
        }
        Self { target, attempt, sheets, current }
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
                settle(sheet);
            }
            Pick::Column(field, heading) => {
                if let Some(row) = sheet.rows.iter_mut().find(|row| Some(row.row) == sheet.header) {
                    row.columns.insert(field.to_owned(), heading);
                }
            }
        }
    }
}

/// Fills in the saved columns on the row that still has the most of their headings, then those that only
/// another list has. A column whose heading is gone stays open, because a guess could send answers to the
/// wrong one.
fn restore(sheet: &mut SheetCandidate, saved: &LogColumns) {
    let header = sheet.header;
    let rows = sheet.rows.iter_mut().rev().map(|row| {
        let found = saved.iter().filter_map(|(field, heading)| {
            let Some(heading) = heading else { return Some((field.clone(), None)) };
            let cell = row.cells.iter().find(|cell| same(cell, heading))?;
            Some((field.clone(), Some(cell.clone())))
        });
        (found.collect::<LogColumns>(), row)
    });
    if let Some((columns, row)) = rows.max_by_key(|(columns, row)| (columns.len(), Some(row.row) == header)) {
        let held = columns.values().any(Option::is_some);
        sheet.header = Some(row.row);
        row.columns = columns;
        let others = elsewhere(sheet);
        for (field, heading) in saved.iter().filter_map(|(field, heading)| Some((field, heading.as_ref()?))) {
            if let Some((cell, _)) = others.iter().find(|(cell, _)| same(cell, heading))
                && let Some(row) = sheet.rows.iter_mut().find(|row| Some(row.row) == sheet.header)
            {
                row.columns.entry(field.clone()).or_insert_with(|| Some(cell.clone()));
            }
        }
        if held {
            settle(sheet);
        }
    }
}

/// The server ignores case, spaces and line breaks in headings too.
fn same(a: &str, b: &str) -> bool {
    one_line(a).to_lowercase() == one_line(b).to_lowercase()
}

/// The headings that only other lists of the sheet have, with their row.
fn elsewhere(sheet: &SheetCandidate) -> Vec<(String, u32)> {
    let own = heading_row(sheet).map_or(&[][..], |row| &row.cells);
    // By a name the app knows, or the one chosen for this list.
    let has = |row: &HeadingRow, field: &str| {
        matches!(row.columns.get(field), Some(Some(_)))
            || matches!(chosen(sheet, field), Some(Some(heading)) if row.cells.iter().any(|cell| same(cell, heading)))
    };
    let lists = sheet.rows.iter().filter(|row| {
        // Group headings can be directly above the headings.
        sheet.header.is_some_and(|header| header.abs_diff(row.row) > 1)
            && has(row, "question")
            && (has(row, "answer") || has(row, "number"))
    });
    let mut out: Vec<(String, u32)> = Vec::new();
    for (cell, row) in lists.flat_map(|row| row.cells.iter().map(|cell| (cell, row.row))) {
        if !own.iter().chain(out.iter().map(|(cell, _)| cell)).any(|other| same(other, cell)) {
            out.push((cell.clone(), row));
        }
    }
    out
}

/// Two rows look like heading rows. A chosen column doesn't settle that, a chosen row does.
fn settle(sheet: &mut SheetCandidate) {
    if sheet.second.take().is_some() {
        sheet.reason = None;
    }
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn heading_row(sheet: &SheetCandidate) -> Option<&HeadingRow> {
    sheet.rows.iter().find(|row| Some(row.row) == sheet.header)
}

/// What `field` is set to, if anything yet.
fn chosen<'a>(sheet: &'a SheetCandidate, field: &str) -> Option<&'a Option<String>> {
    heading_row(sheet)?.columns.get(field)
}

fn has_question(sheet: &SheetCandidate) -> bool {
    matches!(chosen(sheet, "question"), Some(Some(_)))
}

fn ready(sheet: &SheetCandidate) -> bool {
    sheet.usable && has_question(sheet) && FIELDS.iter().all(|(field, _)| chosen(sheet, field).is_some())
}

/// Runs `event` and keeps the overlay stack in step with the dialog.
fn dispatch(s: &mut dyn SettingsHost, event: Event<'_>) -> Option<(u64, Target, Value)> {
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

/// Opens on the workbook of `target` and asks the server for its sheets.
pub(super) fn open(s: &mut dyn SettingsHost, id: String, target: Target) {
    static NEXT_ATTEMPT: AtomicU64 = AtomicU64::new(0);
    let attempt = NEXT_ATTEMPT.fetch_add(1, Ordering::Relaxed);
    let file = target.file.clone();
    dispatch(s, Event::Open { target, attempt });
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
    let saved = selection.as_ref().map_or(&[][..], |selection| &selection.experimental.qa);
    dispatch(s, Event::Loaded { attempt, result, saved });
}

/// A failed save shows in the dialog that asked for it, else as a toast.
pub(crate) fn save_settled(s: &mut dyn SettingsHost, attempt: Option<u64>, error: Option<String>) {
    let dialog = &s.settings_pages().project.qa_dialog;
    if matches!(dialog, Dialog::Saving(choice) if Some(choice.attempt) == attempt) {
        dispatch(s, Event::Settled(error));
        return;
    }
    if let Some(message) = error {
        s.toast_say("Could not save the Q&A log selection".into(), message);
    }
}

pub(crate) fn close(s: &mut dyn SettingsHost) {
    dispatch(s, Event::Close);
}

pub fn cancel(s: &mut dyn SettingsHost, tx: &mut Tx) {
    tx.instant();
    close(s);
}

fn retry(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, _)) = workbook::target(s) else { return };
    let Dialog::Failed { target, .. } = &s.settings_pages().project.qa_dialog else { return };
    let target = target.clone();
    tx.instant();
    open(s, id, target);
}

fn submit(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, selection)) = workbook::target(s) else { return };
    let Some((attempt, target, log)) = dispatch(s, Event::Submit) else { return };
    tx.instant();
    workbook::save_chosen(s, &id, &selection, &target, log, attempt, tx);
}

/// A labelled select that shows "Choose a column" until one of its `options` is `current`.
fn select<H: SettingsHost + PopupHost + 'static>(
    s: &H,
    p: &Pal,
    label: &str,
    options: Vec<(Pick, String)>,
    current: Option<Pick>,
    on: bool,
) -> El {
    let at = options.iter().position(|(pick, _)| Some(pick) == current.as_ref());
    let placeholder = at.is_none().then(|| (String::new(), "Choose a column".to_owned(), false));
    let (picks, rows): (Vec<_>, Vec<_>) =
        options.into_iter().enumerate().map(|(i, (pick, title))| (pick, (i.to_string(), title, on))).unzip();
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
        .key(format!("qa-log-{label}-row"))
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
        let title = match sheet.reason.as_deref().filter(|_| !sheet.usable) {
            None => sheet.name.clone(),
            Some(reason) => {
                let mark = ["hidden", "no headings"].into_iter().find(|mark| reason.contains(mark));
                format!("{} ({})", sheet.name, mark.unwrap_or("protected"))
            }
        };
        (Pick::Sheet(i), title)
    });
    let mut out = vec![select(s, p, "Worksheet", sheets.collect(), Some(Pick::Sheet(choice.current)), on)];
    let open = !sheet.usable || sheet.second.is_some() || !has_question(sheet);
    out.extend(sheet.reason.as_deref().filter(|_| open).map(note));
    if !sheet.usable {
        return out;
    }
    let rows = sheet.rows.iter().map(|row| (Pick::Row(row.row), format!("Row {}", row.row)));
    out.push(select(s, p, "Heading row", rows.collect(), sheet.header.map(Pick::Row), on));
    let cells = heading_row(sheet).map_or(&[][..], |row| &row.cells);
    let others = elsewhere(sheet);
    out.extend(FIELDS.iter().map(|&(field, label)| {
        let headings = cells.iter().map(|cell| (Pick::Column(field, Some(cell.clone())), one_line(cell)));
        let others = others.iter().map(|(cell, row)| {
            (Pick::Column(field, Some(cell.clone())), format!("{} (row {row})", one_line(cell)))
        });
        let none = (Pick::Column(field, None), "Not in this sheet".to_owned());
        let options = std::iter::once(none).chain(headings).chain(others);
        let current = chosen(sheet, field).map(|heading| Pick::Column(field, heading.clone()));
        select(s, p, label, options.collect(), current, on)
    }));
    if matches!(chosen(sheet, "question"), Some(None)) {
        out.push(note("Choose the Question column."));
    } else if !ready(sheet) {
        out.push(note("Choose a column or “Not in this sheet” for every field."));
    }
    out
}

pub fn view<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    let dialog = &s.settings_pages().project.qa_dialog;
    let failed = |message: &str| text(message.to_owned()).font(COPY).color(p.danger).role("alert").wrap();
    let (target, choice, status) = match dialog {
        Dialog::Closed => return Vec::new(),
        Dialog::Loading { target, .. } => {
            let checking = text("Checking worksheets…").font(COPY).color(p.muted).role("status");
            (target, None, Some(checking))
        }
        Dialog::Failed { target, message } => (target, None, Some(failed(message))),
        Dialog::Choosing { choice, error } => (&choice.target, Some(choice), error.as_deref().map(failed)),
        Dialog::Saving(choice) => (&choice.target, Some(choice), None),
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
            .child(text(target.file.clone()).font(COPY).color(p.text).wrap_anywhere())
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
        .children(status.map(|status| col().key("qa-log-status").w_full().px(16.0).pb(16.0).child(status)))
        .child(row().key("qa-log-footer").w_full().padding(16.0).gap(8.0).child(spacer()).child(cancel_button).children(again).child(submit_button));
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

/// Why the workbook request failed, in the server's words when it gave a reason.
pub(crate) fn workbook_error(error: &WireError, fallback: &str) -> String {
    if matches!(&error.kind, WireKind::Status { status: 503, tag: Some(tag), .. } if tag == "ServiceUnavailableError") {
        return "Workbook editing is unavailable. Check that your installation includes the matching workbook helper.".to_owned();
    }
    error.message().unwrap_or(fallback).to_owned()
}

pub(crate) fn workbook_sheets(srv: &Server, id: &str, file: &str) -> Result<Vec<SheetCandidate>, String> {
    let path = format!("/api/experimental/project/{}/workbook/sheets?file={}", percent_encode(id), percent_encode(file));
    let invalid = "Could not read the workbook’s sheets. Check file access and try again.";
    let mut value = srv.get_within(&path, WORKBOOK_TIMEOUT).map_err(|error| workbook_error(&error, invalid))?;
    let sheets = value.get_mut("sheets").map(Value::take).unwrap_or_default();
    let sheets: Vec<SheetCandidate> = serde_json::from_value(sheets).map_err(|_| invalid.to_owned())?;
    if sheets.is_empty() {
        return Err("No worksheets were found in this workbook.".to_owned());
    }
    Ok(sheets)
}
