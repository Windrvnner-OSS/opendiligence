//! `opencode-desktop --uninstall`: the installed app removes itself, as Apps & features asks
//! (`win_install` describes the install, `apps/installer` lays it out). The app is its own
//! uninstaller, as it is its own update helper, so an update never leaves a stale one behind.
//!
//! ```text
//! opencode-desktop.exe --uninstall [--quiet] [--delete-data] [--plan] [--log <file>]
//! %TEMP%\opencode-rune-uninstall-<pid>.exe --uninstall-cleanup --wait <pid> --root <install>
//!     [--log <file>]
//! ```
//!
//! Without `--quiet` it asks first, with the box that also deletes the user's data unticked. It
//! closes the copies running from the install, removes the shortcuts, the uninstall entry, the URL
//! schemes and the notification identity, then starts a temp copy. That copy waits for this process
//! to exit and deletes the install folder, the updater's files and folders beside it, then itself.
//! `--plan` prints what would go without changing the installation.
//!
//! Local data stays unless the box is ticked or `--delete-data` is given. Then the whole
//! `.opendiligence` folder goes first ([`delete_data`]). An update passes neither.
//!
//! The install folder must hold the app and be none of the user's own folders. The updater's
//! folders beside it are allow-listed by name.
// The confirmation is a Win32 task dialog; each block says what it relies on.
#![allow(unsafe_code)]

use std::fs::OpenOptions;
use std::io::Write as _;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETACHED_PROCESS: u32 = 0x0000_0008;
/// How long a running copy has to close on its own before it's ended.
const CLOSE_GRACE: Duration = Duration::from_secs(10);

/// Uninstalls and exits, when this run is the uninstaller.
pub fn run_if_asked() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let run: fn(&Args) -> i32 = match args.first().map(String::as_str) {
        Some("--uninstall") => uninstall,
        Some("--uninstall-cleanup") => cleanup,
        _ => return,
    };
    std::process::exit(run(&Args::parse(&args[1..])));
}

#[derive(Default)]
struct Args {
    quiet: bool,
    plan: bool,
    delete_data: bool,
    wait: u32,
    root: PathBuf,
    log: Option<PathBuf>,
}

impl Args {
    fn parse(args: &[String]) -> Args {
        let mut a = Args::default();
        let mut it = args.iter();
        while let Some(flag) = it.next() {
            match flag.as_str() {
                "--quiet" => a.quiet = true,
                "--plan" => a.plan = true,
                "--delete-data" => a.delete_data = true,
                "--wait" => a.wait = it.next().and_then(|p| p.parse().ok()).unwrap_or(0),
                "--root" => a.root = it.next().map(PathBuf::from).unwrap_or_default(),
                "--log" => a.log = it.next().map(PathBuf::from),
                _ => {}
            }
        }
        a
    }

    fn log(&self, line: &str) {
        eprintln!("{line}");
        let Some(path) = &self.log else { return };
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
            writeln!(f, "[uninstall pid {}] {line}", std::process::id()).ok();
        }
    }
}

