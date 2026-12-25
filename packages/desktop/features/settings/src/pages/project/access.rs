//! Readable entries are loaded on the settings worker. Only the banker sees the full list.
use opencode_i18n::t;
use opencode_kit::integration::location_query;
use opencode_kit::wire_error::{WireError, WireKind};
use opencode_kit::{client::Server, project::ProjectSelection};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::ButtonVariant;
use serde_json::{Value, json};
use std::io::ErrorKind;
use std::sync::Arc;

use super::{COPY, Field, Project, SettingsHost, TITLE, patch, project_meta};
use crate::jobs::SettingsReply;
use crate::switch;
use super::workbook;
use crate::pages::{filter_field, ghost_button};

const PAGE_SIZE: usize = 6;

#[derive(Default)]
pub(super) struct Filter {
    query: TextEdit,
    state: FilterState,
}

enum FilterState {
    All { start: usize },
    Selected { start: usize },
}

impl Default for FilterState {
    fn default() -> Self {
        Self::All { start: 0 }
    }
}

enum FilterEvent {
    Search,
    ToggleMode,
    Page(usize),
}

enum FilterEffect {
    None,
    Redraw,
}

impl FilterEffect {
    fn apply(self, tx: &mut Tx) {
        if let Self::Redraw = self {
            tx.instant();
        }
    }
}

