use rune::Tx;

use super::{Answer, Event};
use crate::ConnectHost;
use crate::machine::State;

pub(super) fn poll(host: &mut dyn ConnectHost, session: u32, attempt: u32, tx: &mut Tx) {
    let Some(State::NorthBrowser(selected, ..)) = host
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
    crate::connect_event(host, Event::Input(Answer::NorthBrowserTick { attempt }), tx);
}
