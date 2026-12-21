//! North sign-in inside Connect, using the integrated browser's persistent profile.

use browser_pane::{ContextKind, EngineStatus};
use opencode_kernel::Slot;
use opencode_kit::integration::InstallationState;
use opencode_ui::palette::Pal;
use opencode_ui::widgets::BODY;
use rune::{El, Tx, col, text};
use serde_json::{Value, json};
use url::Url;

use super::{installation, north_browser_target};
use crate::App;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SsoState { Waiting, Evaluating(u64), Done }

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum PageState { #[default] CheckingProfile, SigningIn { tab_id: u64, sso: SsoState } }

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum PopupState { #[default] None, Blocked }

#[derive(Default)]
pub(super) struct Attempt {
    login: String,
    page: PageState,
    popup: PopupState,
    previous_focused_tab: Option<u64>,
}

pub(super) static BROWSER: Slot<Attempt> = Slot::new_untracked_mut();

const NORTH_SSO_CONTROL_POINT: &str = r#"new Promise((resolve) => {
  const names = [/sign in with sso/i, /single sign[- ]?on/i, /identity provider/i, /(^|[^a-z])sso([^a-z]|$)/i]
  const find = () => {
    const controls = [...document.querySelectorAll("button,a,[role=button]")].filter(el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el)
      return !el.disabled && el.getAttribute("aria-disabled") !== "true" && r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"
    })
    for (const name of names) {
      const el = controls.find(el => name.test((el.innerText || el.textContent || el.getAttribute("aria-label") || "").trim()))
      if (el) { el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } }
    }
    return null
  }
  const end = Date.now() + 15000
  const check = () => { const point = find(); if (point || Date.now() >= end) resolve(point); else setTimeout(check, 500) }
  check()
})()"#;

fn allowed(s: &App, login: &str) -> bool {
    let Some((i, state)) = installation::connection(s) else { return false };
    match state {
        InstallationState::Setup { .. } => true,
        InstallationState::Locked { base_url, .. } | InstallationState::Unavailable { base_url, .. } =>
            i.id == "cohere-north" && north_browser_target(base_url).is_ok_and(|target| target.login == login),
    }
}

pub(super) fn is_open(s: &App, login: &str) -> bool {
    allowed(s, login) && s.kernel.slots.try_get(&BROWSER).is_some_and(|attempt| attempt.login == login)
}

pub(super) fn visible_tab_id(s: &App) -> Option<u64> {
    s.kernel.slots.try_get(&BROWSER).and_then(|attempt| match attempt.page {
        PageState::CheckingProfile => None,
        PageState::SigningIn { tab_id, .. } if s.workspace_panes.browser.host.tab(tab_id).is_some() => Some(tab_id),
        PageState::SigningIn { .. } => None,
    })
}

pub(super) fn open(s: &mut App, login: &str) -> Result<(), String> {
    if !allowed(s, login) {
        return Err("Check the North deployment for this installation.".into());
    }
    let status = s.workspace_panes.browser.host.status();
    if matches!(status, EngineStatus::Unsupported | EngineStatus::Failed(_)) {
        return Err("The integrated browser is unavailable. Paste a North API token instead.".into());
    }
    if status != EngineStatus::Ready {
        s.start_browser_install();
    }
    let previous_focused_tab = s.workspace_panes.browser.host.focused_tab_id();
    s.kernel.slots.insert(&BROWSER, Attempt { login: login.to_owned(), previous_focused_tab, ..Attempt::default() });
    Ok(())
}

