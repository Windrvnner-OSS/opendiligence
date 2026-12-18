//! Open the pinned local faces on the very first preview. Never fetch fonts for a document.
use std::path::PathBuf;

#[cfg(not(target_arch = "wasm32"))]
pub fn pack_dir() -> Option<PathBuf> {
    use office_protocol::cjk::{FILES, VERSION};
    let dir = net_trust::sidecar::bundled_resources()?.join("fonts").join(VERSION);
    FILES.iter().all(|(name, size, _)| std::fs::metadata(dir.join(name)).is_ok_and(|m| m.len() == *size))
        .then_some(dir)
}

#[cfg(target_arch = "wasm32")]
pub fn pack_dir() -> Option<PathBuf> { None }
