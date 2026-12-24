//! OpenCode (Rune)'s per-channel Windows install identity and mapping to
//! `rune_update::win_install::ProductSpec`.

#![forbid(unsafe_code)]

#[cfg(feature = "runtime")]
use rune_update::win_install::ProductSpec;


/// The app's executable in the install root.
pub const EXE: &str = "opencode-desktop.exe";
/// The app's packaged library beside [`EXE`] (`apps/desktop-thin` + `apps/desktop-library`).
pub const DLL: &str = "opencode-desktop.dll";
/// Display publisher name shown in Apps & features and PE `CompanyName`.
pub const PUBLISHER: &str = "OpenDiligence";
pub const HOMEPAGE: &str = "https://github.com/Windrvnner-OSS/opendiligence";
pub const OPENCODE_SCHEME: &str = "";
pub const STABLE_ID: &str = "app.opendiligence.desktop";
pub const DEV_ID: &str = "app.opendiligence.desktop.dev";
pub const LOCAL_ID: &str = "app.opendiligence.desktop.local";
pub(crate) const FAMILY: &str = STABLE_ID;
#[cfg(all(windows, feature = "runtime"))]
pub(crate) const LEGACY_RUNE_ID: &str = "app.opendiligence.desktop.legacy";

/// The release channel `channel` names when it is an app of its own beside dev's: `stable` or
/// `beta` (`electron-builder.config.ts`).
pub fn side_by_side(channel: Option<&str>) -> Option<&'static str> {
    match channel {
        Some("stable") => Some("stable"),
        Some("beta") => Some("beta"),
        _ => None,
    }
}

/// The name a build of `channel` shows when its title isn't set.
pub fn default_name(_channel: Option<&str>) -> &'static str {
    "OpenDiligence"
}

/// One build's identity: its name, its AppUserModelID and its own URL scheme.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Product {
    name: String,
    folder: String,
    id: String,
    linux_id: String,
    scheme: String,
    version: String,
}

impl Product {
    /// The build's identity from its compile-time environment.
    pub fn from_build(
        _title: Option<&str>,
        _bundle_id: Option<&str>,
        _channel: Option<&str>,
        _scheme: Option<&str>,
        version: &str,
    ) -> Product {
        Product {
            name: default_name(None).to_owned(),
            folder: STABLE_ID.to_owned(),
            id: STABLE_ID.to_owned(),
            linux_id: STABLE_ID.to_owned(),
            scheme: String::new(),
            version: version.to_owned(),
        }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn linux_id(&self) -> &str {
        &self.linux_id
    }

    pub fn scheme(&self) -> &str {
        &self.scheme
    }

    pub fn family(&self) -> &str {
        FAMILY
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn with_id(mut self, id: impl Into<String>) -> Product {
        let id = id.into();
        self.linux_id = id.clone();
        self.id = id;
        self
    }

    #[cfg(feature = "runtime")]
    pub fn toast_activator(&self) -> String {
        self.to_spec().toast_activator()
    }

    pub fn folder(&self) -> String {
        self.folder.clone()
    }

    /// Converts this OpenCode channel identity into a generic `rune_update::win_install::ProductSpec`.
    #[cfg(feature = "runtime")]
    pub fn to_spec(&self) -> ProductSpec {
        let build_channel = option_env!("OPENCODE_RUNE_BUILD_CHANNEL")
            .filter(|s| !s.is_empty())
            .unwrap_or("local");
        let feed_channel = if build_channel == "stable" {
            "stable"
        } else {
            "dev"
        };
        #[cfg(windows)]
        let protected_data_dirs = {
            let mut dirs = Vec::new();
            if let Some(roaming) = rune_update::win_install::folders::roaming_app_data() {
                dirs.push(roaming.join(STABLE_ID));
                dirs.push(roaming.join(DEV_ID));
            }
            if let Some(env_roaming) = std::env::var_os("APPDATA")
                .map(std::path::PathBuf::from)
                .filter(|p| p.is_absolute())
            {
                dirs.push(env_roaming.join(STABLE_ID));
                dirs.push(env_roaming.join(DEV_ID));
            }
            dirs
        };
        #[cfg(not(windows))]
        let protected_data_dirs = Vec::new();
        let mut spec = ProductSpec::new(&self.name, &self.id, EXE, &self.version)
            .with_folder(&self.folder)
            .with_family(STABLE_ID, Vec::new())
            .with_scheme(&self.scheme)
            .with_companion_dll(DLL)
            .with_app_artifact("opencode", "desktop")
            .with_channels(build_channel, feed_channel)
            .with_publisher(PUBLISHER)
            .with_homepage(HOMEPAGE)
            .with_accepted_artifacts(vec!["desktop-rune".to_owned(), "desktop".to_owned()])
            .with_protected_data_dirs(protected_data_dirs);
        if self.id == LOCAL_ID {
            spec = spec.with_shortcut_basename(format!("{} (Local)", self.name));
        }
        spec
    }
}
