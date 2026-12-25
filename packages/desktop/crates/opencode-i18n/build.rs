use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::fmt::Write as _;
use std::io;
use std::path::{Path, PathBuf};

fn fnv1a_128(bytes: &[u8]) -> (u64, u64) {
    const OFFSET_BASIS: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    const PRIME: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013b;
    let mut hash = OFFSET_BASIS;
    for &byte in bytes {
        hash ^= u128::from(byte);
        hash = hash.wrapping_mul(PRIME);
    }
    ((hash >> 64) as u64, hash as u64)
}

// Only product-owned messages change. Provider names, model catalogs,
// attribution and license text keep their original translations.
fn product_locales(out: &Path) -> io::Result<PathBuf> {
    println!("cargo:rerun-if-changed=locales");
    let root = out.join("product-locales");
    std::fs::create_dir_all(&root)?;
    std::fs::copy("locales/locales.json", root.join("locales.json"))?;
    for group in ["official", "rune", "fill", "intl"] {
        let dir = root.join(group);
        std::fs::create_dir_all(&dir)?;
        for file in std::fs::read_dir(Path::new("locales").join(group))? {
            let file = file?;
            let input = std::fs::read_to_string(file.path())?;
            let mut catalog = String::with_capacity(input.len());
            for line in input.split_inclusive('\n') {
                let key = line.split('"').nth(1).unwrap_or("");
                if key == "settings.about.description" {
                    catalog.push_str("  \"settings.about.description\": \"OpenDiligence\",\n");
                } else if key == "settings.general.row.showCustomAgents.description" {
                    // Some languages translate the agent's name, which the app always shows in English.
                    if line.contains("Build") {
                        catalog.push_str(&line.replace("Build", "Analyze"));
                    } else {
                        catalog.push_str("  \"settings.general.row.showCustomAgents.description\": \"Switch between agents in the composer. When hidden, defaults to Analyze agent.\",\n");
                    }
                } else if ["desktop.backgroundNotice.detail", "settings.general.row.keepServiceRunning.description"].contains(&key) {
                    // The installed app has no terminals or command line.
                    catalog.push_str(&line.replace("sessions, terminals and", "sessions and")
                        .replace("OpenCode, including for the CLI, when", "OpenDiligence when").replace("OpenCode", "OpenDiligence"));
                } else if ["command.provider.connect", "command.provider.connect.description"].contains(&key) {
                    // Another provider means a reinstall.
                    catalog.push_str(&line.replace("Connect an integration", "Provider connection")
                        .replace("Sign in to OpenCode or connect another model provider", "See or repair your provider connection")
                        .replace("OpenCode", "OpenDiligence"));
                } else if ["dialog.provider.description", "provider.connect.apiKey.description",
                    "provider.connect.oauth.paste.description", "provider.connect.chatgptWelcome.description",
                    "provider.connect.chatgptUsageLimit.request", "desktop.", "rune.crash.", "rune.browser.", "rune.files.", "rune.home.",
                    "rune.renderer.", "rune.sidecar.", "rune.send", "settings.general.", "settings.secrets.",
                    "plugin.browser.", "session.error.", "settings.about.notices.", "ui.secret.",
                    "command.provider.connect.", "deepLink.", "dialog.mcp.", "error.chain.mcpFailed", "error.page.report.", "plugin.details.",
                    "plugin.terminal.", "plugin.updater.", "project.settings.", "rune.composer.", "rune.office.", "rune.plugins.", "rune.settings.",
                    "rune.stop.", "rune.storage.", "rune.tips.", "rune.web.", "settings.workspaces.", "tips.browse.", "voice.assistant"]
                    .iter().any(|prefix| key.starts_with(prefix))
                    // The seed messages are about the separate OpenCode Desktop app. The prompts name OpenCode's config for the agent.
                    && key != "desktop.menu.documentation" && !key.starts_with("rune.storage.seed") && !key.ends_with(".prompt") {
                    let (name, value) = line.split_once(':').unwrap_or((line, ""));
                    catalog.push_str(name);
                    catalog.push(':');
                    catalog.push_str(&value.replace("OpenCode Desktop", "OpenDiligence").replace("OpenCode", "OpenDiligence"));
                } else {
                    catalog.push_str(line);
                }
            }
            std::fs::write(dir.join(file.file_name()), catalog)?;
        }
    }
    Ok(root)
}

