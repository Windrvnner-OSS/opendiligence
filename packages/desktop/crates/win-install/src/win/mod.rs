//! OpenCode (Rune) Windows install registration, legacy Rune adoption, and `opencode://`
//! hand-back layered over `rune_update::win_install`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rune_update::handoff::windows::PublishFailure;
pub use rune_update::tx::InstallLock;
use rune_update::tx::windows as tx_win;
use rune_update::win_install as ru;
use windows_registry::CURRENT_USER;

use crate::product::LEGACY_RUNE_ID;
use crate::{DEV_ID, DLL, EXE, LOCAL_ID, Product, STABLE_ID};

mod electron;
mod location;

pub use location::InstallLocation;
pub use ru::folders::{
    documents, downloads, local_app_data, profile, protected_folders, roaming_app_data,
};
use ru::scheme::same_path;
pub use ru::{
    Identity, LEGACY_READY_GRACE, RECEIPT, ReadyOwner, ReadySweepContext, StageReceipt,
    clear_stage_receipt, close_running, file_sha256, is_superseded_version, parse_ready_owner,
    process_gone, raw_command_line, read_stage_receipt, remove_dir, running_under,
    should_retire_legacy_staged, should_retire_ready, stage_receipt_path, strip_prefix_ci,
    write_stage_receipt,
};
pub use tx_win::is_dir_hold_error;

fn default_receipt_spec() -> ru::ProductSpec {
    Product::from_build(
        option_env!("OPENCODE_RUNE_WINDOW_TITLE"),
        option_env!("OPENCODE_RUNE_BUNDLE_ID"),
        option_env!("OPENCODE_RUNE_BUILD_CHANNEL"),
        option_env!("OPENCODE_RUNE_URL_SCHEME"),
        "",
    )
    .to_spec()
}

pub fn bundle_version(dir: &Path) -> Option<String> {
    ru::bundle_version(dir, EXE, Some(DLL))
}

/// Acquires the exclusive sibling install lock (`.{root_name}.install.lock`) shared with
/// `rune-update` so standalone setup swaps cannot race with an in-app update supervisor.
pub fn acquire_install_lock(root: &Path, blocking: bool) -> Result<InstallLock, String> {
    InstallLock::acquire(root, blocking).map_err(|e| e.to_string())
}

/// Replaces the contents of `root` in place from `staged` (evacuating the prior bundle to `old`)
/// when an external directory handle prevents renaming `root` itself.
///
/// Retries brief sharing/lock holds while `root` remains intact or cleanly rolled back, and runs
/// Win32 holder diagnostics once on final failure. Returns `Err((diagnostic, restored))` where
/// `restored` is `false` only when rollback could not restore `root` (meaning `old` must be kept).
pub fn replace_root_dir(
    root: &Path,
    staged: &Path,
    old: &Path,
    exe_name: &str,
    companion_dll: Option<&str>,
) -> Result<(), (String, bool)> {
    const RETRY_TRIES: usize = 20;
    let mut attempt = 0;
    loop {
        match tx_win::publish_inplace(root, staged, old, Some(exe_name), companion_dll) {
            Ok(()) => return Ok(()),
            Err((err, status)) => {
                let restored = !matches!(status, PublishFailure::Unrestored);
                attempt += 1;
                if restored && attempt < RETRY_TRIES && tx_win::is_dir_hold_error(&err.io) {
                    std::thread::sleep(Duration::from_millis(250));
                    continue;
                }
                let diag = tx_win::format_publish_error(
                    err.phase,
                    &err.path,
                    root,
                    exe_name,
                    companion_dll,
                    &err.io,
                );
                return Err((diag, restored));
            }
        }
    }
}

pub fn write_receipt(root: &Path) -> Result<(), String> {
    ru::write_receipt(&default_receipt_spec(), root)
}

pub fn has_receipt(root: &Path) -> bool {
    ru::has_receipt(&default_receipt_spec(), root)
}

pub fn installed_by_setup(root: &Path) -> bool {
    ru::installed_by_setup(&default_receipt_spec(), root)
}

pub fn default_root(p: &Product) -> Option<PathBuf> {
    ru::default_root(&p.to_spec())
}

pub fn other_installs(p: &Product) -> Vec<String> {
    let Ok(key) = CURRENT_USER.open(ru::UNINSTALL_KEY) else {
        return Vec::new();
    };
    let Ok(names) = key.keys() else {
        return Vec::new();
    };
    names
        .filter(|name| name != p.id() && in_opencode_family(name))
        .collect()
}

pub(super) fn in_opencode_family(name: &str) -> bool {
    name == STABLE_ID
        || name
            .strip_prefix("app.opendiligence.desktop.")
            .is_some_and(|rest| !rest.is_empty())
        || name
            .strip_prefix(LEGACY_RUNE_ID)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
}

pub(super) fn entry_at(root: &Path) -> bool {
    let Ok(key) = CURRENT_USER.open(ru::UNINSTALL_KEY) else {
        return false;
    };
    let Ok(names) = key.keys() else {
        return false;
    };
    names.filter(|name| in_opencode_family(name)).any(|name| {
        key.open(&name)
            .and_then(|entry| entry.get_string("InstallLocation"))
            .is_ok_and(|location| same_path(Path::new(&location), root))
    })
}

