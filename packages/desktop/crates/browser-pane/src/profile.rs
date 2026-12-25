//! Where each app's engine keeps cookies, logins and site data.
//!
//! CEF lets one engine use a profile at a time, and the engine falls back to a throwaway profile
//! when its profile is locked. So each app (by executable path, like its socket) keeps its own
//! lasting profile. `OPENCODE_BROWSER_PROFILE` can override that profile. A dedicated host keeps
//! a second lasting profile and engine beside it, so the app's tabs never see its sign-ins.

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

pub(crate) fn for_spawn(dedicated: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = dedicated {
        return Some(dir.to_owned());
    }
    if let Some(dir) = std::env::var_os(PROFILE_ENV).filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    Some(profile_dir_for(crate::installer::engine_dirs()?.state(), &profile_exe()))
}

/// The profile and socket of the engine kept for `name`, beside the app's own. A different
/// profile alone would still reconnect to the app's running engine.
fn dedicated(name: &str) -> Result<(PathBuf, PathBuf), &'static str> {
    let app = for_spawn(None).ok_or("Couldn't find a folder for the browser profile.")?;
    let mut leaf = app.file_name().unwrap_or_default().to_owned();
    leaf.push(format!("-{name}"));
    let socket = crate::installer::try_socket_path()?
        .with_file_name(format!("{name}{}-{}.sock", crate::installer::ENGINE_REVISION, exe_tag(&profile_exe())));
    Ok((app.with_file_name(leaf), crate::installer::custom_socket(&socket)?))
}

/// The note beside a profile that must be deleted before an engine uses it again. It outlasts the app.
fn note(profile: &Path) -> PathBuf {
    let mut leaf = profile.file_name().unwrap_or_default().to_owned();
    leaf.push(".forget");
    profile.with_file_name(leaf)
}

/// Deletes a noted profile once no engine holds it. True when none is noted any more.
pub(crate) fn finish_forgetting(profile: &Path) -> bool {
    let note = note(profile);
    if !note.exists() {
        return true;
    }
    if !wait_until_free(profile, UNLOCK_WAIT) {
        return false;
    }
    match std::fs::remove_dir_all(profile) {
        Err(why) if why.kind() != std::io::ErrorKind::NotFound => false,
        _ => std::fs::remove_file(note).is_ok(),
    }
}

impl crate::BrowserHost {
    /// A host with an engine and a lasting profile of its own. `name` is short (at most five
    /// letters), so the socket's path stays within its limit.
    pub fn dedicated(name: &'static str) -> Result<Self, &'static str> {
        let (profile, socket) = dedicated(name)?;
        let mut host = Self::new();
        host.profile_dir = Some(profile);
        host.socket_override = Some(socket);
        Ok(host)
    }

    /// Whether what the engine kept for `name` has saved still waits to be deleted.
    pub fn forgetting_dedicated(name: &'static str) -> bool {
        dedicated(name).is_ok_and(|(profile, _)| note(&profile).exists())
    }

    /// Deletes what the engine kept for `name` has saved, once that engine is gone. No engine
    /// uses it before that, also after a restart. Join the thread to know whether it's done.
    pub fn forget_dedicated(name: &'static str) -> Option<std::thread::JoinHandle<bool>> {
        let (profile, socket) = dedicated(name).ok()?;
        let noted = !profile.is_dir() || std::fs::write(note(&profile), "").is_ok();
        std::thread::Builder::new()
            .name("opencode-browser-forget".into())
            .spawn(move || {
                let gate = crate::transport::connect_gate(&crate::transport::MuxKey::new(&socket, Some(&profile)));
                let _starting = gate.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if noted {
                    return finish_forgetting(&profile);
                }
                wait_until_free(&profile, UNLOCK_WAIT) && std::fs::remove_dir_all(&profile).is_ok()
            })
            .ok()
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