fn uninstall(a: &Args) -> i32 {
    let built = crate::launch::product();
    let Some(root) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)) else { return 1 };
    let Some(p) = win_install::registered_product_for_root(&built, &root) else {
        let registered = win_install::installed_root(&built);
        a.log(&format!("{} isn't where {} is installed ({registered:?}); nothing removed", root.display(), built.name()));
        if !a.quiet {
            dialog::error(&built, &format!("This copy of {} wasn't installed by its setup, so there's nothing to uninstall here.", built.name()));
        }
        return 1;
    };
    // The uninstall entry is the user's to write: what it names must still be an install folder.
    if let Err(why) = check_root(&root) {
        a.log(&format!("{} can't be uninstalled from ({why}); nothing removed", root.display()));
        if !a.quiet {
            dialog::error(&p, &format!("{} can't be uninstalled from {}: {why}.", p.name(), root.display()));
        }
        return 1;
    }
    // Every build keeps its data in the same folder, so another installed one keeps it.
    let others = win_install::other_installs(&p);
    let data = if others.is_empty() { data_folder() } else { Err(format!("{} also uses it", others.join(", "))) };
    // `--plan`: what the cleanup would delete, one path a line, and nothing done.
    if a.plan {
        let plan = plan(&root);
        for path in plan.delete.iter().chain(&plan.files) {
            println!("delete {}", path.display());
        }
        match &data {
            Ok(Some(data)) if a.delete_data => println!("delete {}", data.display()),
            Err(why) if a.delete_data => println!("keep the app's data: {why}"),
            _ => {}
        }
        return 0;
    }
    let delete = if a.quiet {
        a.delete_data
    } else {
        match dialog::confirm(&p, !matches!(data, Ok(None)) && others.is_empty()) {
            Some(delete) => delete,
            None => return 2,
        }
    };
    a.log(&format!("uninstalling {} {} from {}", p.name(), p.version(), root.display()));
    if !win_install::close_running(&root, CLOSE_GRACE) {
        a.log("a running copy didn't close; nothing removed");
        if !a.quiet {
            dialog::error(&p, &format!("Close {} and try again.", p.name()));
        }
        return 1;
    }
    if delete && let Err(why) = data.and_then(|data| data.map_or(Ok(()), |data| delete_data(a, &data))) {
        a.log(&format!("couldn't delete the app's data: {why}; the app stays installed"));
        if !a.quiet {
            dialog::error(&p, &format!("Your data couldn't be deleted: {why}.\n\nTry again, or uninstall without deleting your data."));
        }
        return 1;
    }
    let started = rune::time::Instant::now();
    for line in win_install::unregister(&p, &root) {
        a.log(&line);
    }
    a.log(&format!("unregistered in {} µs", started.elapsed().as_micros()));
    match start_cleanup(&root, a.log.as_deref()) {
        Ok(pid) => a.log(&format!("cleanup (pid {pid}) removes the files once this process exits")),
        Err(e) => {
            a.log(&format!("couldn't start the cleanup: {e}"));
            return 1;
        }
    }
    0
}

/// The folder with all data of this and earlier installations, `.opendiligence` in the user's
/// profile (`packages/cli/src/backend.ts`), or none. The profile is the folder Windows names, so no
/// environment variable steers a delete. Refuses a junction or link, and a folder that holds
/// anything else than installations: that could be the user's own.
fn data_folder() -> Result<Option<PathBuf>, String> {
    let data = win_install::profile().ok_or("the user's folder isn't known")?.join(".opendiligence");
    if std::fs::symlink_metadata(&data).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
        return Ok(None);
    }
    for path in std::iter::once(Ok(data.clone())).chain(std::fs::read_dir(&data).map_err(|e| format!("{}: {e}", data.display()))?.map(|e| e.map(|e| e.path()))) {
        let path = path.map_err(|e| format!("{}: {e}", data.display()))?;
        if is_link(&path) {
            return Err(format!("{} is a junction or link", path.display()));
        }
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if path != data && !(if path.is_dir() { is_installation(&name) } else { name.starts_with("installation.json") }) {
            return Err(format!("{} isn't part of the app's data", path.display()));
        }
    }
    Ok(Some(data))
}

/// An installation's folder is named by its random ID (`parse_installation`).
fn is_installation(name: &str) -> bool {
    name.len() == 36
        && name.char_indices().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() })
}

/// Deletes the data folder, then the installation's record in the credential store. Windows refuses
/// to rename a folder while a file in it is open, so a copy that still runs keeps all its data
/// rather than half of it. A link inside goes without what it leads to (`remove_dir`).
fn delete_data(a: &Args, data: &Path) -> Result<(), String> {
    let gone = data.with_file_name(format!(".opendiligence.removed-{}", std::process::id()));
    std::fs::rename(data, &gone).map_err(|e| format!("{} is in use ({e})", data.display()))?;
    a.log(&format!("deleting the app's data, {}", data.display()));
    if let Err(why) = crate::servers::sidecar::reset() {
        a.log(&format!("the sign-in record stays: {why}"));
    }
    if win_install::remove_dir(&gone) {
        return Ok(());
    }
    Err(format!("some files are still in {}. Delete that folder yourself", gone.display()))
}

