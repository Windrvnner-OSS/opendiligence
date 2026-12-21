//! A user-driven sign-in surface. It never joins a session, the workspace browser or its RPC host.

use browser_pane::{BrowserHost, ContextKind, EngineStatus};
use opencode_kernel::Slot;
use opencode_kit::integration::InstallationState;
use opencode_ui::palette::Pal;
use opencode_ui::widgets::BODY;
use rune::{El, Tracked, Tx, col, text};
use url::Url;

use super::{installation, north_browser_target};
use crate::App;

pub(super) static BROWSER: Slot<BrowserHost> = Slot::new_untracked_mut();

fn allowed(s: &App, login: &str) -> bool {
    match installation::connection(s) {
        Some((_, InstallationState::Setup { .. })) => true,
        Some((i, InstallationState::Locked { base_url, .. } | InstallationState::Unavailable { base_url, .. })) => {
            i.id == "cohere-north" && north_browser_target(base_url).is_ok_and(|(target, _)| target == login)
        }
        None => false,
    }
}

pub(super) fn open(s: &mut App, login: &str) -> Result<(), String> {
    if !allowed(s, login) {
        return Err("Check the North deployment for this installation.".into());
    }
    let mut browser = BrowserHost::temporary()?;
    if let Some(waker) = Tracked::untracked(&s.waker) {
        browser.set_waker(waker.clone());
    }
    browser.set_render_tier(s.render_tier());
    // The default context here belongs solely to this new, single-use engine.
    let id = browser.open_tab_with_context(login, Vec::new(), ContextKind::Default, false, false);
    browser.set_visible_tabs(&[id]);
    s.kernel.slots.insert(&BROWSER, browser);
    Ok(())
}

pub(super) fn poll(s: &mut App, _: f64, _: &mut Tx) -> bool {
    let Some(browser) = s.kernel.slots.try_get_mut_untracked(&BROWSER) else { return false };
    if browser.tabs().is_empty() || browser.quiet() || !browser.poll() {
        return false;
    }
    s.kernel.slots.touch(&BROWSER);
    true
}

pub(super) fn close(s: &mut App, request: Option<u64>) {
    let Some(browser) = s.kernel.slots.try_get_mut(&BROWSER) else { return };
    if let Some(id) = request {
        browser.cancel_profile_cookie_request(id);
    }
    // Unmount and focus callbacks still need a valid, empty host after the old engine exits.
    *browser = BrowserHost::default();
}

pub(super) fn can_confirm(s: &App, login: &str) -> bool {
    let Some(browser) = s.kernel.slots.try_get(&BROWSER) else { return false };
    let Some(tab) = browser.focused_tab() else { return false };
    if browser.status() != EngineStatus::Ready || tab.loading || tab.load_error.is_some() || !allowed(s, login) {
        return false;
    }
    let (Ok(current), Ok(target)) = (Url::parse(&tab.url), Url::parse(login)) else { return false };
    let Some(prefix) = target.path().strip_suffix("/login") else { return false };
    current.origin() == target.origin()
        && current.path().trim_end_matches('/') != target.path()
        && current.path().strip_prefix(prefix).is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
}

pub(super) fn view(s: &App, p: &Pal, base_url: &str) -> Option<(El, bool)> {
    let (login, _) = north_browser_target(base_url).ok()?;
    let browser = s.kernel.slots.try_get(&BROWSER)?;
    let tab = browser.focused_tab()?;
    let status = browser.status();
    if matches!(status, EngineStatus::Unsupported | EngineStatus::Failed(_) | EngineStatus::NotInstalled)
        || tab.load_error.is_some() || tab.refusal.is_some()
    {
        return None;
    }
    let origin = Url::parse(&tab.url).ok()?.origin().ascii_serialization();
    let header = text(format!("North sign-in · {origin}"))
        .font(BODY).color(p.text).wrap().px(16.0).py(12.0);
    let page = if status == EngineStatus::Ready {
        browser.surface_el_with_read(
            "north-sign-in-page",
            tab.id,
            tab.id,
            opencode_ui::scroller::device_scale(),
            s.effective_zoom(),
            |app: &App| app.kernel.slots.untracked(&BROWSER),
            |app: &mut App| app.kernel.slots.get_mut(&BROWSER),
            |app, id| { app.kernel.slots.get_mut(&BROWSER).focus_tab(id); },
        )
    } else {
        col().grow(1.0).center().child(text("Opening North…").font(BODY).color(p.muted))
    };
    let surface = col().key("connect-focus-host").w_full().grow(1.0).min_h(0.0)
        .focusable(true).tab_index(-1).child(header).child(page);
    Some((surface, can_confirm(s, &login)))
}
