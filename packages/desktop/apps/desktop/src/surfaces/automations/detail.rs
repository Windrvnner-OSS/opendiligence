//! Selected automation: controls above independently scrolling definition and run details.

use opencode_i18n::t;
use opencode_kit::model::{AutomationAction, AutomationOutcome, AutomationProblem, AutomationStatus, AutomationTarget, AutomationTrigger};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Direction, El, Tx, col, el, row, text};
use rune_kit::{ButtonVariant, ControlSize};
use rune_theme_opencode::icons as ic;
use serde_json::Value;

use crate::App;

use super::{AUTOMATIONS, attention};
use super::format::{at_trigger_instant, format_date, instant_zone_tooltip, outcome_note, delivered, problem_ink, problem_note, since, status_label, trigger_time_span, until};
use super::parts::{
    BODY, BODY_MED, CODE, META, META_MED, TITLE, Body, Section, rule, copy_path_button, field, inline_token,
    selectable_text, session_link,
};
use super::source::{self, Entry, MutatePhase, Operation};

/// The section that holds what a run does: its prompt, code or command.
pub(super) const DO_BODY: &str = "auto-do-body";

pub(super) fn inspector(s: &App, p: &Pal, entry: &Entry, multi_project: bool, width: f32) -> El {
    let info = &entry.row;
    let failed = info.last_outcome == Some(AutomationOutcome::Failed);
    let busy = !matches!(s.kernel.slots.get(&AUTOMATIONS).mutate, MutatePhase::Idle);
    let running = source::is_running(s, entry);
    let mut definition = col().w_full().child(action_section(p, s, entry));
    if let AutomationAction::Code { args: Some(args), .. } = &info.action {
        let args = Section {
            slot: "auto-do-args",
            glyph: &ic::CODE_SLASH,
            title: t!("automations.args"),
            description: Some(text(t!("automations.argsHint")).font(META).color(p.muted).wrap()),
            body: &serde_json::to_string_pretty(args).unwrap_or_else(|_| args.to_string()),
            kind: Body::Arguments,
        };
        definition = definition.child(rule(p)).child(args.render(s, p, &entry.key));
    }

    let waiting = attention::waiting(s, &entry.server, info);
    let output = if entry.removed {
        let next = match info.status {
            AutomationStatus::Active => "The automation still runs. Pause it if it shouldn't send anything.",
            AutomationStatus::Paused => "Add this folder again to resume the automation.",
            AutomationStatus::Done => "The automation has ended.",
        };
        let words = format!("{}\n{next}", info.directory);
        Some(notice_card(p, entry, "This project was removed", words, p.text, false))
    } else if let Some(heading) = waiting {
        let words = "The automation goes on once you have answered in its chat.".to_owned();
        Some(notice_card(p, entry, heading, words, p.text, true))
    } else if let Some(problem) = info.problem {
        Some(problem_card(p, entry, problem))
    } else if failed {
        Some(failure_card(s, p, entry, busy))
    } else if let (Some(chat), Some(at)) = (delivered(info), info.last_run_at) {
        Some(reply_card(s, p, entry, chat, at))
    } else {
        info.last_output.as_deref().map(str::trim_end).filter(|o| !o.is_empty()).map(|out| {
            Section {
                slot: "auto-last-output",
                glyph: &ic::TERMINAL,
                title: t!("automations.lastOutput"),
                description: info.last_run_at.map(|at| {
                    row().w_full().flex_wrap().gap(6.0).center_y()
                        .child(text(since(at, s.now_minute_ms())).font(META).color(p.muted))
                        .child(text("·").font(META).color(p.faint))
                        .child(instant_with_zone(p, format_date(at), at, &info.tz, META))
                }),
                body: out,
                kind: Body::Output,
            }.render(s, p, &entry.key)
        })
    };
    let result = col().w_full()
        .children(output.map(|out| col().w_full().child(out).child(rule(p))))
        .child(details(s, p, entry));
    let scroll = |key: &'static str, content: El, weight: f32| {
        let viewport = col().min_w(0.0).min_h(0.0).grow(weight).shrink().scroll_fade(rune::ScrollFade::strength(16.0));
        session_view::scroller::scroller(key)
            .bar(session_view::scroller::Bar::ScrollView)
            .build::<App>(p, viewport, content)
    };
    let header = header(p, entry, multi_project, failed, waiting, busy, running, width);
    let article = col().key("auto-detail-article").role("article").grow(1.0).shrink().min_w(0.0).min_h(0.0);
    if width < 720.0 {
        // Keep actions reachable without pinning a multi-line header in a short stacked pane.
        let content = col().w_full().child(header).child(definition).child(rule(p)).child(result);
        return article.child(scroll("automations-detail-scroll", content, 1.0));
    }
    article.child(header).child(
        row().w_full().grow(1.0).shrink().min_h(0.0)
            .child(scroll("automations-detail-scroll", definition, if width >= 1200.0 { 1.55 } else { 1.32 }))
            .child(el().w(0.5).h_full().fill(p.border).a11y_hidden())
            .child(scroll("automations-result-scroll", result, 1.0).fill(p.bg_base.mix(p.bg_deep, 0.25))),
    )
}