pub(super) fn open_login_tab(s: &mut App, login: &str) -> Result<(), String> {
    if !allowed(s, login) {
        return Err("Check the North deployment for this installation.".into());
    }
    let Some((attempt_login, page)) = s.kernel.slots.try_get(&BROWSER).map(|a| (a.login.clone(), a.page)) else {
        return Err("Retry automatic North sign-in or paste a token instead.".into());
    };
    if attempt_login != login {
        return Err("The North deployment changed during sign-in. Retry or paste a token instead.".into());
    }
    match page {
        PageState::CheckingProfile => {}
        PageState::SigningIn { tab_id, .. } if s.workspace_panes.browser.host.tab(tab_id).is_some() => return Ok(()),
        PageState::SigningIn { .. } => {
            if let Some(attempt) = s.kernel.slots.try_get_mut(&BROWSER) {
                attempt.page = PageState::CheckingProfile;
                attempt.popup = PopupState::None;
            }
        }
    }
    if s.workspace_panes.browser.host.status() != EngineStatus::Ready {
        return Err("The integrated browser is still starting. Retry automatic sign-in or paste a token instead.".into());
    }
    let id = s.workspace_panes.browser.host.open_tab_with_context(login, Vec::new(), ContextKind::Default, false, false);
    if id == 0 { return Err("The integrated browser could not open North. Paste a North API token instead.".into()); }
    let Some(attempt) = s.kernel.slots.try_get_mut(&BROWSER) else {
        s.workspace_panes.browser.host.close_tab(id);
        return Err("Retry automatic North sign-in or paste a token instead.".into());
    };
    attempt.page = PageState::SigningIn { tab_id: id, sso: SsoState::Waiting };
    attempt.popup = PopupState::None;
    s.workspace_panes.browser.host.focus_tab(id);
    s.sync_visible_browser_tabs();
    Ok(())
}

pub(super) fn poll(s: &mut App, _: f64, _: &mut Tx) -> bool {
    let Some((login, page)) = s.kernel.slots.try_get(&BROWSER).map(|attempt| (attempt.login.clone(), attempt.page)) else {
        return false;
    };
    let PageState::SigningIn { tab_id, sso } = page else { return false };

    if let SsoState::Evaluating(request_id) = sso {
        let response = s.workspace_panes.browser.host.take_cdp_response(request_id);
        let Some(response) = response else { return false };
        let tab = s.workspace_panes.browser.host.tab(tab_id).map(|tab| (tab.url.clone(), tab.loading));
        let point = response.as_ref().ok().and_then(north_sso_control_point);
        if let Some(attempt) = s.kernel.slots.try_get_mut(&BROWSER) { attempt.page = PageState::SigningIn { tab_id, sso: SsoState::Done }; }
        if let Some((url, loading)) = tab
            && !loading
            && north_browser_login_page(&url, &login)
            && let Some((x, y)) = point
        {
            let _ = dispatch_sso_click(&mut s.workspace_panes.browser.host, tab_id, x, y);
        }
        s.kernel.slots.touch(&BROWSER);
        return true;
    }
    if sso != SsoState::Waiting || s.workspace_panes.browser.host.status() != EngineStatus::Ready {
        return false;
    }
    let Some((url, loading)) = s.workspace_panes.browser.host.tab(tab_id).map(|tab| (tab.url.clone(), tab.loading)) else { return false };
    if loading || !north_browser_login_page(&url, &login) {
        return false;
    }
    let result = s.workspace_panes.browser.host.send_cdp(tab_id, "Runtime.evaluate", json!({
        "expression": NORTH_SSO_CONTROL_POINT, "returnByValue": true, "awaitPromise": true
    }), None);
    if let Some(attempt) = s.kernel.slots.try_get_mut(&BROWSER) {
        attempt.page = PageState::SigningIn { tab_id, sso: result.map_or(SsoState::Done, SsoState::Evaluating) };
    }
    s.kernel.slots.touch(&BROWSER);
    true
}

pub(super) fn close(s: &mut App) {
    let Some(attempt) = s.kernel.slots.try_get_mut(&BROWSER).map(std::mem::take) else { return };
    if let PageState::SigningIn { tab_id, sso } = attempt.page {
        if let SsoState::Evaluating(request_id) = sso { s.workspace_panes.browser.host.cancel_cdp(request_id); }
        s.workspace_panes.browser.host.close_tab(tab_id);
    }
    if let Some(tab_id) = attempt.previous_focused_tab && s.workspace_panes.browser.host.tab(tab_id).is_some() {
        s.workspace_panes.browser.host.focus_tab(tab_id);
    }
    s.sync_visible_browser_tabs();
}

pub(super) fn popup_blocked(s: &mut App, opener_tab_id: u64) -> bool {
    let Some(attempt) = s.kernel.slots.try_get_mut(&BROWSER) else { return false };
    if !matches!(attempt.page, PageState::SigningIn { tab_id, .. } if tab_id == opener_tab_id) { return false; }
    attempt.popup = PopupState::Blocked;
    s.kernel.slots.touch(&BROWSER);
    true
}

