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
use signin::{Effect, Event, Place, Press, Read, Seen, State};

pub(super) mod renewal;
mod signin;

pub(super) const PROVIDER: &str = "cohere-north";
const TOKEN_COOKIE: &str = "authToken";
/// Names North's engine and profile (`BrowserHost::dedicated`).
const BROWSER: &str = "north";
const UNAVAILABLE: &str = "The integrated browser is unavailable. Paste a North API token instead.";
const NO_COOKIES: &str = "The integrated browser cannot read North sign-in cookies. Paste a North API token instead.";
const NOT_LOADED: &str = "The sign-in page could not be loaded. Check your network or VPN, then try again.";

/// One sign-in at a time in the whole app: a second engine can't open the same profile.
static CLAIMED: AtomicBool = AtomicBool::new(false);
/// Whether a window has seen North signed in since the saved login was last forgotten.
static SIGNED_IN: AtomicBool = AtomicBool::new(false);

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
}

struct Attempt {
    target: Target,
    tab: u64,
    state: State,
    /// The latest unanswered request of each kind.
    asked: Vec<(Ask, u64)>,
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
    api: Url,
    login_host: String,
    /// The path the deployment's pages are under, without a trailing slash.
    prefix: String,
}

impl Target {
    fn new(portal: &str, api: &str) -> Result<Self, String> {
        let parse = |value: &str| {
            Url::parse(value).ok().filter(|url| {
                url.scheme() == "https" && url.has_host() && url.username().is_empty()
                    && url.password().is_none() && url.query().is_none() && url.fragment().is_none()
            }).ok_or_else(|| "Enter North HTTPS addresses without credentials, queries or fragments.".to_owned())
        };
        let mut login = parse(portal.trim_end_matches('/'))?;
        let mut api = parse(api)?;
        api.set_path(&format!("{}/", api.path().trim_end_matches('/')));
        // A host or a deployment paired with its own /api uses the standard login page.
        // With a separate API, the portal path is the entry page itself.
        let path = login.path().trim_end_matches('/');
        let prefix = path.strip_suffix("/login").unwrap_or(path).to_owned();
        if path.is_empty() || api.as_str().strip_suffix("/api/") == Some(login.as_str()) {
            login.set_path(&format!("{prefix}/login"));
        }
        let login_host = login.host_str().ok_or("Enter a valid North HTTPS portal address.")?.to_owned();
        Ok(Self { login, api, login_host, prefix })
    }

    fn place(&self, url: &str) -> Place {
        let Ok(url) = Url::parse(url) else { return Place::Elsewhere };
        if url.origin() != self.login.origin() {
            return Place::Elsewhere;
        }
        // A portal prefix can redirect to its own login page before showing the SSO button.
        let path = url.path().trim_end_matches('/');
        if path == self.login.path() || path.strip_suffix("/login") == Some(self.prefix.as_str()) {
            return Place::Login;
        }
        let inside = url.path().strip_prefix(&self.prefix).is_some_and(|tail| tail.is_empty() || tail.starts_with('/'));
        if inside { Place::North } else { Place::Elsewhere }
    }
}

fn allowed(s: &App, target: &Target) -> bool {
    match installation::connection(s) {
        Some((_, InstallationState::Setup { .. })) => true,
        Some((i, InstallationState::Locked { .. } | InstallationState::Unavailable { .. })) => {
            i.id == PROVIDER && i.installation.as_ref().and_then(|i| i.north_addresses())
                .and_then(|(portal, api)| Target::new(portal, api).ok())
                .is_some_and(|installed| installed.login == target.login && installed.api == target.api)
        }
        None => false,
    }
}

/// Starts a sign-in with a fresh engine, so an earlier one that crashed can't fail it too.
pub(super) fn open(s: &mut App, portal: &str, api: &str) -> Result<(), String> {
    let target = Target::new(portal, api)?;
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
    let attempt = Attempt { target, tab, state: State::default(), asked: Vec::new(), _claim: claim };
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
    let Some((i, InstallationState::Locked { .. } | InstallationState::Unavailable { .. })) = installation::connection(s) else { return };
    let signed_in = i.id == PROVIDER && i.connections.iter().any(|c| c.credential);
    if signed_in {
        SIGNED_IN.store(true, Ordering::Release);
    } else if SIGNED_IN.swap(false, Ordering::AcqRel) {
        BrowserHost::forget_dedicated(BROWSER);
    }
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
    attempt.advance(browser, now);
    if !matches!(attempt.state, State::Done(_)) {
        // Deadlines and the next read. The engine's own news wakes the app by itself.
        tx.wake_after(Duration::from_millis(500));
    }
    let changed = painted || shown != std::mem::discriminant(&attempt.state);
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
    }

    fn seen(&self, browser: &BrowserHost) -> Seen {
        match browser.status() {
            EngineStatus::Ready => {}
            EngineStatus::Unsupported | EngineStatus::Failed(_) => return Seen::Failed(UNAVAILABLE),
            _ => return Seen::Starting,
        }
        if !browser.engine_cookies() {
            return Seen::Failed(NO_COOKIES);
        }
        match browser.tab(self.tab) {
            None => Seen::Failed(UNAVAILABLE),
            Some(tab) if tab.load_error.is_some() => Seen::Failed(NOT_LOADED),
            Some(tab) => Seen::Page { place: self.target.place(&tab.url), loading: tab.loading },
        }
    }

    fn run(&mut self, browser: &mut BrowserHost, effect: Effect) {
        let (ask, id) = match effect {
            Effect::OpenLogin => return browser.navigate_with_policy(self.tab, self.target.login.as_str(), false),
            Effect::Clear => (Ask::Clear, browser.delete_profile_cookie(self.target.login.to_string(), TOKEN_COOKIE.to_owned())),
            Effect::ReadToken => (Ask::Read, browser.request_profile_cookies_for_host(self.target.login_host.clone(), self.target.login.path().to_owned())),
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
        events
    }

    /// Use the portal's cookie even when the API is on another host.
    fn token(&self, cookies: Vec<browser_pane::protocol::WireCookie>) -> Option<String> {
        let now = crate::wall_ms() as f64 / 1000.0;
        cookies
            .into_iter()
            .filter(|cookie| {
                cookie.name == TOKEN_COOKIE
                    && cookie.secure
                    && !cookie.value.is_empty()
                    && cookie.expires.is_none_or(|expires| expires > now)
                    && browser_policy::cookie_applies(&self.target.login_host, self.target.login.path(), &cookie.host, &cookie.path)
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
            (origin, popup.then_some("This sign-in tried to open a pop-up. Continue in this window or choose Paste a token instead."), browser.surface_el_with_read(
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
    let notice = notice.map(|notice| text(notice).font(BODY).color(p.text).wrap().px(16.0).pb(12.0).role("alert"));
    Some(col().key("connect-focus-host").w_full().grow(1.0).min_h(0.0)
        .focusable(true).tab_index(-1).child(header).children(notice).child(page))
}
