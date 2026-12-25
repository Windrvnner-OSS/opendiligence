//! Signing in to North in a browser of its own. It keeps the company's login for next time and
//! never shares it with a session, the workspace browser or its RPC host.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use browser_pane::cookies::ProfileEvent;
use browser_pane::{BrowserHost, ContextKind, EngineStatus};
use opencode_kernel::Slot;
use opencode_kit::integration::InstallationState;
use opencode_ui::palette::Pal;
use opencode_ui::widgets::BODY;
use rune::{El, Tracked, Tx, col, text};
use serde_json::{Value, json};
use url::Url;

use super::installation;
use crate::App;
use crate::jobs::Apply;
use signin::{Effect, Event, Place, Press, Read, Seen, State};

pub(super) mod renewal;
mod signin;

pub(super) const PROVIDER: &str = "cohere-north";
const TOKEN_COOKIE: &str = "authToken";
/// Names North's engine and profile (`BrowserHost::dedicated`).
const BROWSER: &str = "north";
const UNAVAILABLE: &str = "The integrated browser is unavailable. Paste a North API token instead.";
const NO_COOKIES: &str = "The integrated browser cannot read North sign-in cookies. Paste a North API token instead.";
const NOT_FORGOTTEN: &str = "The company sign-in from before is still on this computer, so the integrated browser can’t be used yet. Restart OpenDiligence to delete it, or paste a North API token instead.";
/// How long a page can load before the user is told that they may be waiting for nothing.
const SLOW: f64 = 15.0;

/// One sign-in at a time in the whole app: a second engine can't open the same profile.
static CLAIMED: AtomicBool = AtomicBool::new(false);
/// Whether a window has seen North signed in since the saved login was last forgotten.
static SIGNED_IN: AtomicBool = AtomicBool::new(false);
/// Whether this run of the app has looked for a saved login that an earlier one couldn't delete.
static LOOKED: AtomicBool = AtomicBool::new(false);

struct Claim;

impl Claim {
    fn take() -> Option<Self> {
        (!CLAIMED.swap(true, Ordering::AcqRel)).then_some(Self)
    }
}

/// Whether a window is signing in to North now.
fn claimed() -> bool {
    CLAIMED.load(Ordering::Acquire)
}

