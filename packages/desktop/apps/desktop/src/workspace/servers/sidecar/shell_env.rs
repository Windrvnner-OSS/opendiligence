//! Pass only OS paths, localization and desktop keyring access to the backend.
//! No login shell, saved service overrides, provider secrets or developer flags.
use std::collections::BTreeMap;

pub(super) fn service_env() -> BTreeMap<String, String> {
    [
        "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
        "ProgramData", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "PATH", "DISPLAY",
        "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_DATA_HOME",
    ].into_iter().filter_map(|key| Some((key.to_owned(), std::env::var(key).ok()?)))
        // The backend's Bun runtime uploads crash reports to bun.report by default on macOS and
        // Windows; DO_NOT_TRACK=1 turns that off (https://bun.com/docs/runtime/env).
        .chain([("DO_NOT_TRACK".to_owned(), "1".to_owned())])
        .collect()
}