impl FilterState {
    fn step(&mut self, event: FilterEvent) -> FilterEffect {
        match event {
            FilterEvent::Search => {
                match self {
                    Self::All { start } | Self::Selected { start } => *start = 0,
                }
                // The shared search field owns its edit and redraw.
                FilterEffect::None
            }
            FilterEvent::ToggleMode => {
                *self = match self {
                    Self::All { .. } => Self::Selected { start: 0 },
                    Self::Selected { .. } => Self::All { start: 0 },
                };
                FilterEffect::Redraw
            }
            FilterEvent::Page(target) => {
                match self {
                    Self::All { start } | Self::Selected { start } => *start = target,
                }
                FilterEffect::Redraw
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    name: String,
    folder: bool,
    /// Why the agent can't read it.
    problem: Option<&'static str>,
}

/// Why the project folder can't be listed.
#[derive(Clone, Debug)]
pub enum Fault {
    Missing,
    Denied,
    Other(String),
}

impl Fault {
    fn message(&self) -> &str {
        match self {
            Self::Missing => "The project folder was moved or renamed, or its drive isn't connected. Restore it, then retry.",
            Self::Denied => "OpenDiligence isn't allowed to open the project folder. Check the folder's permissions, then retry.",
            Self::Other(message) => message,
        }
    }
}

#[derive(Default)]
pub enum Access {
    #[default]
    Loading,
    Ready(Vec<Entry>),
    ConfirmRemoval { items: Vec<Entry>, item: Entry },
    Saving(Vec<Entry>),
    Unavailable(Fault),
}

pub(crate) enum Event<'a> {
    Load { dir: &'a str, reset: bool },
    Loaded(Result<Vec<Entry>, Fault>),
    Toggle { item: Entry, selection: Arc<ProjectSelection> },
    ConfirmRemoval(Arc<ProjectSelection>),
    CancelRemoval,
    SaveWorkbook { body: Value, attempt: Option<u64> },
    SaveWeb(Value),
    Saved,
}

pub(crate) enum Effect {
    None,
    CheckLocation,
    Save { field: Field, body: Value },
}

impl Access {
    pub(crate) fn step(&mut self, event: Event<'_>) -> Effect {
        let (item, mut selection, removing) = match event {
            Event::Load { dir, reset } => {
                if reset { *self = Self::Loading; }
                return if dir.is_empty() { Effect::None } else { Effect::CheckLocation };
            }
            Event::Loaded(entries) => {
                if !matches!(self, Self::Saving(_)) {
                    *self = entries.map_or_else(Self::Unavailable, Self::Ready);
                }
                return Effect::None;
            }
            Event::Toggle { item, selection } => (item, selection, false),
            Event::ConfirmRemoval(selection) => {
                let Self::ConfirmRemoval { items, item } = self else { return Effect::None };
                let item = item.clone();
                *self = Self::Ready(std::mem::take(items));
                (item, selection, true)
            }
            Event::CancelRemoval => {
                if let Self::ConfirmRemoval { items, .. } = self {
                    *self = Self::Ready(std::mem::take(items));
                }
                return Effect::None;
            }
            Event::SaveWorkbook { body, attempt } => {
                let Self::Ready(items) = self else { return Effect::None };
                *self = Self::Saving(std::mem::take(items));
                return Effect::Save { field: Field::Workbook(attempt), body };
            }
            Event::SaveWeb(body) => {
                let Self::Ready(items) = self else { return Effect::None };
                *self = Self::Saving(std::mem::take(items));
                return Effect::Save { field: Field::Web, body };
            }
            Event::Saved => {
                if let Self::Saving(items) = self {
                    *self = Self::Ready(std::mem::take(items));
                }
                return Effect::None;
            }
        };

        let Self::Ready(items) = self else { return Effect::None };
        let selected = Arc::make_mut(&mut selection);
        let names = if item.folder { &mut selected.folders } else { &mut selected.files };
        if names.contains(&item.name) {
            if !removing {
                *self = Self::ConfirmRemoval { items: std::mem::take(items), item };
                return Effect::None;
            }
            names.retain(|name| name != &item.name);
        } else if removing {
            // The grant may already have disappeared while confirmation was open.
            return Effect::None;
        } else {
            names.push(item.name);
        }
        let body = json!({ "selection": selected });
        *self = Self::Saving(std::mem::take(items));
        Effect::Save { field: Field::Access, body }
    }
}

/// Looks for the project folder and its Q&A log, and lists what is in the folder.
pub(crate) fn check(srv: &Server, dir: String, log: Option<String>) -> SettingsReply {
    let path = format!("/api/location{}", location_query(Some(&dir)));
    let missing = match srv.get_json_with(&path, |bytes| {
        opencode_kit::json::from_slice::<opencode_kit::json::lenient::StrictIgnored>(bytes)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }) {
        Ok(()) => Some(false),
        Err(WireError { kind: WireKind::Status { tag: Some(tag), .. }, .. }) if tag == "LocationNotFoundError" => Some(true),
        // Generic errors / timeouts / offline do not prove the folder is missing (`location-machine.ts:86`).
        Err(_) => None,
    };
    let entries = entries(srv, &dir);
    // The server stops looking for the folder once it has loaded the project.
    let missing = if matches!(entries, Err(Fault::Missing)) { Some(true) } else { missing };
    let missing_log = log.filter(|file| {
        let path = std::path::Path::new(&dir).join(file);
        entries.is_ok() && std::fs::symlink_metadata(path).is_err_and(|e| e.kind() == ErrorKind::NotFound)
    });
    SettingsReply::ProjectLocationChecked { entries, dir, missing_log, missing }
}

pub fn entries(server: &Server, dir: &str) -> Result<Vec<Entry>, Fault> {
    if !server.is_local() { return Err(Fault::Other("Could not load file access.".to_owned())); }
    let files = std::fs::read_dir(dir).map_err(|error| match error.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => Fault::Missing,
        ErrorKind::PermissionDenied => Fault::Denied,
        _ => Fault::Other(format!("Could not open the project folder. {error}")),
    })?;
    let mut items = Vec::new();
    // One unreadable entry doesn't hide the others.
    for file in files.flatten() {
        let Ok(kind) = file.file_type() else { continue };
        if !kind.is_dir() && !kind.is_file() { continue; }
        let Ok(name) = file.file_name().into_string() else { continue };
        let problem = (kind.is_dir() && std::fs::read_dir(file.path()).is_err()).then_some("Can't be opened");
        items.push(Entry { name, folder: kind.is_dir(), problem });
    }
    items.sort_by(|a, b| b.folder.cmp(&a.folder).then_with(|| a.name.cmp(&b.name)));
    Ok(items)
}

/// Selected files and folders that are not in the project folder.
fn not_found(items: &[Entry], selection: &ProjectSelection) -> Vec<Entry> {
    let folders = selection.folders.iter().map(|name| (name, true));
    let files = selection.files.iter().map(|name| (name, false));
    folders.chain(files)
        .filter(|(name, folder)| !items.iter().any(|item| item.folder == *folder && item.name == **name))
        .map(|(name, folder)| Entry { name: name.clone(), folder, problem: Some("Not in the folder") })
        .collect()
}

fn retry<H: SettingsHost + 'static>(p: &Pal) -> El {
    ghost_button::<H>(p, "access-retry", t!("common.retry"), None, false, true, |s, _| super::check_location(s, true))
}

pub fn view<H: SettingsHost + opencode_ui::popup::PopupHost + 'static>(s: &H, p: &Pal, project: &Project) -> El {
    let body = col().w_full().py(16.0).gap(8.0)
        .child(text("Agent file access").font(TITLE).color(p.text))
        .child(text("Select what the agent can read. Folder access includes new files. Adding access keeps reviews running. Removing access cancels current and queued work in this project. You can continue in the same chat.").font(COPY).color(p.muted).wrap());
    let settings = &s.settings_pages().project;
    if project.directory != settings.dir { return body; }
    let state = &settings.access;
    let items = match state {
        Access::Loading => return body.child(text("Loading…").font(COPY).color(p.muted)),
        Access::Unavailable(fault) => {
            return body
                .child(text(fault.message().to_owned()).font(COPY).color(p.danger).wrap())
                .child(row().child(retry::<H>(p)));
        }
        Access::Ready(items) | Access::ConfirmRemoval { items, .. } | Access::Saving(items) => items,
    };
    let Some(selection) = project_meta(&project.id).selection else {
        return body.child(text("Loading…").font(COPY).color(p.muted));
    };
    let log = workbook::view(s, p, &selection);
    let enabled = s.can_write() && matches!(state, Access::Ready(_));
    let web = web(s, p, selection.experimental.web, enabled);
    let filter = &settings.access_filter;
    let (selected_only, offset) = match filter.state {
        FilterState::All { start } => (false, start),
        FilterState::Selected { start } => (true, start),
    };
    let gone = not_found(items, &selection);
    let large = gone.len() + items.len() > PAGE_SIZE;
    let query = if large { filter.query.text.trim().to_lowercase() } else { String::new() };
    let selected = |item: &Entry| {
        let names = if item.folder { &selection.folders } else { &selection.files };
        names.contains(&item.name)
    };
    let matches: Vec<_> = gone.iter().chain(items).filter(|item| {
        (!large || !selected_only || selected(item)) && (query.is_empty() || item.name.to_lowercase().contains(&query))
    }).collect();
    let count = matches.len();
    let start = if offset < count { offset } else { 0 };
    let end = (start + PAGE_SIZE).min(count);
    let mut body = body;
    if large {
        let search = filter_field::<H>(p, "access-search", "Find files and folders", &filter.query, |pages| {
            let filter = &mut pages.project.access_filter;
            filter.state.step(FilterEvent::Search);
            &mut filter.query
        });
        let mode = if selected_only { "Show all" } else { "Selected only" };
        let label = if count == 0 { "No matches".to_owned() } else { format!("{}–{end} of {count}", start + 1) };
        body = body.child(search).child(
            row().w_full().center_y().gap(6.0)
                .child(text(label).font(COPY).color(p.muted).grow(1.0))
                .child(ghost_button::<H>(p, "access-selected", mode, None, false, true, |s, tx| {
                    let filter = &mut s.settings_pages_mut().project.access_filter;
                    filter.state.step(FilterEvent::ToggleMode).apply(tx);
                }))
                .child(ghost_button::<H>(p, "access-back", "Previous", None, false, start > 0, move |s, tx| {
                    let filter = &mut s.settings_pages_mut().project.access_filter;
                    filter.state.step(FilterEvent::Page(start.saturating_sub(PAGE_SIZE))).apply(tx);
                }))
                .child(ghost_button::<H>(p, "access-next", "Next", None, false, end < count, move |s, tx| {
                    let filter = &mut s.settings_pages_mut().project.access_filter;
                    filter.state.step(FilterEvent::Page(end)).apply(tx);
                })),
        );
    }
    if let Access::ConfirmRemoval { item, .. } = state {
        if s.can_write() {
            let cancel = button("Cancel", ButtonVariant::Ghost)
                .on_press(|s: &mut H, tx: &mut Tx| finish_removal(s, false, tx))
                .build(&kit(p));
            let confirm = button("Remove access", ButtonVariant::Danger)
                .on_press(|s: &mut H, tx: &mut Tx| finish_removal(s, true, tx))
                .build(&kit(p));
            let mut message = format!("Removing access to {} cancels current and queued work in this project. Your chats and unsent drafts stay here. You can continue with the remaining sources.", item.name);
            if let Some(log) = selection.experimental.qa.as_deref()
                && if item.folder { log.file.split_once('/').is_some_and(|(folder, _)| folder == item.name) } else { log.file == item.name }
            {
                message.push_str(&if item.folder {
                    format!(" The project's Q&A log, {}, is in this folder. You will have to choose it again.", log.file)
                } else {
                    " This file is also the project's Q&A log. You will have to choose it again.".to_owned()
                });
            }
            body = body.child(text(message).font(COPY).color(p.muted).wrap())
                .child(row().gap(8.0).child(cancel).child(confirm));
        }
    }
    let access = body.children(matches[start..end].iter().map(|&item| {
        let name = if item.folder { format!("{}/", item.name) } else { item.name.clone() };
        let control = switch(p, &format!("access-{name}"), selected(item)).label(format!("Allow reading {name}"));
        let control = if enabled {
            let item = item.clone();
            control.on_press(move |s: &mut H, tx: &mut Tx| toggle(s, item.clone(), tx))
        } else { control.disabled(true) };
        row().key(format!("entry-{name}")).w_full().center_y().gap(8.0)
            .child(text(name).font(COPY).color(p.text).grow(1.0).truncate())
            .children(item.problem.map(|problem| text(problem).font(COPY).color(p.danger)))
            .child(control)
    }));
    if cfg!(target_arch = "wasm32") || !s.is_live() {
        return col().w_full().child(log).child(web).child(access);
    }
    let unreadable = items.iter().any(|item| item.problem.is_some() && selected(item));
    let status = if matches!(state, Access::Saving(_)) {
        "Saving access…"
    } else if settings.failed.contains(&Field::Access) {
        "Could not save file access. Retry before continuing."
    } else if items.is_empty() {
        "The project folder is empty. Is its drive connected?"
    } else if unreadable {
        "The agent can't open some of the selected folders. Check their permissions, then retry."
    } else if !gone.is_empty() {
        "Some selected items are not in the folder. If they were moved or renamed, put them back or select them again."
    } else if selection.files.is_empty() && selection.folders.is_empty() {
        "No files shared. Turn on a file or folder to let the agent read it."
    } else {
        "Access saved. You can change it here at any time."
    };
    let done = (!s.is_settings_window()).then(|| {
        button("Done", ButtonVariant::Neutral)
            .disabled(!enabled || settings.failed.contains(&Field::Access))
            .on_press(|s: &mut H, tx: &mut Tx| crate::toggle_settings(s, tx))
            .build(&kit(p))
            .key("project-access-done")
    });
    let footer = row().w_full().center_y().gap(12.0)
        .child(text(status).font(COPY).color(p.muted).grow(1.0).wrap())
        .children((items.is_empty() || unreadable || !gone.is_empty()).then(|| retry::<H>(p)))
        .children(done);
    col().w_full().child(access.child(footer)).child(web).child(log.pb(16.0))
}

