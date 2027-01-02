//! The current read-ahead pass for each project on the connected server.
use std::collections::HashMap;
use opencode_kernel::Slot;
use opencode_kit::{model::Project, servers::ServerKey};
use rune::{El, LineCap, Shape, canvas, el};
use serde_json::Value;
use crate::{App, palette::Pal, servers};

#[derive(Clone)]
enum Progress {
    Listing,
    Preparing { total: u64, processed: u64 },
    Finished { total: u64, searchable: u64 },
}

#[derive(Default)]
pub(crate) struct Preparations(HashMap<ServerKey, HashMap<String, (u64, Option<Progress>)>>);
pub(crate) static PREPARATIONS: Slot<Preparations> = Slot::new();

pub(crate) fn clear(s: &mut App, server: &ServerKey) {
    if let Some(state) = s.kernel.slots.try_get_mut(&PREPARATIONS) { state.0.remove(server); }
}

pub(crate) fn event(s: &mut App, data: &Value) -> bool {
    let Some(id) = data["projectID"].as_str() else { return false };
    let Some(phase) = data["phase"].as_str() else { return false };
    let Some(sequence) = data["sequence"].as_u64() else { return false };
    let number = |name: &str| data[name].as_u64().unwrap_or(0);
    let next = match phase {
        "listing" => Some(Progress::Listing),
        "preparing" => Some(Progress::Preparing { total: number("total"), processed: number("processed") }),
        "finished" => Some(Progress::Finished { total: number("total"), searchable: number("searchable") }),
        "closed" => None,
        _ => return false,
    };
    let server = servers::runtime::active(s).clone();
    let state = s.kernel.slots.get_or_default(&PREPARATIONS);
    let projects = state.0.entry(server).or_default();
    if projects.get(id).is_some_and(|(last, _)| *last >= sequence) { return false; }
    projects.insert(id.to_owned(), (sequence, next));
    true
}

fn number(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 { out.push(','); }
        out.push(c);
    }
    out
}

/// Decorates only the project icon in the chat and draft location controls.
pub(crate) fn badge(s: &App, p: &Pal, project: Option<&Project>, icon: El) -> El {
    let Some(project) = project else { return icon };
    let Some(progress) = s.kernel.slots.try_get(&PREPARATIONS)
        .and_then(|state| state.0.get(servers::runtime::active(s)))
        .and_then(|projects| projects.get(&project.id))
        .and_then(|(_, progress)| progress.as_ref()) else { return icon };
    let (fraction, help) = match progress {
        Progress::Listing => (Some(0.0), "Preparing documents for search".to_owned()),
        Progress::Preparing { total, processed } => {
            let fraction = if *total == 0 { 0.0 } else { (*processed as f32 / *total as f32).min(1.0) };
            (Some(fraction), format!("Preparing documents for search\n{}% ({} of {} processed)", ((fraction * 100.0).round() as u32).min(99), number(*processed), number(*total)))
        }
        Progress::Finished { total, searchable } => {
            let help = if total == searchable { format!("All {} documents searchable", number(*total)) }
                else { format!("{} of {} documents searchable", number(*searchable), number(*total)) };
            (None, help)
        }
    };
    let mut target = el().absolute(-6.0, -6.0).size(28.0, 28.0).center().child(icon).help(help);
    if let Some(fraction) = fraction {
        let mut shape = Shape::new();
        let point = |i: usize| {
            let angle = (i as f32 / 64.0) * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2;
            [12.0 + 10.0 * angle.cos(), 12.0 + 10.0 * angle.sin()]
        };
        for i in 0..64 { shape = shape.line(point(i), point(i + 1), 1.4, LineCap::Round, p.ring); }
        for i in 0..((fraction * 64.0).round() as usize) { shape = shape.line(point(i), point(i + 1), 1.4, LineCap::Round, p.accent); }
        target = target.child(canvas(shape).absolute(2.0, 2.0).size(24.0, 24.0).a11y_hidden());
    }
    el().size(16.0, 16.0).child(target)
}