/// Copies this executable to the temp folder and starts it to delete the install, which a
/// running program can't do to its own folder.
fn start_cleanup(root: &Path, log: Option<&Path>) -> std::io::Result<u32> {
    let temp = std::env::temp_dir();
    let copy = temp.join(format!("opencode-rune-uninstall-{}.exe", std::process::id()));
    std::fs::copy(std::env::current_exe()?, &copy)?;
    // A packaged build's exe loads the app from the library that carries its own name
    // (`apps/desktop-thin`): the copy gets one too. A hard link where it can be one: the library
    // is the app's whole size, and a link of a loaded file can be removed with the install.
    if let Some(library) = library() {
        let beside = copy.with_extension("dll");
        std::fs::remove_file(&beside).ok();
        std::fs::hard_link(&library, &beside).or_else(|_| std::fs::copy(&library, &beside).map(drop))?;
    }
    let mut cmd = Command::new(&copy);
    cmd.arg("--uninstall-cleanup").arg("--wait").arg(std::process::id().to_string()).arg("--root").arg(root);
    if let Some(log) = log {
        cmd.arg("--log").arg(log);
    }
    Ok(cmd.current_dir(&temp).creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW).spawn()?.id())
}

fn cleanup(a: &Args) -> i32 {
    // Anyone can start this with any `--root`: it must be an install folder of the app.
    if let Err(why) = check_root(&a.root) {
        a.log(&format!("{} isn't an install folder ({why}); nothing removed", a.root.display()));
        return 2;
    }
    wait_for_exit(a.wait);
    let plan = plan(&a.root);
    let mut ok = true;
    for dir in &plan.delete {
        if !dir.exists() {
            continue;
        }
        let gone = win_install::remove_dir(dir);
        a.log(&format!("{} {}", if gone { "removed" } else { "couldn't remove" }, dir.display()));
        ok &= gone;
    }
    for file in &plan.files {
        std::fs::remove_file(file).ok();
    }
    a.log(if ok { "uninstalled" } else { "uninstalled; some files stay until they're free" });
    delete_self();
    i32::from(!ok)
}

/// What an uninstall deletes: folders, each removed whole, and single files.
struct Plan {
    delete: Vec<PathBuf>,
    files: Vec<PathBuf>,
}

fn plan(root: &Path) -> Plan {
    Plan {
        delete: std::iter::once(root.to_owned()).chain(updater_folders(root)).collect(),
        files: win_install::stage_receipt_path(root).filter(|p| p.exists() && !is_link(p)).into_iter().collect(),
    }
}

/// What follows `base` in `path`, compared without regard to case; none when it isn't inside.
/// Walks both paths' components once, folding each pair in place: no lowered copy of either.
fn inside(path: &Path, base: &Path) -> Option<PathBuf> {
    let mut rest = path.components();
    for b in base.components() {
        let p = rest.next()?;
        if !fold_eq(&p.as_os_str().to_string_lossy(), &b.as_os_str().to_string_lossy()) {
            return None;
        }
    }
    Some(rest.collect())
}

/// Refuses `root` unless it can be an install folder: absolute and below a drive's top, not one
/// of the user's own folders (nor holding one), not a junction or link, and holding the app.
fn check_root(root: &Path) -> Result<(), String> {
    if !root.is_absolute() || root.file_name().is_none() || root.parent().and_then(Path::parent).is_none() {
        return Err("a drive or a folder at a drive's top".into());
    }
    if win_install::protected_folders().iter().any(|k| inside(k, root).is_some()) {
        return Err("it is, or holds, one of the user's own folders".into());
    }
    if is_link(root) {
        return Err("it is a junction or link".into());
    }
    if !root.join(win_install::EXE).is_file() {
        return Err(format!("it has no {}", win_install::EXE));
    }
    Ok(())
}