pub fn installed_root(p: &Product) -> Option<PathBuf> {
    ru::registry::entry_root(p.id())
}

pub fn registered_product_for_root(p: &Product, root: &Path) -> Option<Product> {
    if installed_root(p)
        .as_deref()
        .is_some_and(|r| same_path(r, root))
    {
        return Some(p.clone());
    }
    if p.id() == DEV_ID
        && ru::registry::entry_root(LEGACY_RUNE_ID)
            .as_deref()
            .is_some_and(|r| same_path(r, root))
    {
        return Some(legacy_rune_product(p.version()));
    }
    None
}

fn legacy_rune_product(version: &str) -> Product {
    Product::from_build(
        Some("OpenCode (Rune)"),
        Some(LEGACY_RUNE_ID),
        Some("dev"),
        Some("opencode-rune"),
        version,
    )
}

pub fn register(p: &Product, root: &Path, desktop_shortcut: bool) -> Result<Vec<String>, String> {
    ru::register(&p.to_spec(), root, desktop_shortcut)?;
    Ok(Vec::new())
}

enum RefreshOwner {
    RegisteredHere,
    AdoptLegacyRune,
    CoexistWithLegacyRune,
    Unregistered,
}

fn classify_refresh_owner(p: &Product, root: &Path) -> RefreshOwner {
    let dev_root = installed_root(p);
    if dev_root.as_deref().is_some_and(|r| same_path(r, root)) {
        return RefreshOwner::RegisteredHere;
    }
    if p.id() == DEV_ID
        && ru::registry::entry_root(LEGACY_RUNE_ID).is_some_and(|r| same_path(&r, root))
    {
        let other_live_rune_dev = dev_root
            .as_deref()
            .is_some_and(|r| r.is_absolute() && r.join(EXE).is_file());
        let live_electron_dev = electron::ChannelSpec::for_id(DEV_ID).is_some_and(|spec| {
            electron::find_electron_root(spec, default_root(p).as_deref(), None)
                .is_some_and(|r| !same_path(&r, root) || r.join(spec.exe).is_file())
        });
        return if other_live_rune_dev || live_electron_dev {
            RefreshOwner::CoexistWithLegacyRune
        } else {
            RefreshOwner::AdoptLegacyRune
        };
    }
    RefreshOwner::Unregistered
}

pub(super) fn retire_legacy_rune(p: &Product, root: &Path) -> Vec<String> {
    let mut done = Vec::new();
    let legacy = legacy_rune_product("");
    let exe = root.join(EXE);
    if exe.is_file()
        && let Some(dir) = ru::folders::taskbar_pins()
        && let Ok(entries) = std::fs::read_dir(&dir)
    {
        let clsid = p.toast_activator();
        let workdir = ru::folders::profile().unwrap_or_else(|| root.to_path_buf());
        for entry in entries.flatten() {
            let path = entry.path();
            if path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("lnk"))
                && ru::shortcut::target_of(&path).is_some_and(|t| same_path(&t, &exe))
                && let Err(e) = ru::shortcut::create(
                    &path,
                    &exe,
                    p.id(),
                    Some(clsid.as_str()),
                    p.name(),
                    &workdir,
                )
            {
                done.push(format!("legacy migration warning: {e}"));
            }
        }
    }
    done.extend(ru::unregister(&legacy.to_spec(), root));
    done
}

fn refresh_registered(p: &Product, root: &Path) -> Result<Vec<String>, String> {
    ru::refresh(&p.to_spec(), root)?;
    Ok(Vec::new())
}

pub fn refresh(p: &Product, root: &Path) -> Result<Vec<String>, String> {
    match classify_refresh_owner(p, root) {
        RefreshOwner::RegisteredHere => refresh_registered(p, root),
        RefreshOwner::AdoptLegacyRune => {
            let exe = root.join(EXE);
            let legacy = legacy_rune_product(p.version());
            let had_desktop_link = ru::folders::desktop()
                .map(|dir| dir.join(link_name(&legacy)))
                .is_some_and(|link| {
                    ru::shortcut::target_of(&link).is_some_and(|t| same_path(&t, &exe))
                });
            let mut done = register(p, root, had_desktop_link)?;
            done.extend(retire_legacy_rune(p, root));
            Ok(done)
        }
        RefreshOwner::CoexistWithLegacyRune => {
            refresh_registered(&legacy_rune_product(p.version()), root)
        }
        RefreshOwner::Unregistered => Ok(Vec::new()),
    }
}

pub fn settle_identity(p: &Product, root: &Path) -> Identity {
    ru::settle_identity(&p.to_spec(), root)
}

pub fn repair_scheme(_: &Product, _: &Path) -> Option<String> { None }

pub fn unregister(p: &Product, root: &Path) -> Vec<String> {
    ru::unregister(&p.to_spec(), root)
}

pub(super) fn link_name(p: &Product) -> String {
    if p.id() == LOCAL_ID {
        format!("{} (Local).lnk", p.name())
    } else {
        format!("{}.lnk", p.name())
    }
}