pub(super) fn view(s: &App, p: &Pal, base_url: &str) -> Option<El> {
    let login = north_browser_target(base_url).ok()?.login;
    let attempt = s.kernel.slots.try_get(&BROWSER)?;
    if attempt.login != login || !allowed(s, &login) { return None; }
    let tab_id = match attempt.page {
        PageState::CheckingProfile => return Some(col().grow(1.0).center().child(text("Checking the saved North browser session…").font(BODY).color(p.muted))),
        PageState::SigningIn { tab_id, .. } => tab_id,
    };
    let browser = &s.workspace_panes.browser.host;
    let tab = browser.tab(tab_id)?;
    let status = browser.status();
    if matches!(status, EngineStatus::Unsupported | EngineStatus::Failed(_) | EngineStatus::NotInstalled)
        || tab.load_error.is_some() || tab.refusal.is_some()
    {
        return Some(col().grow(1.0).center().child(
            text("North sign-in could not be opened. Choose Paste a token instead.").font(BODY).color(p.danger).wrap(),
        ));
    }
    let origin = Url::parse(&tab.url).ok()?.origin().ascii_serialization();
    let header = text(format!("North sign-in · {origin}")).font(BODY).color(p.text).wrap().px(16.0).py(12.0);
    let notice = (attempt.popup == PopupState::Blocked || browser.has_popup_opens() || tab.prompts.popup.blocked().is_some()).then(|| {
        text("North opened a separate SSO window that Connect can't preserve. Choose Paste a token instead.").font(BODY).color(p.text).wrap().px(16.0).pb(12.0).role("alert")
    });
    let page = if tab.prompts.has_blocking_modal() {
        col().grow(1.0).center().child(text("This sign-in needs a browser dialog that Connect can’t display. Choose Paste a token instead.")
            .font(BODY).color(p.text).wrap().px(16.0).role("alert"))
    } else if status == EngineStatus::Ready {
        browser.surface_el_with_read(
            "north-sign-in-page",
            tab.id,
            tab.id,
            opencode_ui::scroller::device_scale(),
            s.effective_zoom(),
            |app: &App| &app.workspace_panes.browser.host,
            |app: &mut App| &mut app.workspace_panes.browser.host,
            |app: &mut App, id| {
                app.workspace_panes.browser.host.focus_tab(id);
            },
        )
    } else { col().grow(1.0).center().child(text("Opening North…").font(BODY).color(p.muted)) };
    Some(col().key("connect-focus-host").w_full().grow(1.0).min_h(0.0).focusable(true).tab_index(-1).child(header).children(notice).child(page))
}

fn north_browser_login_page(tab_url: &str, login_url: &str) -> bool {
    let (Ok(tab), Ok(login)) = (Url::parse(tab_url), Url::parse(login_url)) else { return false };
    tab.username().is_empty() && tab.password().is_none() && tab.origin() == login.origin()
        && tab.path().trim_end_matches('/') == login.path().trim_end_matches('/')
}

fn north_sso_control_point(response: &Value) -> Option<(f64, f64)> {
    let value = response.pointer("/result/value")?;
    let x = value.get("x")?.as_f64()?;
    let y = value.get("y")?.as_f64()?;
    (x.is_finite() && y.is_finite() && x >= 0.0 && y >= 0.0).then_some((x, y))
}

fn dispatch_sso_click(host: &mut browser_pane::BrowserHost, tab_id: u64, x: f64, y: f64) -> Result<(), String> {
    let events = [
        json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none" }),
        json!({ "type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1 }),
        json!({ "type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1 }),
    ];
    let mut requests = Vec::with_capacity(events.len());
    for params in events {
        match host.send_cdp(tab_id, "Input.dispatchMouseEvent", params, None) {
            Ok(request_id) => requests.push(request_id),
            Err(error) => {
                for request_id in requests {
                    host.cancel_cdp(request_id);
                }
                return Err(error);
            }
        }
    }
    for request_id in requests {
        host.cancel_cdp(request_id);
    }
    Ok(())
}
