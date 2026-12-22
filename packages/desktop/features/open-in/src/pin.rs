//! Process-wide pinned local workspace root cache shared across windows.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

/// Hard ceiling on distinct entries in [`PINNED_ROOTS`]. Past this limit, uncached roots fail
/// closed (`None`, matching `#294`) rather than falling open to live alias re-resolution.
const MAX_PINNED_ROOTS: usize = 4096;

/// How long a refused folder waits before it is checked again.
const RECHECK_AFTER: Duration = Duration::from_secs(2);

/// How long a caller waits for that check: plenty for a folder that is back, and too short to notice
/// for one on a dead network drive, whose check goes on without the caller.
const RECHECK_WAIT: Duration = Duration::from_millis(100);

#[derive(Clone)]
enum PinnedRoot {
    Safe(String),
    /// Safe too, but on a network share, which the browser engine doesn't read.
    Share(String),
    Home(Option<String>),
    Broad(Option<String>),
    /// Refused at its last check, when it may only have been out of reach (a network drive that
    /// dropped for a moment). Holds when that check ended, or `None` while another one runs.
    Unsafe(Option<Instant>),
}

impl PinnedRoot {
    fn status(&self) -> browser_policy::LocalWorkspaceRoot {
        match self {
            Self::Safe(path) | Self::Share(path) => browser_policy::LocalWorkspaceRoot::Safe(path.clone()),
            Self::Home(_) => browser_policy::LocalWorkspaceRoot::Home,
            Self::Broad(_) => browser_policy::LocalWorkspaceRoot::Broad,
            Self::Unsafe(_) => browser_policy::LocalWorkspaceRoot::Unsafe,
        }
    }

    fn open_in_path(&self) -> Option<String> {
        match self {
            Self::Safe(path) | Self::Share(path) => Some(path.clone()),
            Self::Home(path) | Self::Broad(path) => path.clone(),
            Self::Unsafe(_) => None,
        }
    }
}

/// Process-wide immutable table of pinned local workspace roots shared across all windows:
/// lazily populated on first use and bounded by `MAX_PINNED_ROOTS` (fail-closed). An accepted root is
/// never re-resolved for the life of the process; a refused one is checked again ([`recheck`]).
/// `Home`/`Broad` entries pin their verified physical path once for explicit "Open in" clicks while
/// keeping [`pinned_local_root`] returning `None` for browser HTML previews; restart the app to follow a re-pointed workspace symlink/junction.
static PINNED_ROOTS: OnceLock<Mutex<HashMap<String, PinnedRoot>>> = OnceLock::new();

pub(crate) fn pin_key(raw: &str) -> String {
    let mut norm = raw.trim().replace('\\', "/");
    while norm.len() > 1 && norm.ends_with('/') && !(norm.len() == 3 && norm.as_bytes()[1] == b':') {
        norm.pop();
    }
    if cfg!(any(windows, target_os = "macos")) {
        norm.to_ascii_lowercase()
    } else {
        norm
    }
}

/// Pins made while network shares are enabled are kept apart from local-only pins, so a share
/// folder refused before the server's flags arrived is resolved again once they enable it.
fn table_key(raw: &str) -> String {
    let key = pin_key(raw);
    if key.is_empty() || !browser_policy::network_shares_enabled() {
        return key;
    }
    format!("shares|{key}")
}

/// Returns the already-cached local workspace root pin status for `raw_dir` without touching
/// disk or network, or `None` if `raw_dir` has not been pinned yet in this process.
pub fn cached_pinned_local_root_status(raw_dir: &str) -> Option<browser_policy::LocalWorkspaceRoot> {
    let key = table_key(raw_dir);
    if key.is_empty() {
        return Some(browser_policy::LocalWorkspaceRoot::Unsafe);
    }
    let map = PINNED_ROOTS.get()?.lock().unwrap_or_else(|e| e.into_inner());
    map.get(&key).map(PinnedRoot::status)
}

