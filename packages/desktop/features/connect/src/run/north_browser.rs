use rune::Tx;

use super::{Answer, Event};
use crate::ConnectHost;

pub(super) fn poll(host: &mut dyn ConnectHost, session: u32, attempt: u32, tx: &mut Tx) {
    let base_url = host
        .connect()
        .dialog()
        .filter(|open| open.dialog.session == session)
        .and_then(|open| open.dialog.provider.as_ref())
        .filter(|provider| provider.id == "cohere-north")
        .and_then(|provider| provider.step.connect())
        .filter(|state| crate::machine::north_browser_waiting(state))
        .and_then(crate::machine::sel)
        .filter(|selected| selected.attempt == attempt && selected.north_browser())
        .and_then(|selected| selected.answer.as_ref())
        .and_then(|answer| answer.get("baseURL"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    if let Some(base_url) = base_url {
        let result = host.north_browser_cookie(&base_url);
        crate::connect_event(host, Event::Input(Answer::NorthBrowserPoll { attempt, result }), tx);
    }
}
