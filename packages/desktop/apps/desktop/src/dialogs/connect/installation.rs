//! The local Core server owns authorization. Only its installation's catalog can
//! open the workspace. Drafts and queued prompts are already isolated at storage open.

use opencode_i18n::t;
use opencode_kit::integration::{InstallationState, Integration, MethodKind};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, Tx};
use rune_kit::ButtonVariant;

use super::ConnectHost;
use crate::{App, launch, servers::runtime, view::server_unavailable};

pub(super) fn connection(s: &App) -> Option<(&Integration, &InstallationState)> {
    if !runtime::is_local_sidecar(runtime::active(s)) {
        return None;
    }
    let id = crate::dirs::installation_id()?;
    let provider = s.integrations(None)?.first()?;
    let installation = provider.installation.as_ref()?;
    (installation.id == id).then_some((provider, &installation.state))
}

pub(crate) fn applies(s: &App) -> bool {
    cfg!(not(target_arch = "wasm32")) && s.live() && s.fixture_run.stage.is_none()
}

pub(crate) fn required(s: &App) -> bool {
    applies(s) && !matches!(connection(s), Some((_, InstallationState::Locked { .. })))
}

pub(crate) fn view(s: &App, p: &Pal) -> El {
    let (title, description, action, provider) = match connection(s) {
        Some((_, InstallationState::Setup { .. })) => (
            "Choose your connection",
            "Connect before opening a project. You can switch models in a chat. Changing the provider, deployment or login requires reinstalling OpenDiligence.".to_owned(),
            t!("common.connect"),
            None,
        ),
        Some((i, InstallationState::Unavailable { base_url, .. }))
            if i.id != "cohere-north" && i.methods.iter().any(|m| m.kind == MethodKind::Key) => (
            "Replace API key",
            format!("{} · {base_url}\nEnter a new API key for this provider.", i.name),
            "Replace API key",
            Some(i.id.clone()),
        ),
        Some((i, InstallationState::Unavailable { base_url, message })) => (
            "Restore your connection",
            format!("{} · {base_url}\n{}", i.name, message.as_deref().unwrap_or("Sign in with the original credential. A different login requires a reinstall.")),
            t!("session.error.signedOut.signIn"),
            Some(i.id.clone()),
        ),
        _ if crate::dirs::installation_id().is_some() && s.integrations(None).is_none() && runtime::active(s).is_sidecar() => (
            "Checking your connection",
            "Waiting for the local service. Retry if the connection does not load.".to_owned(),
            t!("common.retry"),
            None,
        ),
        _ => (
            "Connection unavailable",
            "OpenDiligence needs the local service and its original installation settings. Restore the settings and restart, or reinstall to set up a new connection.".to_owned(),
            t!("common.retry"),
            None,
        ),
    };
    let action = button(action, ButtonVariant::Neutral)
        .disabled(launch::waiting(s) || launch::checking(s))
        .on_press(move |s: &mut App, tx: &mut Tx| match connection(s) {
            Some(_) => s.open_connect(provider.as_deref(), true, tx),
            None if launch::offline(s) => launch::retry(s, tx),
            None if s.server_connected() && runtime::is_local_sidecar(runtime::active(s)) => s.sync_catalogs(None),
            None => {}
        }).build(&kit(p)).key("installation-action");
    let heading = server_unavailable::heading(p, title.to_owned(), description);
    server_unavailable::frame("installation", vec![heading])
        .h_full().fill(p.bg_base).role("main").label(title)
        .children(crate::dirs::installation_id().map(|_| action))
}