impl Drop for Claim {
    fn drop(&mut self) {
        CLAIMED.store(false, Ordering::Release);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Ask {
    Clear,
    Press,
    Read,
    Check,
}

struct Attempt {
    target: Target,
    tab: u64,
    state: State,
    /// The latest unanswered request of each kind.
    asked: Vec<(Ask, u64)>,
    /// Since when the page has been loading.
    loading: Option<f64>,
    /// The loaded page that was last checked.
    checked: Option<String>,
    /// What the user should know about the page.
    notice: Option<String>,
    _claim: Claim,
}

#[derive(Default)]
pub(super) struct North {
    browser: BrowserHost,
    attempt: Option<Attempt>,
}

pub(super) static NORTH: Slot<North> = Slot::new_untracked_mut();

pub(super) struct Target {
    login: Url,
    host: String,
    /// The path the deployment's pages are under, without a trailing slash.
    prefix: String,
}

impl Target {
    fn new(base_url: &str) -> Result<Self, String> {
        let mut login = Url::parse(base_url.trim()).map_err(|_| "Enter a valid North HTTPS deployment URL.".to_owned())?;
        if login.scheme() != "https"
            || !login.username().is_empty()
            || login.password().is_some()
            || login.query().is_some()
            || login.fragment().is_some()
        {
            return Err("North browser sign-in requires an HTTPS deployment URL without credentials or query parameters.".to_owned());
        }
        let host = login.host_str().ok_or("Enter a valid North HTTPS deployment URL.")?.to_owned();
        let path = login.path().trim_end_matches('/');
        let root = path.len().saturating_sub("/api".len());
        let prefix = if path.get(root..).is_some_and(|end| end.eq_ignore_ascii_case("/api")) { &path[..root] } else { path };
        let prefix = prefix.trim_end_matches('/').to_owned();
        login.set_path(&format!("{prefix}/login"));
        Ok(Self { login, host, prefix })
    }

    /// Every North request is below this path, including the account check.
    fn api_path(&self) -> String {
        format!("{}/api/", self.prefix)
    }

    fn place(&self, url: &str) -> Place {
        let Ok(url) = Url::parse(url) else { return Place::Elsewhere };
        if url.origin() != self.login.origin() {
            return Place::Elsewhere;
        }
        if url.path().trim_end_matches('/') == self.login.path() {
            // North returns here with the company's refusal. Pressing on would hide it.
            return if url.query_pairs().any(|(name, _)| name == "error") { Place::Elsewhere } else { Place::Login };
        }
        let inside = url.path().strip_prefix(&self.prefix).is_some_and(|tail| tail.is_empty() || tail.starts_with('/'));
        if inside { Place::North } else { Place::Elsewhere }
    }

    /// Why `url` shows no page, from Chromium's name for the error.
    fn not_loaded(&self, url: &str, error: &str) -> String {
        let host = Url::parse(url).ok().and_then(|url| url.host_str().map(str::to_owned)).unwrap_or_else(|| self.host.clone());
        let has = |names: &[&str]| names.iter().any(|name| error.contains(name));
        if has(&["ERR_NAME_NOT_RESOLVED"]) {
            format!("{host} was not found. Check the address and your network or VPN, then try again.")
        } else if has(&["ERR_CERT_"]) {
            format!("This computer doesn’t trust the certificate of {host}. Check the address or ask your administrator.")
        } else if has(&["ERR_CONNECTION_REFUSED"]) {
            format!("{host} refused the connection. Check the address, then try again.")
        } else if has(&["ERR_CONNECTION_TIMED_OUT", "ERR_TIMED_OUT"]) {
            format!("{host} didn’t answer. Check the address and your network or VPN, then try again.")
        } else if has(&["ERR_HTTP_RESPONSE_CODE_FAILURE", "ERR_EMPTY_RESPONSE", "ERR_INVALID_RESPONSE"]) {
            format!("{host} answered with an error and no page. Check the address or try again later.")
        } else {
            format!("The sign-in page could not be loaded ({error}). Check your network or VPN, then try again.")
        }
    }
}

fn allowed(s: &App, target: &Target) -> bool {
    match installation::connection(s) {
        Some((_, InstallationState::Setup { .. })) => true,
        Some((i, InstallationState::Locked { base_url, .. } | InstallationState::Unavailable { base_url, .. })) => {
            i.id == PROVIDER && Target::new(base_url).is_ok_and(|installed| installed.login == target.login)
        }
        None => false,
    }
}

/// Starts a sign-in with a fresh engine, so an earlier one that crashed can't fail it too.
pub(super) fn open(s: &mut App, base_url: &str) -> Result<(), String> {
    let target = Target::new(base_url)?;
    if !allowed(s, &target) {
        return Err("Check the North deployment for this installation.".into());
    }
    close(s);
    let claim = Claim::take().ok_or("OpenDiligence is already signing in to North. Try again in a moment.")?;
    let mut browser = BrowserHost::dedicated(BROWSER)?;
    if let Some(waker) = Tracked::untracked(&s.waker) {
        browser.set_waker(waker.clone());
    }
    browser.set_render_tier(s.render_tier());
    // A tab is what installs and starts the engine. North opens in it once the old token is gone.
    let tab = browser.open_tab_with_context("about:blank", Vec::new(), ContextKind::Default, false, false);
    // Keeps the page running at full speed while nothing shows it.
    browser.set_visible_tabs(&[tab]);
    let attempt = Attempt { target, tab, state: State::default(), asked: Vec::new(), loading: None, checked: None, notice: None, _claim: claim };
    s.kernel.slots.insert(&NORTH, North { browser, attempt: Some(attempt) });
    Ok(())
}

/// The new token, or why there is none. `None` while the sign-in runs.
pub(super) fn result(s: &App) -> Option<Result<String, String>> {
    let Some(attempt) = s.kernel.slots.try_get(&NORTH).and_then(|north| north.attempt.as_ref()) else {
        return Some(Err(UNAVAILABLE.into()));
    };
    let State::Done(result) = &attempt.state else { return None };
    Some(result.clone())
}

/// Whether the page waits for something only the user can do.
fn needs_user(s: &App, now: f64) -> bool {
    s.kernel.slots.try_untracked(&NORTH)
        .and_then(|north| north.attempt.as_ref())
        .is_some_and(|attempt| signin::needs_user(&attempt.state, now))
}

pub(super) fn close(s: &mut App) {
    let Some(north) = s.kernel.slots.try_get_mut(&NORTH) else { return };
    // Unmount and focus callbacks still need a valid, empty host after the old engine exits.
    *north = North::default();
}

pub(super) fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    forget_after_sign_out(s);
    let changed = advance(s, now, tx);
    renewal::poll(s, now, tx) || changed
}

/// Signing out of North also ends the company login its browser kept.
fn forget_after_sign_out(s: &App) {
    if !LOOKED.swap(true, Ordering::AcqRel) && BrowserHost::forgetting_dedicated(BROWSER) {
        forget_login(s);
    }
    let Some((i, InstallationState::Locked { .. } | InstallationState::Unavailable { .. })) = installation::connection(s) else { return };
    let signed_in = i.id == PROVIDER && i.connections.iter().any(|c| c.credential);
    if signed_in {
        SIGNED_IN.store(true, Ordering::Release);
    } else if SIGNED_IN.swap(false, Ordering::AcqRel) {
        forget_login(s);
    }
}

fn forget_login(s: &App) {
    let Some(done) = BrowserHost::forget_dedicated(BROWSER) else { return };
    s.job(move |_| {
        let gone = done.join().unwrap_or(false);
        Box::new(move |s: &mut App, _: &mut Tx| {
            if !gone {
                crate::status_toast::fail(s, "Your company sign-in is still on this computer", "OpenDiligence couldn’t delete it from the North sign-in browser. It tries again at the next start.");
            }
        }) as Apply
    });
}

/// Deletes the saved company login and waits for it, before a reinstall restarts the app.
pub(super) fn forget() {
    if let Some(done) = BrowserHost::forget_dedicated(BROWSER) {
        done.join().ok();
    }
}

fn advance(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let Some(north) = s.kernel.slots.try_get_mut_untracked(&NORTH) else { return false };
    let North { browser, attempt: Some(attempt) } = north else { return false };
    let painted = !browser.quiet() && browser.poll();
    let shown = std::mem::discriminant(&attempt.state);
    let notice = attempt.notice.clone();
    attempt.advance(browser, now);
    if !matches!(attempt.state, State::Done(_)) {
        // Deadlines and the next read. The engine's own news wakes the app by itself.
        tx.wake_after(Duration::from_millis(500));
    }
    let changed = painted || shown != std::mem::discriminant(&attempt.state) || notice != attempt.notice;
    if changed {
        s.kernel.slots.touch(&NORTH);
    }
    changed
}

impl Attempt {
    fn advance(&mut self, browser: &mut BrowserHost, now: f64) {
        let mut events = self.answers(browser);
        events.push(Event::Seen(self.seen(browser)));
        for event in events {
            let (state, effects) = signin::step(std::mem::take(&mut self.state), now, event);
            self.state = state;
            for effect in effects {
                self.run(browser, effect);
            }
        }
        self.check(browser, now);
    }

