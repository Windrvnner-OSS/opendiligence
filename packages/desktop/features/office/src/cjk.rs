//! Open the pinned local faces on the very first preview. Never fetch fonts for a document.
use std::path::PathBuf;

#[cfg(not(target_arch = "wasm32"))]
pub fn pack_dir() -> Option<PathBuf> {
    use office_protocol::cjk::{FILES, VERSION};
    use sha2::{Digest, Sha256};
    // Read once: the files only change when the app is installed again. A damaged font would
    // otherwise leave text out, although the computer's own fonts could show it.
    static PACK: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    PACK.get_or_init(|| {
        let dir = net_trust::sidecar::bundled_resources()?.join("fonts").join(VERSION);
        FILES.iter().all(|(name, _, sha)| std::fs::read(dir.join(name)).is_ok_and(|bytes| format!("{:x}", Sha256::digest(&bytes)) == *sha))
            .then_some(dir)
    }).clone()
}

#[cfg(target_arch = "wasm32")]
pub fn pack_dir() -> Option<PathBuf> { None }