fn pin_local_root_entry(raw_dir: &str, home: Option<&str>) -> PinnedRoot {
    let key = table_key(raw_dir);
    if key.is_empty() {
        return PinnedRoot::Unsafe(None);
    }
    let lock = PINNED_ROOTS.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let mut map = lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = map.get_mut(&key) {
            if !matches!(cached, PinnedRoot::Unsafe(Some(checked)) if checked.elapsed() >= RECHECK_AFTER) {
                return cached.clone();
            }
            *cached = PinnedRoot::Unsafe(None);
            drop(map);
            return recheck(key, raw_dir.to_owned(), home.map(str::to_owned));
        }
        if map.len() >= MAX_PINNED_ROOTS {
            return PinnedRoot::Unsafe(None);
        }
    }
    let resolved = resolve_entry(raw_dir, home);
    let mut map = lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(cached) = map.get(&key) {
        return cached.clone();
    }
    if map.len() >= MAX_PINNED_ROOTS {
        return PinnedRoot::Unsafe(None);
    }
    insert_entry(&mut map, key, resolved.clone());
    resolved
}

/// Checks a refused folder again with the same checks as the first time, off the caller's (window)
/// thread: a dead network drive can hold it for a long time. Callers get the refusal until it ends.
fn recheck(key: String, raw_dir: String, home: Option<String>) -> PinnedRoot {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let resolved = resolve_entry(&raw_dir, home.as_deref());
        if let Some(lock) = PINNED_ROOTS.get() {
            insert_entry(&mut lock.lock().unwrap_or_else(|e| e.into_inner()), key, resolved.clone());
        }
        let _ = tx.send(resolved);
    });
    rx.recv_timeout(RECHECK_WAIT).unwrap_or(PinnedRoot::Unsafe(None))
}

fn resolve_entry(raw_dir: &str, home: Option<&str>) -> PinnedRoot {
    match browser_policy::resolve_local_workspace_root_status(raw_dir, home) {
        browser_policy::LocalWorkspaceRoot::Safe(path) if browser_policy::is_on_network_share(&path) => {
            PinnedRoot::Share(path)
        }
        browser_policy::LocalWorkspaceRoot::Safe(path) => PinnedRoot::Safe(path),
        browser_policy::LocalWorkspaceRoot::Home => {
            PinnedRoot::Home(browser_policy::resolve_local_root(raw_dir).ok().map(|v| v.path))
        }
        browser_policy::LocalWorkspaceRoot::Broad => {
            PinnedRoot::Broad(browser_policy::resolve_local_root(raw_dir).ok().map(|v| v.path))
        }
        browser_policy::LocalWorkspaceRoot::Unsafe => PinnedRoot::Unsafe(Some(Instant::now())),
    }
}

fn insert_entry(map: &mut HashMap<String, PinnedRoot>, key: String, resolved: PinnedRoot) {
    if let PinnedRoot::Safe(ref physical) | PinnedRoot::Share(ref physical) = resolved {
        let phys_key = table_key(physical);
        if !phys_key.is_empty() && phys_key != key && map.len() + 1 < MAX_PINNED_ROOTS {
            map.entry(phys_key).or_insert_with(|| resolved.clone());
        }
    }
    map.insert(key, resolved);
}

/// Resolves and pins a local workspace root once per normalized raw path across the whole process
/// (a refused one is checked again later), preserving whether a refusal was due to `$HOME` or another
/// broad directory.
pub fn pinned_local_root_status(raw_dir: &str, home: Option<&str>) -> browser_policy::LocalWorkspaceRoot {
    pin_local_root_entry(raw_dir, home).status()
}

/// Resolves and pins a local workspace root once per normalized raw path across the whole process,
/// returning the verified physical directory (never the raw symlink/junction alias) or `None` if
/// refused or past [`MAX_PINNED_ROOTS`] (fail-closed).
pub fn pinned_local_root(raw_dir: &str, home: Option<&str>) -> Option<String> {
    match pin_local_root_entry(raw_dir, home) {
        PinnedRoot::Safe(path) | PinnedRoot::Share(path) => Some(path),
        _ => None,
    }
}

/// Like [`pinned_local_root`], but only for a folder on this machine's own disk. The browser engine
/// refuses network shares, so an HTML file there opens in the Files viewer instead.
pub fn pinned_browser_root(raw_dir: &str, home: Option<&str>) -> Option<String> {
    match pin_local_root_entry(raw_dir, home) {
        PinnedRoot::Safe(path) => Some(path),
        _ => None,
    }
}

/// Resolves and pins a local workspace root once per normalized raw path for explicit
/// user-initiated "Open in" actions, permitting verified local `$HOME`/broad directories while
/// keeping [`pinned_local_root`] strictly confined for browser HTML previews.
pub fn pinned_open_in_root(raw_dir: &str, home: Option<&str>) -> Option<String> {
    pin_local_root_entry(raw_dir, home).open_in_path()
}