#[allow(clippy::too_many_arguments)]
fn header(p: &Pal, entry: &Entry, multi_project: bool, failed: bool, waiting: Option<&'static str>, busy: bool, running: bool, width: f32) -> El {
    let info = &entry.row;
    let is_event = matches!(info.trigger, AutomationTrigger::Event { .. });
    let live = info.status == AutomationStatus::Active && is_event;
    let expired = info.status == AutomationStatus::Done && info.last_outcome == Some(AutomationOutcome::Expired);

    let status_el = if running {
        row()
            .gap(6.0)
            .center_y()
            .child(rune_kit::Loader::new().size(12.0).build(&kit(p)))
            .child(text(t!("automations.status.running")).font(BODY).color(p.text))
    } else if entry.removed && info.status == AutomationStatus::Paused {
        text(t!("automations.status.paused")).font(BODY).color(p.muted)
    } else if let Some(waiting) = waiting {
        status_pill(p.warning, true, text(waiting).font(BODY).color(p.text))
    } else if let Some(problem) = info.problem {
        status_pill(problem_ink(p, problem), true, text(problem_note(problem)).font(BODY).color(problem_words(p, problem)))
    } else if failed {
        status_pill(p.danger, true, text(t!("automations.note.failed")).font(BODY).color(p.danger))
    } else if expired && let Some(at) = info.expires {
        let template = t!("automations.endedOn", date = SLOT);
        sentence(template, instant_with_zone(p, format_date(at), at, &info.tz, BODY), p.muted)
    } else if live {
        status_pill(p.success, true, text(t!("automations.note.live")).font(BODY).color(p.success))
    } else if info.status == AutomationStatus::Paused {
        text(t!("automations.status.paused")).font(BODY).color(p.muted)
    } else {
        let ink = if info.status == AutomationStatus::Active { p.text } else { p.muted };
        text(status_label(info)).font(BODY).color(ink)
    };

    let trigger_el = if let AutomationTrigger::Event { args, .. } = &info.trigger {
        match event_filter_tooltip(args.as_ref()) {
            Some(tip) => text(entry.trigger.clone())
                .key("auto-when-trigger")
                .font(BODY)
                .color(p.text)
                .help(tip)
                .help_above()
                .dir(Direction::Auto),
            None => text(entry.trigger.clone()).key("auto-when-trigger").font(BODY).color(p.muted).dir(Direction::Auto),
        }
    } else if let Some((before, time, after)) = trigger_time_span(info, &entry.trigger) {
        let time_el = match at_trigger_instant(info) {
            Some(at_ms) => instant_with_zone(p, time, at_ms, &info.tz, BODY),
            None => time_with_zone(p, time, &info.tz, BODY),
        };
        let mut r = row().key("auto-when-trigger").center_y().shrink().min_w(0.0);
        if !before.is_empty() {
            r = r.child(text(before).font(BODY).color(p.muted));
        }
        r = r.child(time_el);
        if !after.is_empty() {
            r = r.child(text(after).font(BODY).color(p.muted));
        }
        r
    } else {
        text(entry.trigger.clone()).key("auto-when-trigger").font(BODY).color(p.muted).dir(Direction::Auto)
    };

    let mut sub = row()
        .key("auto-detail-status")
        .w_full()
        .mt(4.0)
        .flex_wrap()
        .gap(8.0)
        .center_y()
        .child(status_el)
        .child(text("·").font(BODY).color(p.faint))
        .child(trigger_el);
    if let Some(note) = outcome_note(info) {
        sub = sub
            .child(text("·").font(BODY).color(p.faint))
            .child(status_pill(p.warning, true, text(note).key("auto-last-outcome").font(BODY).color(p.muted)));
    }
    if multi_project && !entry.project_name.trim().is_empty() {
        sub = sub
            .child(text("·").font(BODY).color(p.faint))
            .child(text(entry.project_name.clone()).font(BODY).color(p.muted).dir(Direction::Auto));
    }

    let mut actions = row().key("auto-detail-actions").gap(8.0).center_y();
    // Event watches run only when their event arrives (`packages/app/src/automations/view.tsx`).
    let chat_deleted = info.problem == Some(AutomationProblem::ChatDeleted);
    if info.status == AutomationStatus::Active && !chat_deleted && !entry.removed && !matches!(info.trigger, AutomationTrigger::Event { .. }) {
        if running {
            actions = actions.child(
                button(t!("automations.action.running"), ButtonVariant::Loading)
                    .control_size(ControlSize::Small)
                    .leading(rune_kit::Loader::new().size(14.0).build(&kit(p)))
                    .build(&kit(p))
                    .key("auto-run-now"),
            );
        } else {
            let target = entry.clone();
            actions = actions.child(
                button(t!("automations.action.runNow"), ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .disabled(busy)
                    .on_press(move |s: &mut App, tx: &mut Tx| source::mutate(s, &target, Operation::Run, tx))
                    .build(&kit(p))
                    .key("auto-run-now"),
            );
        }
    }
    let paused = info.status == AutomationStatus::Paused;
    if info.status != AutomationStatus::Done && !chat_deleted && !(paused && entry.removed) {
        let label = if paused { t!("automations.action.resume") } else { t!("automations.action.pause") };
        let op = if paused { Operation::Resume } else { Operation::Pause };
        let target = entry.clone();
        actions = actions.child(
            button(label, ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .disabled(busy)
                .on_press(move |s: &mut App, tx: &mut Tx| source::mutate(s, &target, op, tx))
                .build(&kit(p))
                .key("auto-pause-resume"),
        );
    }
    let (key, server, id, name) = (entry.key.clone(), entry.server.clone(), info.id.clone(), info.name.clone());
    actions = actions.child(
        button(t!("automations.delete.button"), ButtonVariant::Danger)
            .control_size(ControlSize::Small)
            .disabled(busy)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                tx.instant();
                super::ask_delete(s, key.clone(), server.clone(), id.clone(), name.clone());
            })
            .build(&kit(p))
            .key("auto-delete"),
    );

    let heading = col()
        .min_w(0.0)
        .child(text(info.name.clone()).key("auto-detail-name").font(TITLE).color(p.text).truncate().dir(Direction::Auto))
        .child(sub);
    let controls = if width < 490.0 {
        col().gap(10.0).child(heading.w_full()).child(actions.flex_wrap())
    } else {
        row().gap(12.0).center_y().child(heading.grow(1.0).shrink()).child(actions)
    };
    col()
        .key("auto-detail-header")
        .w_full()
        .child(controls.w_full().px(18.0).py(10.0).min_h(64.0))
        .child(rule(p))
}