/// A junction, a symbolic link or another reparse point.
fn is_link(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt as _;
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_attributes() & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

/// The updater's and the setup's folders beside the install (`updater::windows::beside`,
/// `apps/installer`): `.<name>.old-*`, `.staging-*`, `.ready-*`, `.setup-*` and `.staged`, and no
/// other sibling.
fn updater_folders(root: &Path) -> Vec<PathBuf> {
    let Some(name) = root.file_name().map(|n| n.to_string_lossy().into_owned()) else { return Vec::new() };
    let Some(parent) = root.parent() else { return Vec::new() };
    let ours = |file: &str| {
        file.strip_prefix(&format!(".{name}.")).is_some_and(|rest| rest == "staged" || ["old-", "staging-", "ready-", "setup-"].iter().any(|p| rest.starts_with(p)))
    };
    std::fs::read_dir(parent)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| ours(&e.file_name().to_string_lossy()) && !is_link(&e.path()))
        .map(|e| e.path())
        .collect()
}

/// The temp copy deletes itself, and its library, once it has exited. The paths reach `cmd.exe`
/// through the environment, read with delayed expansion after the line is parsed, so no
/// character in the temp folder's name can run a command.
fn delete_self() {
    let Ok(exe) = std::env::current_exe() else { return };
    let Some(system) = system_folder() else { return };
    Command::new(system.join("cmd.exe"))
        .args(["/d", "/v:on", "/c"])
        .raw_arg("ping -n 3 127.0.0.1 >nul & del /f /q \"!OPENCODE_UNINSTALL_SELF!\" & if defined OPENCODE_UNINSTALL_LIBRARY del /f /q \"!OPENCODE_UNINSTALL_LIBRARY!\"")
        .env("OPENCODE_UNINSTALL_SELF", &exe)
        .envs(library().map(|library| ("OPENCODE_UNINSTALL_LIBRARY", library)))
        .current_dir(&system)
        .creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW)
        .spawn()
        .ok();
}

/// The app's library, when a thin exe loaded the app from one (a packaged build:
/// `apps/desktop-thin`): the file of the image this code is in, unless that is the exe.
pub fn library() -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt as _;
    use windows_sys::Win32::System::LibraryLoader::GetModuleFileNameW;
    let mut name = [0u16; 1024];
    // SAFETY: the image's base is its module handle; the buffer is `name` with its length.
    let len = unsafe { GetModuleFileNameW(crate::launch::pe_module_base() as _, name.as_mut_ptr(), name.len() as u32) } as usize;
    if len == 0 || len >= name.len() {
        return None;
    }
    let path = PathBuf::from(std::ffi::OsString::from_wide(&name[..len]));
    (std::env::current_exe().ok()? != path).then_some(path)
}

/// `System32`, where Windows says it is.
fn system_folder() -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt as _;
    let mut buf = [0u16; 260];
    // SAFETY: writes at most `buf.len()` characters into `buf` and returns how many.
    let n = unsafe { windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    (n > 0 && n < buf.len()).then(|| PathBuf::from(std::ffi::OsString::from_wide(&buf[..n])))
}

fn wait_for_exit(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject};
    if pid == 0 {
        return;
    }
    // SAFETY: a wait-only handle, closed once; a process already gone answers null.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !handle.is_null() {
            WaitForSingleObject(handle, 30_000);
            CloseHandle(handle);
        }
    }
}

/// `a` and `b` are the same text without regard to case. ASCII folds in place; anything else
/// keeps `str::to_lowercase`'s Unicode comparison.
fn fold_eq(a: &str, b: &str) -> bool {
    if a.is_ascii() && b.is_ascii() { a.eq_ignore_ascii_case(b) } else { a.to_lowercase() == b.to_lowercase() }
}

