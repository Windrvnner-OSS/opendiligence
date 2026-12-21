use rune::Tx;

use super::{Answer, Event};
use crate::ConnectHost;
use crate::machine::{NorthPhase, State};

pub(super) fn poll(host: &mut dyn ConnectHost, session: u32, attempt: u32, tx: &mut Tx) {
    let Some(State::NorthBrowser(selected, _, phase)) = host
        .connect()
        .dialog()
        .filter(|open| open.dialog.session == session)
        .and_then(|open| open.dialog.provider.as_ref())
        .filter(|provider| provider.id == "cohere-north")
        .and_then(|provider| provider.step.connect())
    else { return };
    if selected.attempt != attempt || !selected.north_browser() {
        return;
    }
    // Before explicit confirmation, the timer only expires an abandoned sign-in.
    let result = match phase {
        NorthPhase::SigningIn(_) => Ok(None),
        NorthPhase::Confirming(_) => match selected.north_deployment().map(str::to_owned) {
            Some(base_url) => host.north_browser_cookie(&base_url),
            None => Err("North deployment URL is missing.".into()),
        },
    };
    crate::connect_event(host, Event::Input(Answer::NorthBrowserPoll { attempt, result }), tx);
}