/// Why the automation can't run now and what to do about it, in place of its last run.
fn problem_card(p: &Pal, entry: &Entry, problem: AutomationProblem) -> El {
    let info = &entry.row;
    let (heading, words) = match problem {
        AutomationProblem::ChatDeleted => (
            "The chat of this automation was deleted",
            "It can't run any more. Delete it and ask for a new one in another chat.".to_owned(),
        ),
        AutomationProblem::FolderUnavailable => {
            let next = if info.status == AutomationStatus::Paused {
                "Resume the automation once the folder is back."
            } else {
                "The automation tries again by itself."
            };
            (
                "OpenDiligence can't open this folder",
                format!("{}\nCheck that the folder is still there, that its drive is connected and that you may open it. {next}", info.directory),
            )
        }
        AutomationProblem::ProviderRetrying => (
            "The AI provider doesn't answer yet",
            "The run keeps trying by itself. If this goes on, check your internet connection.".to_owned(),
        ),
    };
    notice_card(p, entry, heading, words, problem_words(p, problem), problem == AutomationProblem::ProviderRetrying)
}

/// The warning colour is too light to read as text.
fn problem_words(p: &Pal, problem: AutomationProblem) -> rune::Color {
    if problem == AutomationProblem::ProviderRetrying { p.text } else { p.danger }
}