    /// Asks once per loaded page of the deployment what is wrong with it.
    fn check(&mut self, browser: &mut BrowserHost, now: f64) {
        let State::SigningIn(_) = self.state else { return };
        let Some((url, loading)) = browser.tab(self.tab).map(|tab| (tab.url.clone(), tab.loading)) else { return };
        let loading = loading || url == "about:blank";
        if (loading || self.checked.as_ref() != Some(&url))
            && let Some(earlier) = self.answered(Ask::Check)
        {
            browser.cancel_cdp(earlier);
        }
        if loading {
            let slow = now - *self.loading.get_or_insert(now) >= SLOW;
            self.checked = None;
            self.notice = slow.then(|| "Still waiting for this page. Check the address and your network or VPN, or choose Paste a token instead.".into());
            return;
        }
        self.loading = None;
        if self.checked.as_ref() == Some(&url) {
            return;
        }
        self.notice = None;
        if Url::parse(&url).is_ok_and(|url| url.origin() == self.target.login.origin()) {
            let login = self.target.place(&url) == Place::Login;
            let script = json!({ "expression": format!("({})({login})", signin::CHECK), "returnByValue": true, "awaitPromise": true });
            let id = browser.send_cdp(self.tab, "Runtime.evaluate", script, None).ok();
            self.asked.extend(id.map(|id| (Ask::Check, id)));
        }
        self.checked = Some(url);
    }

