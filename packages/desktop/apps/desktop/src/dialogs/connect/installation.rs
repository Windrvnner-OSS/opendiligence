//! The local Core server owns authorization. Only its installation's catalog can
//! open the workspace. Drafts and queued prompts are already isolated at storage open.

use opencode_kit::integration::{InstallationState, Integration};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, Tx, col, text};
use rune_kit::ButtonVariant;

use crate::{App, servers::runtime};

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
        Some((_, InstallationState::Setup)) => (
            "Choose your connection",
            "Connect before opening a project. You can switch models in a chat. Changing the provider, deployment or login requires reinstalling OpenDiligence.".to_owned(),
            "Connect",
            None,
        ),
        Some((i, InstallationState::Unavailable { base_url, message })) => (
            "Restore your connection",
            format!("{} · {base_url}\n{}", i.name, message.as_deref().unwrap_or("Sign in with the original credential. A different login requires a reinstall.")),
            "Sign in again",
            Some(i.id.clone()),
        ),
        _ if crate::dirs::installation_id().is_some() && s.integrations(None).is_none() && runtime::is_local_sidecar(runtime::active(s)) => (
            "Checking your connection",
            "Waiting for the local service. Retry if the connection does not load.".to_owned(),
            "Retry",
            None,
        ),
        _ => (
            "Connection unavailable",
            "OpenDiligence needs the local service and its original installation settings. Restore the settings and restart, or reinstall to set up a new connection.".to_owned(),
            "Retry",
            None,
        ),
    };
    let action = button(action, ButtonVariant::Submit)
        .on_press(move |s: &mut App, tx: &mut Tx| match connection(s) {
            Some(_) => s.open_connect(provider.as_deref(), true, tx),
            None => s.sync_catalogs(None),
        }).build(&kit(p));
    col().key("installation").w_full().h_full().center().fill(p.bg_base)
        .child(col().w_full().max_w(420.0).padding(20.0).gap(12.0).radius(10.0)
            .fill(p.layer2).box_shadow(Pal::ring_out(p.ring))
            .child(text(title).font(crate::view::H2).color(p.text))
            .child(text(description).font(crate::view::UI).color(p.muted).wrap())
            .children(crate::dirs::installation_id().map(|_| action)))
}
