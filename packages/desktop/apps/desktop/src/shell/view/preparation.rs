//! The current read-ahead pass for each project on the connected server.
use std::collections::HashMap;
use opencode_kit::model::Project;
use rune::{El, LineCap, Shape, canvas, el};
use serde_json::Value;
use crate::{App, palette::Pal};

#[derive(Clone)]
pub(crate) enum Progress {
    Listing,
    Preparing { total: u64, processed: u64 },
    Finished { total: u64, searchable: u64 },
}

#[derive(Default)]
pub(crate) struct Preparations(HashMap<String, (u64, Option<(Progress, Option<i64>)>)>);

impl Preparations {
    pub(crate) fn event(&mut self, data: &Value) {
        let Some(id) = data["projectID"].as_str() else { return };
        let Some(phase) = data["phase"].as_str() else { return };
        let Some(sequence) = data["sequence"].as_u64() else { return };
        let number = |name: &str| data[name].as_u64().unwrap_or(0);
        let next = match phase {
            "listing" => Some(Progress::Listing),
            "preparing" => Some(Progress::Preparing { total: number("total"), processed: number("processed") }),
            "finished" => Some(Progress::Finished { total: number("total"), searchable: number("searchable") }),
            "closed" => None,
            _ => return,
        };
        if self.0.get(id).is_some_and(|(last, _)| *last >= sequence) { return; }
        self.0.insert(id.to_owned(), (sequence, next.map(|progress| (progress, data["lastSuccessfulAt"].as_i64()))));
    }

    pub(crate) fn get(&self, id: &str) -> Option<(Progress, Option<i64>)> {
        self.0.get(id).and_then(|(_, progress)| progress.clone())
    }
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
    let Some((progress, last_success)) = s.store.preparation(&project.id) else { return icon };
    let (fraction, help) = match &progress {
        Progress::Listing => (Some(0.0), "Preparing documents for search".to_owned()),
        Progress::Preparing { total, processed } => {
            let fraction = if *total == 0 { 0.0 } else { (*processed as f32 / *total as f32).min(1.0) };
            (Some(fraction), format!("Preparing documents for search\n{}% ({} of {} processed)", ((fraction * 100.0).round() as u32).min(99), number(*processed), number(*total)))
        }
        Progress::Finished { total, searchable } => {
            let noun = if *total == 1 { "document" } else { "documents" };
            let help = if total == searchable { format!("All {} {noun} searchable", number(*total)) }
                else { format!("{} of {} {noun} searchable", number(*searchable), number(*total)) };
            (None, help)
        }
    };
    let help = match last_success {
        Some(at) => format!("{help}\nLast refreshed: {}", opencode_i18n::date::format(
            opencode_i18n::date::Style::DateTime, opencode_ui::style::moment(rune::LocalTime::at(at)),
        )),
        None => help,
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

/// Request a pass on the current server; progress is delivered through the preparation event.
pub(crate) fn refresh(s: &mut App, project: &str) {
    let project = project.to_owned();
    s.job(move |server| {
        let result = server.refresh_project_files(&project);
        Box::new(move |s: &mut App, _tx: &mut rune::Tx| match result {
            Ok(true) => {},
            Ok(false) => crate::status_toast::fail(s, "Could not refresh files", "The deal is not open for preparation."),
            Err(error) => crate::status_toast::fail(s, "Could not refresh files", error.to_string()),
        }) as crate::jobs::Apply
    });
}