/// `chat` adds a button that opens the automation's chat.
fn notice_card(p: &Pal, entry: &Entry, heading: &'static str, words: String, ink: rune::Color, chat: bool) -> El {
    col()
        .key("auto-problem-card")
        .role("alert")
        .w_full()
        .px(18.0)
        .py(16.0)
        .gap(6.0)
        .child(text(heading).font(BODY_MED).color(ink).wrap())
        .child(text(words).font(BODY).color(p.muted).wrap().w_full())
        .children(chat.then(|| open_chat(p, entry)).flatten().map(|open| row().mt(6.0).child(open)))
}

fn open_chat(p: &Pal, entry: &Entry) -> Option<El> {
    let (server, chat) = (entry.server.clone(), attention::chat(&entry.row)?.to_owned());
    Some(
        button("Open the chat", ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App, tx: &mut Tx| super::open_session(s, &server, &chat, tx))
            .build(&kit(p))
            .key("auto-open-chat"),
    )
}

/// When the last run was, with the way to what it said.
fn reply_card(s: &App, p: &Pal, entry: &Entry, chat: &str, at: i64) -> El {
    col()
        .key("auto-reply-card")
        .w_full()
        .px(18.0)
        .py(16.0)
        .gap(6.0)
        .child(text("Last run").font(BODY_MED).color(p.text))
        .child(
            row().w_full().flex_wrap().gap(6.0).center_y()
                .child(text(since(at, s.now_minute_ms())).font(META).color(p.muted))
                .child(text("·").font(META).color(p.faint))
                .child(instant_with_zone(p, format_date(at), at, &entry.row.tz, META)),
        )
        .child(row().child(session_link(p, "auto-reply-link", entry.server.clone(), chat, "Open the reply".to_owned(), BODY_MED)))
}

