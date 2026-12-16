//! Readable entries are loaded on the settings worker. Only the banker sees the full list.
use opencode_kit::client::Server;
use opencode_ui::palette::Pal;
use rune::{El, Tx, col, row, text};
use serde_json::{Value, json};

use super::{COPY, Field, SettingsHost, TITLE, patch};
use crate::switch;

#[derive(Clone, Debug)]
pub struct Entry {
    name: String,
    folder: bool,
    selected: bool,
}

#[derive(Default)]
pub enum Access {
    #[default]
    Loading,
    Ready(Vec<Entry>),
    Saving(Vec<Entry>),
    Unavailable,
}

pub fn entries(server: &Server, dir: &str) -> Option<Vec<Entry>> {
    if !server.is_local() { return None; }
    let projects = server.get("/api/project").ok()?;
    let list = projects.get("data").unwrap_or(&projects).as_array()?;
    let project = list.iter().find(|v| v["canonical"].as_str() == Some(dir))?;
    let mut items = Vec::new();
    for file in std::fs::read_dir(dir).ok()? {
        let file = file.ok()?;
        let kind = file.file_type().ok()?;
        if !kind.is_dir() && !kind.is_file() { continue; }
        let Ok(name) = file.file_name().into_string() else { continue };
        let key = if kind.is_dir() { "folders" } else { "files" };
        let selected = project["selection"][key].as_array().is_some_and(|names| names.iter().any(|v| v == &name));
        items.push(Entry { name, folder: kind.is_dir(), selected });
    }
    items.sort_by(|a, b| b.folder.cmp(&a.folder).then_with(|| a.name.cmp(&b.name)));
    Some(items)
}

pub fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> El {
    let body = col().w_full().py(16.0).gap(8.0)
        .child(text("Agent file access").font(TITLE).color(p.text))
        .child(text("Choose folders and files the agent can read. Folders include their contents. Start a new chat after changing access.").font(COPY).color(p.muted).wrap());
    let state = &s.settings_pages().project.access;
    let items = match state {
        Access::Loading => return body.child(text("Loading…").font(COPY).color(p.muted)),
        Access::Unavailable => return body.child(text("Could not load file access.").font(COPY).color(p.danger)),
        Access::Ready(items) | Access::Saving(items) => items,
    };
    body.children(items.iter().enumerate().map(|(i, item)| {
        let name = if item.folder { format!("{}/", item.name) } else { item.name.clone() };
        let control = switch(p, &format!("access-{i}"), item.selected).label(name.clone());
        let control = if matches!(state, Access::Ready(_)) {
            control.on_press(move |s: &mut H, tx: &mut Tx| toggle(s, i, tx))
        } else { control };
        row().key(format!("entry-{i}")).w_full().center_y().gap(8.0)
            .child(text(name).font(COPY).color(p.text).grow(1.0).truncate()).child(control)
    }))
}

fn toggle(s: &mut dyn SettingsHost, index: usize, tx: &mut Tx) {
    let Some(id) = super::active_project_id(s) else { return };
    let state = &mut s.settings_pages_mut().project.access;
    let Access::Ready(items) = state else { return };
    let Some(item) = items.get_mut(index) else { return };
    item.selected = !item.selected;
    let names = |folder| items.iter().filter(|e| e.selected && e.folder == folder).map(|e| &e.name).collect::<Vec<_>>();
    let body: Value = json!({ "selection": { "folders": names(true), "files": names(false) } });
    *state = Access::Saving(std::mem::take(items));
    patch(s, &id, Field::Access, body, tx);
}
