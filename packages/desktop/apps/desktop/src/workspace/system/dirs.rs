//! All mutable native state is scoped to the verified installation.

use std::path::PathBuf;
use std::sync::OnceLock;

use rune::dirs::AppDirs;

use crate::App;

const APP_ID: &str = "opendiligence";
static INSTALLATION: OnceLock<(String, PathBuf)> = OnceLock::new();

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn parse_installation(raw: &str) -> Result<(String, PathBuf), String> {
    let error = "Invalid OpenDiligence installation.";
    let value: serde_json::Value = serde_json::from_str(raw).map_err(|_| error)?;
    let id = value["id"].as_str().ok_or(error)?;
    let path = PathBuf::from(value["profile"].as_str().ok_or(error)?);
    if !path.is_absolute() || !path.ends_with(id) || id.len() != 36 {
        return Err(error.to_owned());
    }
    Ok((id.to_owned(), path))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn set_installation(raw: &str) -> Result<(), String> {
    INSTALLATION.set(parse_installation(raw)?).map_err(|_| "Invalid OpenDiligence installation.".to_owned())
}

pub(crate) fn app() -> Option<&'static AppDirs> {
    static DIRS: OnceLock<AppDirs> = OnceLock::new();
    let root = installation_data()?;
    Some(DIRS.get_or_init(|| AppDirs::rooted(root, APP_ID)))
}

pub fn rooted() -> bool { app().is_some_and(AppDirs::is_rooted) }

pub(crate) fn installed() -> bool { cfg!(not(target_arch = "wasm32")) }

pub(crate) fn installation_id() -> Option<&'static str> {
    Some(INSTALLATION.get()?.0.as_str())
}

pub(crate) fn installation_data() -> Option<PathBuf> {
    Some(INSTALLATION.get()?.1.clone())
}

/// The app's database (`opencode.sqlite`) and the files it imported from, retired beside it.
pub fn data() -> Option<PathBuf> {
    Some(app()?.data().to_owned())
}

/// User configuration: `plugins-override/` (the same folder as `data` on macOS and Windows).
#[cfg(not(target_arch = "wasm32"))]
pub fn config() -> Option<PathBuf> {
    Some(app()?.config().to_owned())
}

/// Rebuildable caches; safe to delete.
pub fn cache() -> Option<PathBuf> {
    Some(app()?.cache().to_owned())
}

pub fn logs() -> Option<PathBuf> {
    Some(app()?.logs().to_owned())
}

/// The motion log (`motion.jsonl`).
#[cfg(not(target_arch = "wasm32"))]
pub fn motion_log() -> Option<PathBuf> {
    Some(logs()?.join("motion.jsonl"))
}

/// Where the updater downloads a release and keeps its records: the team bundle's caches on
/// macOS (`ai.opencode.desktop` on stable, `ai.opencode.desktop.dev` on dev, beta its own), the
/// app's cache folder elsewhere.
pub fn updates() -> Option<PathBuf> {
    let app = app()?;
    #[cfg(target_os = "macos")]
    let cache = {
        let bundle = match option_env!("OPENCODE_RUNE_BUILD_CHANNEL") {
            Some("beta") => "anomaly.opencode-rune.beta",
            _ => opencode_feature_updater::mac::TEAM_BUNDLE_ID,
        };
        app.sibling(bundle).cache().join("Updates")
    };
    #[cfg(not(target_os = "macos"))]
    let cache = app.cache().join("Updates");
    Some(cache)
}

/// Never import an upstream profile.
pub fn official() -> Vec<PathBuf> { Vec::new() }

#[cfg(not(target_arch = "wasm32"))]
pub fn engine() -> Option<AppDirs> {
    Some(app()?.sibling("opendiligence-engines"))
}

/// The folder the Hex dictation app writes its endpoint file to.
#[cfg(not(target_arch = "wasm32"))]
pub fn hex_support() -> Option<PathBuf> {
    Some(app()?.sibling("hex").data().to_owned())
}

/// Where Export saves a session or debug logs.
/// On Windows, honors the user's Downloads known folder (including OneDrive or custom drive
/// redirection) unless `RUNE_DIRS_ROOT` roots all folders under a scratch directory.
pub fn downloads() -> Option<PathBuf> {
    let app = app()?;
    #[cfg(target_os = "windows")]
    if !app.is_rooted()
        && let Some(dir) = win_install::downloads()
    {
        return Some(dir);
    }
    Some(app.downloads()?.to_owned())
}

/// Only explicit viewer downloads leave the installation profile. Keep isolated runs rooted.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn viewer_downloads() -> Option<PathBuf> {
    let dirs = AppDirs::new(APP_ID)?;
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    if !dirs.is_rooted() {
        #[cfg(target_os = "windows")]
        if let Some(dir) = win_install::downloads() {
            return Some(dir);
        }
        #[cfg(target_os = "linux")]
        if let Some(dir) = dirs.home().and_then(|home| xdg_user_dir(home, "XDG_DOWNLOAD_DIR=")) {
            return Some(dir);
        }
    }
    Some(dirs.downloads()?.to_owned())
}

/// A user folder from `user-dirs.dirs`, as GLib reads it (`"$HOME/…"`, `"${HOME}/…"`, or an
/// absolute path).
#[cfg(target_os = "linux")]
pub(crate) fn xdg_user_dir(home: &std::path::Path, key: &str) -> Option<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".config"));
    let text = std::fs::read_to_string(config.join("user-dirs.dirs")).ok()?;
    let value = text.lines().find_map(|l| l.trim().strip_prefix(key))?.trim().trim_matches('"');
    let path = if value == "$HOME" || value == "${HOME}" {
        home.to_path_buf()
    } else if let Some(rest) = value.strip_prefix("$HOME/").or_else(|| value.strip_prefix("${HOME}/")) {
        home.join(rest.trim_start_matches('/'))
    } else {
        PathBuf::from(value)
    };
    (path.is_absolute() && path != home).then_some(path)
}

/// The user's home folder as text (`USERPROFILE` on Windows), or empty when there is none.
pub fn home() -> String {
    app().and_then(AppDirs::home).map(|h| h.to_string_lossy().into_owned()).unwrap_or_default()
}

impl App {
    /// `dir` on `server` with that server's home folder shown as `~`: this machine's (the
    /// fixture's, in a fixture run) for the app's own server, another's as it reported it
    /// (`servers::health::home`), else the folder as it is (`previewPath`, `tab-nav.tsx:146-155`).
    pub(crate) fn tilde(&self, server: &opencode_kit::servers::ServerKey, dir: &str) -> String {
        if crate::servers::runtime::is_local_sidecar(server) {
            return opencode_kit::path::tilde(dir, &self.home);
        }
        crate::servers::health::home(server).map_or_else(|| dir.to_owned(), |home| opencode_kit::path::tilde(dir, &home))
    }
}
