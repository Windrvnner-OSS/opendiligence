//! Only the backend pinned when building this app may run or attest a registration.
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use sha2::{Digest, Sha256};

pub(super) const ERR_CLI_NOT_FOUND: &str =
    "The matching OpenDiligence service is missing or damaged. Repair the installation.";
/// The service exits with this status when the OS credential store refuses access
/// (`CREDENTIAL_STORE_EXIT` in packages/cli/src/backend.ts).
const CREDENTIAL_STORE_EXIT: i32 = 3;
const ERR_CREDENTIAL_STORE: &str = "OpenDiligence cannot use the system credential store (Keychain on macOS). \
    Unlock it, allow OpenDiligence access, then open OpenDiligence again.";
const ERR_INSTALLATION: &str = "OpenDiligence cannot open its installation data. Close other OpenDiligence \
    windows and try again, or restore the .opendiligence folder in your home folder from a backup.";

pub(super) fn version() -> Option<&'static str> {
    option_env!("OPENCODE_CLI_VERSION").filter(|v| !v.is_empty())
}

fn bundled() -> Option<(PathBuf, std::fs::Metadata)> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    #[cfg(target_os = "macos")]
    let dir = dir.parent()?.join("Resources");
    #[cfg(target_os = "linux")]
    let dir = if dir.ends_with("bin") { dir.parent()?.join("share/opendiligence") } else { dir.to_owned() };
    let file = dir.join(if cfg!(windows) { "opencode-cli.exe" } else { "opencode-cli" });
    let recorded = std::fs::read_to_string(dir.join("opencode-cli.version")).ok()?;
    if recorded.trim() != version()? || file.is_symlink() {
        return None;
    }
    let mut input = std::fs::File::open(&file).ok()?;
    let meta = input.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    // An unchanged mtime alone cannot establish identity after a replacement.
    #[cfg(unix)]
    if let Some((path, old)) = VERIFIED.get() {
        use std::os::unix::fs::MetadataExt;
        if path == &file && old.dev() == meta.dev() && old.ino() == meta.ino()
            && old.len() == meta.len() && old.mtime() == meta.mtime() && old.mtime_nsec() == meta.mtime_nsec()
            && old.ctime() == meta.ctime() && old.ctime_nsec() == meta.ctime_nsec()
        {
            return Some((file, meta));
        }
    }
    let mut digest = Sha256::new();
    std::io::copy(&mut input, &mut digest).ok()?;
    (format!("{:x}", digest.finalize()) == option_env!("OPENDILIGENCE_BACKEND_SHA256")?).then_some((file, meta))
}

fn run(file: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new(file);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let output = cmd.env_clear().envs(super::shell_env::service_env()).args(args).output()
        .map_err(|_| ERR_CLI_NOT_FOUND)?;
    if !output.status.success() {
        let store = output.status.code() == Some(CREDENTIAL_STORE_EXIT);
        return Err((if store { ERR_CREDENTIAL_STORE } else { ERR_INSTALLATION }).into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

static VERIFIED: OnceLock<(PathBuf, std::fs::Metadata)> = OnceLock::new();

pub(crate) fn resolve() -> Result<PathBuf, String> {
    let (path, meta) = bundled().ok_or(ERR_CLI_NOT_FOUND)?;
    if VERIFIED.get().is_none_or(|(file, _)| file != &path) {
        let os = if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" };
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
        let expected = format!("OpenDiligence {} {os}-{arch}", version().ok_or(ERR_CLI_NOT_FOUND)?);
        if run(&path, &["--version"])? != expected {
            return Err(ERR_CLI_NOT_FOUND.into());
        }
        VERIFIED.set((path.clone(), meta)).ok();
    }
    Ok(path)
}

pub(super) fn cached() -> Option<Vec<String>> {
    Some(vec![VERIFIED.get()?.0.to_str()?.to_owned()])
}

fn confirm_reinstall() -> bool {
    opencode_feature_updater::dialog::confirm("Reinstall OpenDiligence", "Start over with a new connection? Existing history and backups will stay in the previous installation. Close all other windows first.", "Reinstall", "Cancel")
}

// Both the launcher and Settings must release the old service lease before
// asking the backend to replace the installation. Never stop an unverified PID.
fn replace_installation(id: &str, profile: &Path) -> Result<(), String> {
    let file = profile.join("opencode/service.json");
    super::service::stop(&file, super::service::PtyMode::Clear, super::service::DEFAULT_TIMING)?;
    run(&resolve()?, &["--reinstall", id])?;
    // A new installation doesn't start with the old one's company login.
    crate::connect::forget_north_login();
    Ok(())
}

pub(crate) fn reinstall() -> Result<bool, String> {
    let id = crate::dirs::installation_id().ok_or(ERR_CLI_NOT_FOUND)?;
    let profile = crate::dirs::installation_data().ok_or(ERR_CLI_NOT_FOUND)?;
    if !confirm_reinstall() {
        return Ok(false);
    }
    super::dispose();
    replace_installation(id, &profile)?;
    Ok(true)
}

pub(crate) fn prepare(reinstall: bool) -> Result<bool, String> {
    use opencode_feature_updater::dialog::confirm;
    let file = resolve()?;
    let mut raw = run(&file, &["--installation"])?;
    if raw == "orphaned" {
        // The credential store still holds a receipt for a data folder that no longer exists, for
        // example after the folder was deleted by hand. Only a confirmed reset removes it.
        if !confirm("Reset OpenDiligence", "This computer has an OpenDiligence sign-in record, but its data folder is missing. Reset it and set up a new installation? You will choose a connection in Connect.", "Reset", "Cancel") {
            return Ok(false);
        }
        run(&file, &["--reset"])?;
        raw = run(&file, &["--install"])?;
    } else if raw == "new" {
        if reinstall || !confirm("Set up OpenDiligence", "Create a new installation for this account? You will choose a connection in Connect.", "Set up", "Cancel") {
            return Ok(false);
        }
        raw = run(&file, &["--install"])?;
    } else if reinstall {
        if !confirm_reinstall() {
            return Ok(false);
        }
        let (id, profile) = crate::dirs::parse_installation(&raw)?;
        replace_installation(&id, &profile)?;
        raw = run(&file, &["--installation"])?;
    }
    crate::dirs::set_installation(&raw)?;
    Ok(true)
}

pub(super) fn registered(text: &str) -> bool {
    let digest = format!("{:x}", Sha256::digest(text.as_bytes()));
    resolve().and_then(|file| run(&file, &["--registration"])).is_ok_and(|actual| actual == digest)
}