    fn seen(&self, browser: &BrowserHost) -> Seen {
        match browser.status() {
            EngineStatus::Ready => {}
            EngineStatus::Failed(_) if BrowserHost::forgetting_dedicated(BROWSER) => return Seen::Failed(NOT_FORGOTTEN.into()),
            EngineStatus::Unsupported | EngineStatus::Failed(_) => return Seen::Failed(UNAVAILABLE.into()),
            _ => return Seen::Starting,
        }
        if !browser.engine_cookies() {
            return Seen::Failed(NO_COOKIES.into());
        }
        match browser.tab(self.tab) {
            None => Seen::Failed(UNAVAILABLE.into()),
            Some(tab) => match &tab.load_error {
                Some(error) => Seen::Failed(self.target.not_loaded(&tab.url, error)),
                None => Seen::Page { place: self.target.place(&tab.url), loading: tab.loading },
            },
        }
    }

    fn run(&mut self, browser: &mut BrowserHost, effect: Effect) {
        let (ask, id) = match effect {
            Effect::OpenLogin => return browser.navigate_with_policy(self.tab, self.target.login.as_str(), false),
            Effect::Clear => {
                let Ok(url) = self.target.login.join(&self.target.api_path()) else { return };
                (Ask::Clear, browser.delete_profile_cookie(url.into(), TOKEN_COOKIE.to_owned()))
            }
            Effect::ReadToken => (Ask::Read, browser.request_profile_cookies_for_host(self.target.host.clone(), self.target.api_path())),
            Effect::PressSso => {
                let script = json!({ "expression": signin::PRESS_SSO, "returnByValue": true, "awaitPromise": true });
                (Ask::Press, browser.send_cdp(self.tab, "Runtime.evaluate", script, None).ok())
            }
        };
        if let Some(earlier) = self.answered(ask)
            && ask == Ask::Press
        {
            browser.cancel_cdp(earlier);
        }
        // Without an ID nothing answers, and the machine's deadline asks again.
        self.asked.extend(id.map(|id| (ask, id)));
    }

    fn answered(&mut self, ask: Ask) -> Option<u64> {
        let at = self.asked.iter().position(|(kind, _)| *kind == ask)?;
        Some(self.asked.swap_remove(at).1)
    }

    fn waits(&self, ask: Ask, id: u64) -> bool {
        self.asked.contains(&(ask, id))
    }

    /// What the engine answered since the last poll. This browser has no other caller to answer.
    fn answers(&mut self, browser: &mut BrowserHost) -> Vec<Event> {
        let mut events = Vec::new();
        for event in browser.take_profile_events_matching(|_| true) {
            match event {
                ProfileEvent::ActionDone { request_id, ok } if self.waits(Ask::Clear, request_id) => {
                    self.answered(Ask::Clear);
                    events.push(Event::Cleared(ok));
                }
                ProfileEvent::CookiesListed { request_id, cookies, error, .. } if self.waits(Ask::Read, request_id) => {
                    self.answered(Ask::Read);
                    events.push(Event::Read(match (error, self.token(cookies)) {
                        (Some(_), _) => Read::Lost,
                        (None, Some(token)) => Read::Token(token),
                        (None, None) => Read::Nothing,
                    }));
                }
                _ => {}
            }
        }
        // The browser holds an answer back until the DevTools events before it are read. Nothing here needs those.
        browser.clear_cdp_events();
        let press = self.asked.iter().find(|(ask, _)| *ask == Ask::Press).copied();
        if let Some((_, id)) = press
            && let Some(answer) = browser.take_cdp_response(id)
        {
            self.answered(Ask::Press);
            let pressed = answer.ok().and_then(|answer| answer.pointer("/result/value").and_then(Value::as_bool));
            events.push(Event::Pressed(match pressed {
                Some(true) => Press::Pressed,
                Some(false) => Press::Left,
                None => Press::Lost,
            }));
        }
        let check = self.asked.iter().find(|(ask, _)| *ask == Ask::Check).copied();
        if let Some((_, id)) = check
            && let Some(answer) = browser.take_cdp_response(id)
        {
            self.answered(Ask::Check);
            self.notice = match answer.ok().and_then(|answer| answer.pointer("/result/value").and_then(Value::as_i64)) {
                Some(-1) => Some("This doesn’t look like a North sign-in page. Check the address, or choose Paste a token instead.".into()),
                Some(status @ 400..) => Some(format!("North answered with an error (HTTP {status}). Check the address, ask your administrator, or choose Paste a token instead.")),
                _ => None,
            };
        }
        events
    }

