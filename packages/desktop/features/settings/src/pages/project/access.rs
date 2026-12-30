//! Readable entries are loaded on the settings worker. Only the banker sees the full list.
use opencode_kit::{client::Server, project::ProjectSelection};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::ButtonVariant;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Arc;

use super::{COPY, Field, Project, SettingsHost, TITLE, patch, project_meta};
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

#[derive(Clone, Debug)]
pub struct Entry {
    name: String,
    folder: bool,
    status: EntryStatus,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EntryStatus {
    Available,
    /// Core never follows links, because they can lead out of the deal.
    Link,
    Missing,
}

#[derive(Default)]
pub enum Access {
    #[default]
    Loading,
    Ready(Vec<Entry>),
    ConfirmRemoval { items: Vec<Entry>, index: usize, before: Arc<ProjectSelection> },
    Saving(Vec<Entry>),
    Unavailable,
}

pub(crate) enum Event<'a> {
    Load { dir: &'a str, reset: bool },
    Loaded(Option<Vec<Entry>>),
    Toggle { index: usize, selection: Arc<ProjectSelection> },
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
        let (index, mut selection, removing) = match event {
            Event::Load { dir, reset } => {
                if reset { *self = Self::Loading; }
                return if dir.is_empty() { Effect::None } else { Effect::CheckLocation };
            }
            Event::Loaded(entries) => {
                if !matches!(self, Self::Saving(_)) {
                    *self = entries.map_or(Self::Unavailable, Self::Ready);
                }
                return Effect::None;
            }
            Event::Toggle { index, selection } => (index, selection, false),
            Event::ConfirmRemoval(selection) => {
                let Self::ConfirmRemoval { items, index, before } = self else { return Effect::None };
                if *before != selection || workbook::blocked(&selection, &items[*index].name, items[*index].folder) {
                    return Effect::None;
                }
                let index = *index;
                *self = Self::Ready(std::mem::take(items));
                (index, selection, true)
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
        let Some(item) = items.get(index) else { return Effect::None };
        let names = if item.folder { &selection.folders } else { &selection.files };
        if !removing && names.contains(&item.name) {
            *self = Self::ConfirmRemoval { items: std::mem::take(items), index, before: selection };
            return Effect::None;
        }
        // A saved entry can be revoked even when it can no longer be granted.
        if !removing && item.status != EntryStatus::Available { return Effect::None; }
        let selected = Arc::make_mut(&mut selection);
        let names = if item.folder { &mut selected.folders } else { &mut selected.files };
        if removing {
            names.retain(|name| name != &item.name);
        } else {
            names.push(item.name.clone());
        }
        let body = json!({ "selection": selected });
        *self = Self::Saving(std::mem::take(items));
        Effect::Save { field: Field::Access, body }
    }
}

pub fn entries(server: &Server, dir: &str, selection: Option<&ProjectSelection>) -> Option<Vec<Entry>> {
    if !server.is_local() { return None; }
    let mut folders = HashSet::new();
    let mut files = HashSet::new();
    if let Some(selection) = selection {
        folders.extend(selection.folders.iter().map(String::as_str));
        files.extend(selection.files.iter().map(String::as_str));
    }
    let mut items = Vec::new();
    for file in std::fs::read_dir(dir).ok()? {
        let file = file.ok()?;
        let kind = file.file_type().ok()?;
        if !kind.is_dir() && !kind.is_file() && !kind.is_symlink() { continue; }
        let Ok(name) = file.file_name().into_string() else { continue };
        let missing = if kind.is_dir() { &mut folders } else { &mut files };
        missing.remove(name.as_str());
        let status = if kind.is_symlink() { EntryStatus::Link } else { EntryStatus::Available };
        items.push(Entry { name, folder: kind.is_dir(), status });
    }
    for (folder, missing) in [(true, folders), (false, files)] {
        items.extend(missing.into_iter().map(|name| Entry {
            name: name.to_owned(), folder, status: EntryStatus::Missing,
        }));
    }
    items.sort_by(|a, b| b.folder.cmp(&a.folder).then_with(|| a.name.cmp(&b.name)));
    Some(items)
}

pub fn view<H: SettingsHost + opencode_ui::popup::PopupHost + 'static>(s: &H, p: &Pal, project: &Project) -> El {
    let body = col().w_full().py(16.0).gap(8.0)
        .child(text("Agent file access").font(TITLE).color(p.text))
        .child(text("Select what the agent can read. Folder access includes new files. If you remove access, chats go on but can't open those files any more.").font(COPY).color(p.muted).wrap());
    let settings = &s.settings_pages().project;
    if project.directory != settings.dir { return body; }
    let state = &settings.access;
    let items = match state {
        Access::Loading => return body.child(text("Loading…").font(COPY).color(p.muted)),
        Access::Unavailable => {
            return body.child(text("Could not load file access.").font(COPY).color(p.danger))
                .children(project_meta(&project.id).selection.map(|selection| workbook::view(s, p, &selection)));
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
    let large = items.len() > PAGE_SIZE;
    let query = if large { filter.query.text.trim().to_lowercase() } else { String::new() };
    let selected = |item: &Entry| {
        let names = if item.folder { &selection.folders } else { &selection.files };
        names.contains(&item.name)
    };
    // Keep the original index so a filtered row still toggles the correct grant.
    let matches: Vec<_> = items.iter().enumerate().filter(|(_, item)| {
        if (item.status == EntryStatus::Missing || (large && selected_only)) && !selected(item) { return false; }
        query.is_empty() || item.name.to_lowercase().contains(&query)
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
    if let Access::ConfirmRemoval { items, index, before } = state {
        if s.can_write() && let Some(item) = items.get(*index) {
            let cancel = button("Cancel", ButtonVariant::Ghost)
                .on_press(|s: &mut H, tx: &mut Tx| finish_removal(s, false, tx))
                .build(&kit(p));
            let confirm = button("Remove access", ButtonVariant::Danger)
                .disabled(*before != selection || workbook::blocked(&selection, &item.name, item.folder))
                .on_press(|s: &mut H, tx: &mut Tx| finish_removal(s, true, tx))
                .build(&kit(p));
            let message = if *before != selection {
                "File access changed. Cancel and review the current settings.".to_owned()
            } else {
                let warning = workbook::warning(&selection, &item.name, item.folder);
                format!("Chats go on, but can no longer open {}. Text they have already read stays in the chat.{warning}", item.name)
            };
            body = body.child(text(message).font(COPY).color(p.muted).wrap())
                .child(row().gap(8.0).child(cancel).child(confirm));
        }
    }
    let access = body.children(matches[start..end].iter().map(|&(i, item)| {
        let name = if item.folder { format!("{}/", item.name) } else { item.name.clone() };
        if item.status == EntryStatus::Link && !selected(item) {
            return row().key(format!("entry-{i}")).w_full().center_y().gap(8.0)
                .child(text(name).font(COPY).color(p.muted).grow(1.0).truncate())
                .child(text("Link, can’t be read. Add the original instead.").font(COPY).color(p.muted));
        }
        let control = switch(p, &format!("access-{i}"), selected(item)).label(format!("Allow reading {name}"));
        let control = if enabled {
            control.on_press(move |s: &mut H, tx: &mut Tx| toggle(s, i, tx))
        } else { control.disabled(true) };
        row().key(format!("entry-{i}")).w_full().center_y().gap(8.0)
            .child(text(name).font(COPY).color(p.text).grow(1.0).truncate())
            .children(match item.status {
                EntryStatus::Missing => Some(text("Missing").font(COPY).color(p.warning)),
                EntryStatus::Link => Some(text("Link, can’t be read.").font(COPY).color(p.muted)),
                EntryStatus::Available => None,
            })
            .child(control)
    }));
    if cfg!(target_arch = "wasm32") || !s.is_live() {
        return col().w_full().child(log).child(web).child(access);
    }
    let status = if matches!(state, Access::Saving(_)) {
        "Saving access…"
    } else if settings.failed.contains(&Field::Access) {
        "Could not save file access. Retry before continuing."
    } else if items.iter().any(|item| item.status == EntryStatus::Missing && selected(item)) {
        "Some selections are missing. Restore them at their original paths or remove access."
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

fn toggle(s: &mut dyn SettingsHost, index: usize, tx: &mut Tx) {
    let Some((id, selection)) = editable_selection(s) else { return };
    let state = &mut s.settings_pages_mut().project.access;
    if let Effect::Save { field, body } = state.step(Event::Toggle { index, selection }) {
        patch(s, &id, field, body, tx);
    }
}

pub(super) fn editable_selection(s: &dyn SettingsHost) -> Option<(String, Arc<ProjectSelection>)> {
    if !s.can_write() { return None; }
    let id = super::active_project_id(s)?;
    let selection = project_meta(&id).selection?;
    Some((id, selection))
}
