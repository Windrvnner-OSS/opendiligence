//! Where each app's engine keeps cookies, logins and site data.
//!
//! CEF lets one engine use a profile at a time, and the engine falls back to a throwaway profile
//! when its profile is locked. So each app (by executable path, like its socket) keeps its own
//! lasting profile. `OPENCODE_BROWSER_PROFILE` can override that profile. A temporary host
//! always gets its own private directory and socket, independent of the app's profile.

use std::fs::File;
use std::path::{Path, PathBuf};
use std::time::Duration;
use rune::time::Instant;

use crate::installer::exe_tag;

pub const PROFILE_ENV: &str = "OPENCODE_BROWSER_PROFILE";

/// How long a spawn waits for a held profile to free up: the engine from before per-app
/// engines stays up 15 s after its last app disconnects, holding the shared profile.
pub(crate) const UNLOCK_WAIT: Duration = Duration::from_secs(20);

/// The profile every app shared before each got its own; the engine's own default.
pub fn shared_profile_dir() -> PathBuf {
    try_shared_profile_dir().unwrap_or_else(|| crate::installer::fallback_dir().join("browser-profile"))
}

pub fn try_shared_profile_dir() -> Option<PathBuf> {
    Some(crate::installer::engine_dirs()?.state().join("browser-profile"))
}

/// The app's own lasting profile, tagged like its socket (`browser-profile-<tag>`).
pub fn profile_dir_for(root: &Path, exe: &Path) -> PathBuf {
    root.join(format!("browser-profile-{}", exe_tag(exe)))
}

pub(crate) fn for_spawn(temporary: Option<&Temporary>) -> Option<PathBuf> {
    if let Some(dir) = temporary {
        return Some(dir.0.join("profile"));
    }
    if let Some(dir) = std::env::var_os(PROFILE_ENV).filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    Some(profile_dir_for(crate::installer::engine_dirs()?.state(), &profile_exe()))
}

/// Only a directory created exclusively by `temporary` can own this cleanup guard.
pub(crate) struct Temporary(PathBuf);

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl crate::BrowserHost {
    /// A single-use engine. A different profile alone would still reconnect to the app's
    /// running sidecar, so put the socket in the new private directory too.
    pub fn temporary() -> Result<Self, &'static str> {
        use ring::rand::{SecureRandom, SystemRandom};
        const ERR: &str = "Could not create a private browser.";
        let mut random = [0; 8];
        SystemRandom::new().fill(&mut random).map_err(|_| ERR)?;
        let root = crate::installer::try_socket_path()?
            .with_file_name(format!("t{:016x}", u64::from_ne_bytes(random)));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&root).map_err(|_| ERR)?;
        let dir = Temporary(root);
        let socket = crate::installer::custom_socket(&dir.0.join("s"))?;
        let mut host = Self::new();
        host.profile_dir = Some(std::sync::Arc::new(dir));
        host.socket_override = Some(socket);
        Ok(host)
    }
}

/// The path an app's profile and socket are tagged by: its executable, or on Linux its AppImage
/// file, since inside one the executable sits under a mount (`/tmp/.mount_<random>`) that is new
/// on every launch and would give each launch an empty profile and a new engine socket.
///
/// Checks `$APPDIR` against `current_exe()` so a non-AppImage binary launched from a shell inside
/// some other AppImage never inherits that AppImage's `$APPIMAGE` path.
pub(crate) fn profile_exe() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    #[cfg(target_os = "linux")]
    if let Some(image) = std::env::var_os("APPIMAGE").filter(|v| !v.is_empty())
        && let Some(appdir) = std::env::var_os("APPDIR").filter(|v| !v.is_empty())
    {
        let image = PathBuf::from(image);
        let appdir = PathBuf::from(appdir);
        let inside_appdir = appdir.is_absolute()
            && (exe.starts_with(&appdir) || appdir.canonicalize().is_ok_and(|dir| exe.starts_with(dir)));
        if image.is_absolute()
            && !image.as_os_str().as_encoded_bytes().contains(&0)
            && inside_appdir
        {
            return image;
        }
    }
    exe
}

/// Waits up to `timeout` for no engine to hold `dir`'s lock; true once it's free.
pub(crate) fn wait_until_free(dir: &Path, timeout: Duration) -> bool {
    let start = Instant::now();
    loop {
        if is_free(dir) {
            return true;
        }
        if start.elapsed() >= timeout {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Whether no engine holds `dir/engine.lock` (the engine's `File::lock`: `flock` on Unix,
/// `LockFileEx` on Windows).
pub(crate) fn is_free(dir: &Path) -> bool {
    let Ok(file) = File::open(dir.join("engine.lock")) else {
        return true;
    };
    file.try_lock().is_ok()
}

/// Acquires and returns an exclusive non-blocking lock on `dir/engine.lock` (matching the engine's
/// `profile.rs`: `flock` on Unix, `LockFileEx` on Windows) so callers can hold it across a
/// read-modify-write of `Default/Preferences`. Returns `None` if another process holds the lock.
pub(crate) fn try_lock_exclusive(dir: &Path) -> Option<File> {
    if !dir.is_dir() {
        return None;
    }
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("engine.lock"))
        .ok()?;
    file.try_lock().is_ok().then_some(file)
}
