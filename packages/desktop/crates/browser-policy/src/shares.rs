//! Connected network locations count as local while the server's `network_drives` flag is on
//! ("Working from a NAS").
//!
//! - **macOS / Linux:** a share that is already mounted (SMB, NFS, AFP, WebDAV) reads like local
//!   disk. Automount triggers (`autofs`, `/net`, `/Network`) stay refused, because touching them
//!   connects to a server.
//! - **Windows:** mapped drives, and UNC paths on a server the machine is already connected to,
//!   read like local disk. A server counts as connected when a drive letter maps to it or a
//!   project folder the user opened lives on it. Any other `\\server\...` path stays refused, so a
//!   crafted link can never make Windows sign in to an unknown server.
//!
//! Off by default: each desktop window turns it on once this machine's own server reports the flag
//! there ([`NetworkShares`]).

use std::cell::Cell;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

/// How many windows know this machine's own server to report the flag.
static ENABLED: AtomicUsize = AtomicUsize::new(0);
static PROJECT_SERVERS: Mutex<Vec<String>> = Mutex::new(Vec::new());
const MAX_PROJECT_SERVERS: usize = 64;

/// What one window knows of the flag on this machine's own server. Connected network locations count
/// as local while any window holds it on, so no window can turn them off for another. Dropping it (the
/// window closed) turns it off.
#[derive(Default)]
pub struct NetworkShares(Cell<bool>);

impl NetworkShares {
    pub fn set(&self, on: bool) {
        match (self.0.replace(on), on) {
            (false, true) => ENABLED.fetch_add(1, Ordering::Relaxed),
            (true, false) => ENABLED.fetch_sub(1, Ordering::Relaxed),
            _ => return,
        };
    }
}

impl Drop for NetworkShares {
    fn drop(&mut self) {
        self.set(false);
    }
}

/// Whether connected network locations currently count as local.
pub fn network_shares_enabled() -> bool {
    ENABLED.load(Ordering::Relaxed) > 0
}

/// Records the server of a project folder the user opened (`\\server\share\...`), so files on that
/// server open while network shares are enabled. Ignores local paths.
pub fn register_project_root(root: &str) {
    if !network_shares_enabled() {
        return;
    }
    let Some(host) = unc_host(root.trim()) else {
        return;
    };
    let mut servers = PROJECT_SERVERS.lock().unwrap_or_else(|e| e.into_inner());
    if servers.len() < MAX_PROJECT_SERVERS && !servers.iter().any(|s| s.eq_ignore_ascii_case(host))
    {
        servers.push(host.to_ascii_lowercase());
    }
}

/// The server of a plain UNC path `\\server\share[\...]` (either slash). Never a Win32 device or NT
/// object namespace (`\\?\`, `\\.\`, `\??\`), and only plain host names or addresses (no `@SSL`
/// WebDAV or port suffixes).
pub(crate) fn unc_host(raw: &str) -> Option<&str> {
    let b = raw.as_bytes();
    if b.len() < 5 || !matches!(b[0], b'\\' | b'/') || !matches!(b[1], b'\\' | b'/') {
        return None;
    }
    let mut parts = raw[2..].split(['\\', '/']);
    let host = parts.next()?;
    let share = parts.next()?;
    let plain = |s: &str| {
        !s.is_empty()
            && !s.starts_with('.')
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.' | b'_'))
    };
    (plain(host) && !share.is_empty() && share != "." && share != ".." && share != "?")
        .then_some(host)
}

/// Whether `raw` is a plain UNC path on a connected server while network shares are enabled
/// (Windows only; other systems reach shares through mount points).
pub(crate) fn is_connected_unc(raw: &str) -> bool {
    if !cfg!(windows) || !network_shares_enabled() {
        return false;
    }
    let Some(host) = unc_host(raw.trim()) else {
        return false;
    };
    let known = {
        let servers = PROJECT_SERVERS.lock().unwrap_or_else(|e| e.into_inner());
        servers.iter().any(|s| s.eq_ignore_ascii_case(host))
    };
    known || mapped_server(host)
}

/// Whether the broad root `lex` (`//server/share` or `z:`) is the top of a share this machine is
/// connected to, while network shares are enabled (Windows only; other systems mount a share in an
/// ordinary folder). Never a server's own drive (`C$`) or Windows folder (`ADMIN$`).
pub(crate) fn is_connected_share_root(lex: &str) -> bool {
    if let Some(rest) = lex.strip_prefix("//") {
        return rest.split('/').nth(1).is_some_and(|share| !is_admin_share(share)) && is_connected_unc(lex);
    }
    #[cfg(windows)]
    {
        lex.len() == 2 && lex.chars().next().is_some_and(crate::local_fs::is_connected_drive)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// The letter of the server's own drive that `share` (`C$`) names.
pub(crate) fn admin_share_drive(share: &str) -> Option<char> {
    let mut chars = share.strip_suffix('$')?.chars();
    chars.next().filter(|c| c.is_ascii_alphabetic() && chars.next().is_none())
}

fn is_admin_share(share: &str) -> bool {
    share.eq_ignore_ascii_case("admin$") || admin_share_drive(share).is_some()
}

#[cfg(windows)]
fn mapped_server(host: &str) -> bool {
    crate::local_fs::mapped_servers()
        .iter()
        .any(|s| s.eq_ignore_ascii_case(host))
}

#[cfg(not(windows))]
fn mapped_server(_host: &str) -> bool {
    false
}