fn main() -> io::Result<()> {
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap_or_default());
    let locales = product_locales(&out)?;
    println!("cargo:rustc-check-cfg=cfg(bundle_assets)");
    println!("cargo:rerun-if-env-changed=OPENCODE_RUNE_BUNDLE_ASSETS");
    println!("cargo:rerun-if-env-changed=OPENCODE_RUNE_BUNDLE_I18N");
    let bundle_assets = std::env::var_os("OPENCODE_RUNE_BUNDLE_ASSETS").is_some_and(|v| v == "1");
    let bundle_i18n = std::env::var_os("OPENCODE_RUNE_BUNDLE_I18N").is_some_and(|v| v == "1");
    let target_os = std::env::var_os("CARGO_CFG_TARGET_OS");
    let is_macos_or_windows = target_os.as_deref().is_some_and(|os| os == "macos" || os == "windows");
    let is_linux = target_os.as_deref().is_some_and(|os| os == "linux");
    let is_wasm = std::env::var_os("CARGO_CFG_TARGET_ARCH").is_some_and(|arch| arch == "wasm32");
    // Linux packaged builds (`apps/desktop/scripts/package-linux.sh`) stage only the executable,
    // so `OPENCODE_RUNE_BUNDLE_ASSETS=1` stays macOS/Windows-only while `OPENCODE_RUNE_BUNDLE_I18N=1`
    // enables externalized locales across macOS, Windows, and Linux dev builds.
    let bundled = !is_wasm
        && ((bundle_assets && is_macos_or_windows)
            || (bundle_i18n && (is_macos_or_windows || is_linux)));
    if !bundled {
        return rune_i18n::codegen::generate(&locales, &out);
    }
    // Packaged macOS (`apps/desktop/scripts/build-app.sh`) and Windows
    // (`apps/installer/scripts/package.ps1`) builds (`OPENCODE_RUNE_BUNDLE_ASSETS=1`), as well as
    // fast local dev loops (`scripts/dev-fast.{sh,ps1}`, `OPENCODE_RUNE_BUNDLE_I18N=1`) on
    // Windows, macOS, and Linux, keep English embedded in the binary and ship every other language
    // as `<id>.txt` and `<id>.spans` (`src/bundle.rs`): on macOS XProtect reads every byte of a
    // new exe before launch, on Windows it trims ~8 MiB of unused `.rdata` from
    // `opencode-desktop.dll`, and in `dev-fast` it strips ~8 MiB of static locale `.rodata` from
    // every relink without enabling `apps/desktop`'s macOS font-bundle `cfg(bundle_assets)`. The
    // files go beside the binary (`target/[<triple>/]<profile>/i18n`), where both the packaging
    // scripts and local `cargo run` launches pick them up.
    println!("cargo:rustc-cfg=bundle_assets");
    let generated = out.join("i18n");
    // Clear previous outputs first so dropped or renamed locales do not linger across rebuilds.
    std::fs::remove_dir_all(&generated).ok();
    rune_i18n::codegen::generate_later(&locales, &out)?;

    // In dev-only `OPENCODE_RUNE_BUNDLE_I18N=1` builds (never in `OPENCODE_RUNE_BUNDLE_ASSETS=1`
    // packaged builds), expose `OUT_DIR/i18n` so binaries built with a split Cargo `build.build-dir`
    // still find all externalized locales at runtime.
    let dev_i18n_only = bundle_i18n && !bundle_assets;
    if dev_i18n_only && let Some(dir) = generated.to_str() {
        println!("cargo:rustc-env=OPENCODE_I18N_DEV_DIR={dir}");
    }

    let beside = match out.ancestors().nth(3) {
        Some(profile) => {
            let dir = profile.join("i18n");
            std::fs::create_dir_all(&dir)?;
            Some(dir)
        }
        None if dev_i18n_only => None,
        None => {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("could not derive target profile directory from OUT_DIR={}", out.display()),
            ));
        }
    };

    let mut locales: BTreeMap<String, (Option<PathBuf>, Option<PathBuf>)> = BTreeMap::new();
    for entry in std::fs::read_dir(&generated)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_str().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, format!("non-UTF-8 locale file {}", path.display()))
        })?;
        if let Some(id) = name_str.strip_suffix(".txt") {
            if id != "en" {
                locales.entry(id.to_owned()).or_default().0 = Some(path);
            }
        } else if let Some(id) = name_str.strip_suffix(".spans") {
            if id != "en" {
                locales.entry(id.to_owned()).or_default().1 = Some(path);
            }
        } else if name_str == "manifest.json" {
            // `rune_i18n::codegen::generate_later` emits `manifest.json` for manifest-driven
            // loaders; `opencode-i18n` builds its own `BUNDLE_MANIFEST` and Windows/macOS
            // packagers stage only `<id>.txt` and `<id>.spans`.
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unexpected file in generated i18n dir: {name_str}"),
            ));
        }
    }

    let mut written: HashSet<OsString> = HashSet::with_capacity(locales.len() * 2);
    let mut manifest = String::from(
        "type ManifestEntry = (&'static str, usize, u64, u64, usize, u64, u64);
         const BUNDLE_MANIFEST: &[ManifestEntry] = &[
",
    );
    for (id, (txt_path, spans_path)) in &locales {
        let txt_path = txt_path.as_ref().ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, format!("missing generated {id}.txt"))
        })?;
        let spans_path = spans_path.as_ref().ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, format!("missing generated {id}.spans"))
        })?;
        let txt = std::fs::read(txt_path)?;
        let spans = std::fs::read(spans_path)?;
        let (txt_h1, txt_h2) = fnv1a_128(&txt);
        let (spans_h1, spans_h2) = fnv1a_128(&spans);
        let txt_name = OsString::from(format!("{id}.txt"));
        let spans_name = OsString::from(format!("{id}.spans"));
        if let Some(beside) = &beside {
            std::fs::write(beside.join(&txt_name), &txt)?;
            std::fs::write(beside.join(&spans_name), &spans)?;
        }
        written.insert(txt_name);
        written.insert(spans_name);
        writeln!(
            manifest,
            "    ({id:?}, {}, 0x{txt_h1:016x}, 0x{txt_h2:016x}, {}, 0x{spans_h1:016x}, 0x{spans_h2:016x}),",
            txt.len(),
            spans.len(),
        )
        .ok();
    }
    manifest.push_str("];
");
    std::fs::write(out.join("bundle_manifest.rs"), manifest)?;

    if let Some(beside) = &beside {
        // Remove stale locale files left behind when a locale is dropped or renamed across builds.
        for entry in std::fs::read_dir(beside)? {
            let entry = entry?;
            if !written.contains(&entry.file_name()) {
                let path = entry.path();
                if path.is_dir() {
                    std::fs::remove_dir_all(path).ok();
                } else {
                    std::fs::remove_file(path).ok();
                }
            }
        }
    }
    Ok(())
}
