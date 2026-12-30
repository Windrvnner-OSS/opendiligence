//! Runs the service packaged with this app.
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{OnceLock, mpsc};
use std::time::Duration;

/// The first --version after an update can take several seconds while antivirus scans it
/// (desktop-cli.ts:17). The other commands have no limit: they can wait for a person who unlocks
/// the Keychain or keyring.
const RUN_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) const ERR_CLI_NOT_FOUND: &str =
    "The matching OpenDiligence service is missing or damaged. Repair the installation.";
/// The service exits with this status for a missing or inaccessible OS credential
/// (`CREDENTIAL_STORE_EXIT` in packages/cli/src/backend.ts).
const CREDENTIAL_STORE_EXIT: i32 = 3;
const ERR_CREDENTIAL_STORE: &str = "OpenDiligence cannot access its installation record in the system credential store (Keychain on macOS). \
    Make sure the store is unlocked and allows OpenDiligence access, then reopen the app.";
const ERR_INSTALLATION: &str = "OpenDiligence cannot open its installation data. Close other OpenDiligence \
    windows and try again, or restore the .opendiligence folder in your home folder from a backup.";
const ERR_TIMED_OUT: &str = "The OpenDiligence service did not answer within 30 seconds. A virus scanner may still be \
    checking it. Wait a minute, then open OpenDiligence again.";

pub(super) fn version() -> Option<&'static str> {
    option_env!("OPENCODE_CLI_VERSION").filter(|v| !v.is_empty())
}

/// The service packaged beside this app. An update replaces its version file, also under a running app.
fn bundled() -> Option<PathBuf> {
    let dir = net_trust::sidecar::package_dir()?;
    let file = dir.join(if cfg!(windows) { "opencode-cli.exe" } else { "opencode-cli" });
    let recorded = std::fs::read_to_string(dir.join("opencode-cli.version")).ok()?;
    (recorded.trim() == version()? && file.is_file()).then_some(file)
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

fn run_version(binary: &Path) -> Result<String, String> {
    let mut cmd = Command::new(binary);
    cmd.env_clear().envs(super::shell_env::service_env());
    cmd.arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|_| ERR_CLI_NOT_FOUND)?;
    let mut stdout = child.stdout.take();
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("opencode-cli-ver".into())
        .spawn(move || {
            let mut buf = Vec::new();
            if let Some(ref mut out) = stdout {
                let _ = out.take(64 << 10).read_to_end(&mut buf);
            }
            tx.send(buf).ok();
        })
        .ok();
    let deadline = rune::time::Instant::now() + RUN_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if rune::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ERR_TIMED_OUT.into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ERR_CLI_NOT_FOUND.into());
            }
        }
    };
    if !status.success() {
        return Err(ERR_INSTALLATION.into());
    }
    let bytes = rx.recv_timeout(Duration::from_millis(250)).unwrap_or_default();
    Ok(String::from_utf8_lossy(&bytes).trim().to_owned())
}

static VERIFIED: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn resolve() -> Result<PathBuf, String> {
    let path = bundled().ok_or(ERR_CLI_NOT_FOUND)?;
    if VERIFIED.get() != Some(&path) {
        let os = if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" };
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
        let expected = format!("OpenDiligence {} {os}-{arch}", version().ok_or(ERR_CLI_NOT_FOUND)?);
        if run_version(&path)? != expected {
            return Err(ERR_CLI_NOT_FOUND.into());
        }
        VERIFIED.set(path.clone()).ok();
    }
    Ok(path)
}

pub(super) fn cached() -> Option<Vec<String>> {
    Some(vec![VERIFIED.get()?.to_str()?.to_owned()])
}

fn confirm_reinstall() -> bool {
    opencode_feature_updater::dialog::confirm("Reinstall OpenDiligence", "Start over with a new connection? Existing history and backups will stay in the previous installation. Close all other windows first.", "Reinstall", "Cancel")
}

// Both the launcher and Settings must release the old service lease before
// asking the backend to replace the installation. Never stop an unverified PID.
fn replace_installation(id: &str, profile: &Path) -> Result<(), String> {
    let file = profile.join("opencode/service.json");
    super::service::stop(&file, super::service::PtyMode::Clear, super::service::DEFAULT_TIMING)?;
    let left = run(&resolve()?, &["--reinstall", id])?;
    // A new installation doesn't start with the old one's company login.
    crate::connect::forget_north_login();
    show_left_behind(&left, profile);
    Ok(())
}

/// Says once which of the user's own files the service didn't copy, one name a line.
fn show_left_behind(names: &str, profile: &Path) {
    use opencode_feature_updater::dialog::{Kind, alert, confirm};
    if names.is_empty() {
        return;
    }
    let names = names.lines().collect::<Vec<_>>().join(", ");
    let message = format!("Not copied to the new installation: {names}. A settings file is never copied, because it can contain keys. You can copy what you need from the old folder.");
    if !confirm("Your files", &message, "Show old folder", "Continue") {
        return;
    }
    if let Err(error) = crate::view::location_card::reveal(&profile.join("config/opencode").to_string_lossy()) {
        alert(Kind::Error, "The folder can't be opened", &error);
    }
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