fn failure_card(s: &App, p: &Pal, entry: &Entry, busy: bool) -> El {
    let info = &entry.row;
    // A prompt's failure doesn't pause it, so someone else did.
    let heading = if info.status == AutomationStatus::Paused && !matches!(info.action, AutomationAction::Prompt { .. }) {
        status_label(info)
    } else {
        t!("automations.lastRunFailed")
    };
    let mut title_line = row()
        .w_full()
        .flex_wrap()
        .gap(6.0)
        .center_y()
        .child(text(heading).font(BODY_MED).color(p.danger));
    if let Some(at) = info.last_run_at {
        title_line = title_line.child(rune::el::text_fmt(format_args!("· {}", since(at, s.now_minute_ms()))).font(BODY).color(p.muted));
    }
    let mut left = col().w_full().gap(6.0).child(title_line);
    if let Some(out) = info.last_output.as_deref().map(str::trim_end).filter(|o| !o.is_empty()) {
        let vp = col().w_full().max_h(128.0);
        let excerpt = selectable_text(out.to_owned(), CODE, p.muted, Direction::Ltr);
        left = left.child(session_view::scroller::scroller("auto-failure-output").build::<App>(p, vp, excerpt));
    }

    // A prompt fails in its chat, mostly because of the key, the model or the network, which a new chat can't fix.
    let chat = matches!(info.action, AutomationAction::Prompt { .. }).then(|| open_chat(p, entry)).flatten();
    let fix_entry = entry.clone();
    let mut btns = row().w_full().flex_wrap().gap(8.0).center_y().child(chat.unwrap_or_else(|| {
        button(t!("automations.action.fixInSession"), ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App, tx: &mut Tx| super::fix_in_session(s, &fix_entry, tx))
            .build(&kit(p))
            .key("auto-fix-in-session")
    }));
    if info.status == AutomationStatus::Paused {
        let resume_entry = entry.clone();
        btns = btns.child(
            button(t!("automations.action.resume"), ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .disabled(busy)
                .on_press(move |s: &mut App, tx: &mut Tx| source::mutate(s, &resume_entry, Operation::Resume, tx))
                .build(&kit(p))
                .key("auto-failure-resume"),
        );
    }

    col()
        .key("auto-failure-card")
        .role("alert")
        .w_full()
        .px(18.0)
        .py(16.0)
        .gap(12.0)
        .child(left)
        .child(btns)
}

fn action_section(p: &Pal, s: &App, entry: &Entry) -> El {
    let (desc, body, kind) = match &entry.row.action {
        AutomationAction::Prompt { prompt, to } => {
            let desc = match to {
                AutomationTarget::Session(_) if entry.recipient.is_none() && entry.row.problem == Some(AutomationProblem::ChatDeleted) => {
                    text(t!("automations.do.prompt", session = "a deleted chat")).font(BODY).color(p.muted).wrap()
                }
                AutomationTarget::Session(id) => {
                    let link = session_link(p, "auto-recipient-link", entry.server.clone(), id, unknown_session(entry.recipient.clone()), BODY_MED);
                    sentence(t!("automations.do.prompt", session = SLOT), link, p.muted)
                }
                AutomationTarget::Subagent(agent) => text(t!("automations.do.subagent", agent = agent)).font(BODY).color(p.muted).wrap(),
            };
            (desc, prompt.as_str(), Body::Prompt)
        }
        AutomationAction::Code { code, .. } => {
            let desc = sentence(t!("automations.do.code", token = SLOT), inline_token(p, "send"), p.muted);
            (desc, code.as_str(), Body::Script)
        }
        AutomationAction::Shell { command } => {
            let desc = text(t!("automations.do.shell")).font(BODY).color(p.muted).wrap();
            (desc, command.as_str(), Body::Command)
        }
    };
    Section {
        slot: DO_BODY,
        glyph: super::list::action_icon(&entry.row.action),
        title: t!("automations.action"),
        description: Some(desc),
        body,
        kind,
    }.render(s, p, &entry.key)
}

fn details(s: &App, p: &Pal, entry: &Entry) -> El {
    let info = &entry.row;
    let mut rows = col().key("auto-detail-meta").w_full().padding(18.0).gap(12.0)
        .child(text(t!("plugin.browser.review.details")).font(BODY_MED).color(p.text));
    if info.status == AutomationStatus::Active
        && info.problem != Some(AutomationProblem::ChatDeleted)
        && let Some(at) = info.next_due_at
    {
        let next_val = row()
            .flex_wrap()
            .gap(4.0)
            .center_y()
            .child(text(until(at, s.now_minute_ms())).font(META).color(p.muted))
            .child(text("·").font(META).color(p.faint))
            .child(instant_with_zone(p, format_date(at), at, &info.tz, META));
        rows = rows.child(field(p, t!("automations.nextRunLabel"), next_val));
    }
    let shown = s.tilde(&entry.server, &info.directory);
    rows = rows.child(field(
        p,
        t!("automations.folder"),
        row().child(copy_path_button(s, p, &entry.key, shown, info.directory.clone())),
    ));
    if let (Some(id), Some(name)) = (&info.session_id, &entry.creator) {
        rows = rows.child(field(
            p,
            t!("automations.creator"),
            row().child(session_link(p, "auto-creator-link", entry.server.clone(), id, name.clone(), META_MED)),
        ));
    }
    if info.status != AutomationStatus::Done
        && let Some(at) = info.expires
    {
        rows = rows.child(field(p, t!("automations.expires"), instant_with_zone(p, format_date(at), at, &info.tz, META)));
    }
    rows
}

fn status_pill(dot_color: rune::Color, show_dot: bool, label: El) -> El {
    row()
        .gap(6.0)
        .center_y()
        .children(show_dot.then(|| el().size(6.0, 6.0).radius(3.0).fill(dot_color).a11y_hidden()))
        .child(label)
}

fn time_with_zone(p: &Pal, words: String, tz: &str, font: rune::TextStyle) -> El {
    text(words).font(font).color(p.text).help(tz.to_owned()).help_above()
}

fn instant_with_zone(p: &Pal, words: String, at_ms: i64, tz: &str, font: rune::TextStyle) -> El {
    let (primary, secondary) = instant_zone_tooltip(at_ms, tz);
    let el = text(words).font(font).color(p.text).help(primary).help_above();
    match secondary {
        Some(row) => el.help_row(row),
        None => el,
    }
}

fn event_filter_tooltip(args: Option<&serde_json::Map<String, Value>>) -> Option<String> {
    let map = args.filter(|m| !m.is_empty())?;
    if map.values().any(|v| v.is_object() || v.is_array()) {
        return serde_json::to_string_pretty(&Value::Object(map.clone())).ok();
    }
    Some(map.iter().map(|(k, v)| format!("{k} = {v}")).collect::<Vec<_>>().join(", "))
}

fn unknown_session(title: Option<String>) -> String {
    title.unwrap_or_else(|| t!("automations.session.unknown").to_owned())
}

const SLOT: &str = "\u{1}";

fn sentence(template: String, slot: El, ink: rune::Color) -> El {
    let (before, after) = template.split_once(SLOT).unwrap_or((&template, ""));
    let words = |part: &str| (!part.is_empty()).then(|| text(part.to_owned()).font(BODY).color(ink));
    row().w_full().flex_wrap().center_y().children(words(before)).child(slot).children(words(after))
}