    /// The token North's own pages would send to its API. North decides what it looks like.
    fn token(&self, cookies: Vec<browser_pane::protocol::WireCookie>) -> Option<String> {
        let now = crate::wall_ms() as f64 / 1000.0;
        cookies
            .into_iter()
            .filter(|cookie| {
                cookie.name == TOKEN_COOKIE
                    && cookie.secure
                    && !cookie.value.is_empty()
                    && cookie.expires.is_none_or(|expires| expires > now)
                    && browser_policy::cookie_applies(&self.target.host, &self.target.api_path(), &cookie.host, &cookie.path)
            })
            .max_by_key(|cookie| cookie.path.len())
            .map(|cookie| cookie.value)
    }
}

/// The sign-in page, or `None` when there is nothing to sign in with.
pub(super) fn view(s: &App, p: &Pal) -> Option<El> {
    let North { browser, attempt: Some(attempt) } = s.kernel.slots.try_get(&NORTH)? else { return None };
    let tab = browser.tab(attempt.tab)?;
    let waiting = |label: &'static str| col().grow(1.0).center().child(text(label).font(BODY).color(p.muted));
    let (origin, notice, page) = match (&attempt.state, browser.status()) {
        (State::Done(Err(_)), _) => return None,
        (State::Starting, EngineStatus::Downloading { .. } | EngineStatus::Verifying) => (None, None, waiting("Downloading the integrated browser…")),
        (State::Starting | State::Clearing { .. }, _) => (None, None, waiting("Opening North…")),
        (State::Saving { .. } | State::Done(_), _) => (None, None, waiting("Signed in to North.")),
        // Workspace prompt controls cannot reply to this separate sign-in host.
        // Keep the manual option available instead of showing an inert page.
        (State::SigningIn(_), _) if tab.prompts.has_blocking_modal() => (None, None, col().grow(1.0).center().child(
            text("This sign-in needs a browser dialog that OpenDiligence can’t display. Choose Paste a token instead.")
                .font(BODY).color(p.text).wrap().px(16.0).role("alert"),
        )),
        (State::SigningIn(_), EngineStatus::Ready) => {
            // CEF cancels native popups and sends only a destination. Opening it as a tab
            // loses the opener relationship some sign-ins need and may leave the deployment.
            let popup = browser.has_popup_opens() || tab.prompts.popup.blocked().is_some();
            let origin = Url::parse(&tab.url).ok().filter(|url| url.has_host()).map(|url| url.origin().ascii_serialization());
            let popup = popup.then_some("This sign-in tried to open a pop-up. Continue in this window or choose Paste a token instead.");
            (origin, popup.or(attempt.notice.as_deref()), browser.surface_el_with_read(
                "north-sign-in-page",
                tab.id,
                tab.id,
                opencode_ui::scroller::device_scale(),
                s.effective_zoom(),
                |app: &App| &app.kernel.slots.untracked(&NORTH).browser,
                |app: &mut App| &mut app.kernel.slots.get_mut(&NORTH).browser,
                |app, id| { app.kernel.slots.get_mut(&NORTH).browser.focus_tab(id); },
            ))
        }
        (State::SigningIn(_), _) => (None, None, waiting("Opening North…")),
    };
    let title = origin.map_or_else(|| "North sign-in".to_owned(), |origin| format!("North sign-in · {origin}"));
    let header = text(title).font(BODY).color(p.text).wrap().px(16.0).py(12.0);
    let notice = notice.map(|notice| text(notice.to_owned()).font(BODY).color(p.text).wrap().px(16.0).pb(12.0).role("alert"));
    Some(col().key("connect-focus-host").w_full().grow(1.0).min_h(0.0)
        .focusable(true).tab_index(-1).child(header).children(notice).child(page))
}
