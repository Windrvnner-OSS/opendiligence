//! Settings › About. Check public releases only on request and leave installation to the user.

use std::time::Duration;

use opencode_feature_settings::{SettingsHost, pages::BODY};
use opencode_kernel::Slot;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{Align, El, Tx, col, text};
use rune_kit::ButtonVariant;
use serde::Deserialize;

use crate::App;

pub(super) static CHECK: Slot<State> = Slot::new();

#[derive(Default)]
pub(super) enum State {
    #[default]
    Idle,
    Checking,
    Done(String),
}

enum Event {
    Check,
    Finished(Option<String>),
    Failed,
}

enum Effect {
    None,
    Fetch,
    Open(String),
}

fn step(state: &mut State, event: Event) -> Effect {
    match event {
        Event::Check if matches!(state, State::Checking) => return Effect::None,
        Event::Check => {
            *state = State::Checking;
            return Effect::Fetch;
        }
        Event::Finished(Some(tag)) => {
            *state = State::Done(format!("OpenDiligence {tag} is available."));
            return Effect::Open(format!("https://github.com/Windrvnner-OSS/opendiligence/releases/tag/{tag}"));
        }
        Event::Finished(None) => *state = State::Done("No newer version found.".into()),
        Event::Failed => *state = State::Done("Couldn’t check GitHub for updates. Try again later.".into()),
    }
    Effect::None
}

pub(super) fn control(app: &App, p: &Pal) -> El {
    let state = app.kernel.slots.get(&CHECK);
    let checking = matches!(state, State::Checking);
    let label = if checking { "Checking…" } else { "Check for updates" };
    let check = button(label, ButtonVariant::Neutral)
        .disabled(checking)
        .on_press(|app: &mut App, tx: &mut Tx| dispatch(app, tx, Event::Check))
        .build(&kit(p))
        .key("settings-about-check-updates");
    let message = match state {
        State::Done(message) => message.as_str(),
        _ => "Opens GitHub if a newer version is available.",
    };
    col()
        .key("settings-about-updates")
        .items_center()
        .gap(6.0)
        .child(check)
        .child(text(message.to_owned()).font(BODY).color(p.muted).wrap().align(Align::Center))
}

fn dispatch(app: &mut App, tx: &mut Tx, event: Event) {
    tx.instant();
    match step(app.kernel.slots.get_mut(&CHECK), event) {
        Effect::None => {}
        Effect::Open(url) => app.open_external(&url, tx),
        Effect::Fetch => {
            let deliver = app.deliverer();
            if rune::task::spawn("check-opendiligence-release", move || {
                let event = check().unwrap_or(Event::Failed);
                deliver(Box::new(move |app, tx| dispatch(app, tx, event)));
            })
            .is_err()
            {
                dispatch(app, tx, Event::Failed);
            }
        }
    }
}

#[derive(Deserialize)]
struct Release {
    draft: bool,
    tag_name: String,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
}

fn check() -> Option<Event> {
    // GitHub's /latest skips prereleases, including our betas.
    let agent = net_trust::build_agent(net_trust::agent_config().timeout_global(Some(Duration::from_secs(8))).max_redirects(0).build());
    let mut response = agent
        .get("https://api.github.com/repos/Windrvnner-OSS/opendiligence/releases")
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "OpenDiligence")
        .call()
        .ok()?;
    let body = response.body_mut().with_config().limit(2 * 1024 * 1024).read_to_vec().ok()?;
    let releases: Vec<Release> = serde_json::from_slice(&body).ok()?;
    let installed = version(crate::updater::build_version())?;
    let (latest, tag) = releases.into_iter().filter_map(candidate).max()?;
    Some(Event::Finished((latest > installed).then_some(tag)))
}

// Platforms publish independently. Only offer a version with an installer for this platform.
fn candidate(release: Release) -> Option<(Version, String)> {
    if release.draft {
        return None;
    }
    let target = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => "linux-x64.deb",
        ("windows", "x86_64") => "windows-x64-setup.exe",
        ("macos", "aarch64") => "macos-arm64.zip",
        _ => return None,
    };
    let raw = release.tag_name.strip_prefix('v')?;
    let number = raw.strip_suffix("-beta").unwrap_or(raw);
    let parsed = version(raw)?;
    let installer = format!("OpenDiligence-{number}-{target}");
    release.assets.iter().any(|asset| asset.name == installer).then_some((parsed, release.tag_name))
}

// Legacy betas used a plain X.Y.Z installer name. RC installers retain the suffix.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Stage {
    Beta,
    Rc(u32),
    Stable,
}

type Version = ([u32; 3], Stage);

fn version(number: &str) -> Option<Version> {
    let (number, stage) = match number.split_once('-') {
        None => (number, Stage::Stable),
        Some((base, "beta")) => (base, Stage::Beta),
        Some((base, suffix)) => {
            let rc = suffix.strip_prefix("rc.")?;
            if !rc.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (base, Stage::Rc(rc.parse().ok()?))
        }
    };
    let (major, rest) = number.split_once('.')?;
    let (minor, patch) = rest.split_once('.')?;
    if !number.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    Some(([major.parse().ok()?, minor.parse().ok()?, patch.parse().ok()?], stage))
}