mod dialog {
    use windows_sys::Win32::Foundation::S_OK;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Controls::{
        TASKDIALOG_BUTTON, TASKDIALOGCONFIG, TDCBF_CANCEL_BUTTON, TDCBF_CLOSE_BUTTON, TDF_ALLOW_DIALOG_CANCELLATION, TDF_POSITION_RELATIVE_TO_WINDOW,
        TD_ERROR_ICON, TaskDialogIndirect,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::IDCANCEL;
    use windows_sys::core::BOOL;

    use win_install::Product;

    const UNINSTALL: i32 = 100;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    /// Asks before uninstalling: Some(whether to delete the user's data), or None to keep it all.
    /// `has_data`: there is data, and no other build of the app uses it.
    pub fn confirm(p: &Product, has_data: bool) -> Option<bool> {
        let title = wide(&format!("Uninstall {}", p.name()));
        let instruction = wide(&format!("Uninstall {}?", p.name()));
        let content = wide(&format!(
            "This removes the app and its Start menu and desktop shortcuts. Your chats, settings and login stay on this computer{}.",
            if has_data { " unless you tick the box below" } else { "" },
        ));
        let verification = wide(
            "Also delete all my data: chats, saved document text, the app's own copies of Q&A logs, settings, login and your own instructions (AGENTS.md), including those of earlier installations. Deal folders and the Q&A logs in them stay.",
        );
        let label = wide("Uninstall");
        let buttons = [TASKDIALOG_BUTTON { nButtonID: UNINSTALL, pszButtonText: label.as_ptr() }];
        // SAFETY: the module handle of this executable, whose icon resource 1 the dialog shows.
        let instance = unsafe { GetModuleHandleW(std::ptr::null()) };
        // SAFETY: a zeroed config is the documented default for every field set below.
        let mut config: TASKDIALOGCONFIG = unsafe { std::mem::zeroed() };
        config.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
        config.hInstance = instance;
        config.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_POSITION_RELATIVE_TO_WINDOW;
        config.dwCommonButtons = TDCBF_CANCEL_BUTTON;
        config.pszWindowTitle = title.as_ptr();
        // MAKEINTRESOURCE(1): the exe's icon.
        config.Anonymous1.pszMainIcon = std::ptr::without_provenance(1);
        config.pszMainInstruction = instruction.as_ptr();
        config.pszContent = content.as_ptr();
        config.cButtons = buttons.len() as u32;
        config.pButtons = buttons.as_ptr();
        config.nDefaultButton = UNINSTALL;
        config.pszVerificationText = if has_data { verification.as_ptr() } else { std::ptr::null() };
        let (mut button, mut checked): (i32, BOOL) = (IDCANCEL, 0);
        // SAFETY: every string and the button array outlive the modal call, which writes the two out-values.
        let hr = unsafe { TaskDialogIndirect(&config, &mut button, std::ptr::null_mut(), &mut checked) };
        (hr == S_OK && button == UNINSTALL).then_some(checked != 0)
    }

    pub fn error(p: &Product, message: &str) {
        let title = wide(&format!("Uninstall {}", p.name()));
        let instruction = wide(&format!("Couldn't uninstall {}", p.name()));
        let content = wide(message);
        // SAFETY: as in `confirm`.
        let mut config: TASKDIALOGCONFIG = unsafe { std::mem::zeroed() };
        config.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
        config.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION;
        config.dwCommonButtons = TDCBF_CLOSE_BUTTON;
        config.pszWindowTitle = title.as_ptr();
        config.Anonymous1.pszMainIcon = TD_ERROR_ICON;
        config.pszMainInstruction = instruction.as_ptr();
        config.pszContent = content.as_ptr();
        // SAFETY: the strings outlive the modal call.
        unsafe { TaskDialogIndirect(&config, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) };
    }
}
