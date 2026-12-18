//! Readable entries are loaded on the settings worker. Only the banker sees the full list.
use opencode_kit::client::Server;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, Tx, col, row, text};
use rune_kit::ButtonVariant;
use serde_json::json;
use std::sync::Arc;

use super::{COPY, Field, Project, SettingsHost, TITLE, patch, project_meta};
use crate::switch;

#[derive(Clone, Debug)]
pub struct Entry {
    name: String,
    folder: bool,
}

#[derive(Default)]
pub enum Access {
    #[default]
    Loading,
    Ready(Vec<Entry>),
    ConfirmRemoval { items: Vec<Entry>, index: usize },
    Saving(Vec<Entry>),
    Unavailable,
}

pub fn entries(server: &Server, dir: &str) -> Option<Vec<Entry>> {
    if !server.is_local() { return None; }
    let mut items = Vec::new();
    for file in std::fs::read_dir(dir).ok()? {
        let file = file.ok()?;
        let kind = file.file_type().ok()?;
        if !kind.is_dir() && !kind.is_file() { continue; }
        let Ok(name) = file.file_name().into_string() else { continue };
        items.push(Entry { name, folder: kind.is_dir() });
    }
    items.sort_by(|a, b| b.folder.cmp(&a.folder).then_with(|| a.name.cmp(&b.name)));
    Some(items)
}

pub fn view<H: SettingsHost + 'static>(s: &H, p: &Pal, project: &Project) -> El {
    let expansion = match s.live_access_expansion() {
        Some(true) => "Adding access keeps chats and reviews running.",
        Some(false) => "Adding access stops work in this project. Start a new chat to continue.",
        None => "Adding access may stop work in this project.",
    };
    let body = col().w_full().py(16.0).gap(8.0)
        .child(text("Agent file access").font(TITLE).color(p.text))
        .child(text(format!("The agent can read only selected files and folders, including new files in those folders. {expansion} Removing access stops work in this project. You can still read past chats. Start a new chat to continue.")).font(COPY).color(p.muted).wrap());
    let settings = &s.settings_pages().project;
    if project.directory != settings.dir { return body; }
    let state = &settings.access;
    let items = match state {
        Access::Loading => return body.child(text("Loading…").font(COPY).color(p.muted)),
        Access::Unavailable => return body.child(text("Could not load file access.").font(COPY).color(p.danger)),
        Access::Ready(items) | Access::ConfirmRemoval { items, .. } | Access::Saving(items) => items,
    };
    let Some(selection) = project_meta(&project.id).selection else {
        return body.child(text("Loading…").font(COPY).color(p.muted));
    };
    body.children(items.iter().enumerate().map(|(i, item)| {
        let name = if item.folder { format!("{}/", item.name) } else { item.name.clone() };
        let names = if item.folder { &selection.folders } else { &selection.files };
        let control = switch(p, &format!("access-{i}"), names.contains(&item.name)).label(name.clone());
        let control = if s.can_write() && matches!(state, Access::Ready(_)) {
            control.on_press(move |s: &mut H, tx: &mut Tx| toggle(s, i, false, tx))
        } else { control.disabled(true) };
        let entry = row().w_full().center_y().gap(8.0)
            .child(text(name).font(COPY).color(p.text).grow(1.0).truncate()).child(control);
        let entry = col().key(format!("entry-{i}")).w_full().gap(8.0).child(entry);
        if matches!(state, Access::ConfirmRemoval { index, .. } if *index == i) && s.can_write() {
            let cancel = button("Cancel", ButtonVariant::Ghost)
                .on_press(|s: &mut H, tx: &mut Tx| finish_removal(s, false, tx))
                .build(&kit(p));
            let confirm = button("Remove access", ButtonVariant::Danger)
                .on_press(|s: &mut H, tx: &mut Tx| finish_removal(s, true, tx))
                .build(&kit(p));
            entry.child(text("Removing access stops work in this project and closes its chats to new messages. Past chats stay readable. Start a new chat to continue.").font(COPY).color(p.muted).wrap())
                .child(row().gap(8.0).child(cancel).child(confirm))
        } else { entry }
    }))
}

fn finish_removal(s: &mut dyn SettingsHost, confirmed: bool, tx: &mut Tx) {
    let state = &mut s.settings_pages_mut().project.access;
    let Access::ConfirmRemoval { items, index } = state else { return };
    let index = *index;
    *state = Access::Ready(std::mem::take(items));
    if confirmed { toggle(s, index, true, tx); }
}

fn toggle(s: &mut dyn SettingsHost, index: usize, confirmed_removal: bool, tx: &mut Tx) {
    if !s.can_write() { return; }
    let Some(id) = super::active_project_id(s) else { return };
    let Some(mut selection) = project_meta(&id).selection else { return };
    let state = &mut s.settings_pages_mut().project.access;
    let Access::Ready(items) = state else { return };
    let Some(item) = items.get(index) else { return };
    let selected = Arc::make_mut(&mut selection);
    let names = if item.folder { &mut selected.folders } else { &mut selected.files };
    if names.contains(&item.name) {
        if !confirmed_removal {
            *state = Access::ConfirmRemoval { items: std::mem::take(items), index };
            return;
        }
        names.retain(|name| name != &item.name);
    } else if confirmed_removal {
        // The grant may already have disappeared while confirmation was open.
        return;
    } else {
        names.push(item.name.clone());
    }
    let body = json!({ "selection": selected });
    *state = Access::Saving(std::mem::take(items));
    patch(s, &id, Field::Access, body, tx);
}
