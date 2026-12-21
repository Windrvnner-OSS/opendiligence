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
//! Off by default: the desktop turns it on once the server reports the flag.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

static ENABLED: AtomicBool = AtomicBool::new(false);
static PROJECT_SERVERS: Mutex<Vec<String>> = Mutex::new(Vec::new());
const MAX_PROJECT_SERVERS: usize = 64;

/// Turns connected network locations on or off for every later path check in this process.
pub fn set_network_shares(enabled: bool) {
    ENABLED.store(enabled, Ordering::Relaxed);
}

/// Whether connected network locations currently count as local.
pub fn network_shares_enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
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