fn web<H: SettingsHost + 'static>(s: &H, p: &Pal, on: bool, enabled: bool) -> El {
    let control = switch(p, "web-access", on).label("Web access");
    let control = if enabled {
        control.on_press(|s: &mut H, tx: &mut Tx| toggle_web(s, tx))
    } else { control.disabled(true) };
    let failed = s.settings_pages().project.failed.contains(&Field::Web);
    col().w_full().pt(12.0).gap(8.0)
        .child(row().w_full().center_y().gap(8.0)
            .child(text("Web access").font(TITLE).color(p.text).grow(1.0))
            .child(control))
        .child(text("Let the agent open web pages, and show web pictures in its replies, in this project. Both load from this computer without asking you first, and each site sees the full address. The agent writes the addresses, so they can contain details from your documents. Each page it opens is listed in the chat.").font(COPY).color(p.muted).wrap())
        .children(failed.then(|| text("Could not save web access. Try again.").font(COPY).color(p.danger)))
}

fn toggle_web(s: &mut dyn SettingsHost, tx: &mut Tx) {
    let Some((id, selection)) = editable_selection(s) else { return };
    let body = json!({
        "selection": { "folders": selection.folders, "files": selection.files, "experimental": { "web": !selection.experimental.web } },
    });
    let state = &mut s.settings_pages_mut().project.access;
    if let Effect::Save { field, body } = state.step(Event::SaveWeb(body)) {
        patch(s, &id, field, body, tx);
    }
}

fn finish_removal(s: &mut dyn SettingsHost, confirmed: bool, tx: &mut Tx) {
    let target = if confirmed { editable_selection(s) } else { None };
    let state = &mut s.settings_pages_mut().project.access;
    let Some((id, selection)) = target else {
        state.step(Event::CancelRemoval);
        return;
    };
    if let Effect::Save { field, body } = state.step(Event::ConfirmRemoval(selection)) {
        patch(s, &id, field, body, tx);
    }
}

fn toggle(s: &mut dyn SettingsHost, item: Entry, tx: &mut Tx) {
    let Some((id, selection)) = editable_selection(s) else { return };
    let state = &mut s.settings_pages_mut().project.access;
    if let Effect::Save { field, body } = state.step(Event::Toggle { item, selection }) {
        patch(s, &id, field, body, tx);
    }
}

pub(super) fn editable_selection(s: &dyn SettingsHost) -> Option<(String, Arc<ProjectSelection>)> {
    if !s.can_write() { return None; }
    let id = super::active_project_id(s)?;
    let selection = project_meta(&id).selection?;
    Some((id, selection))
}
