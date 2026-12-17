//! The key step while the provider's model list is unavailable (`machine::Manual`): the offer to
//! type a model ID, the ID's field, what a test sends and where, and Test model. The key stays in
//! the dialog's entry editor and the ID in its field editor; the machine holds neither.

use opencode_kit::integration::{MODEL_TEST_NOTICE, ModelTest};
use opencode_ui::palette::{Pal, kit};
use rune::{El, Tx, col, text};
use rune_kit::{ButtonVariant, TextInput};

use super::{current, input, step_text};
use crate::machine::{self as conn, Event as Input, State as Conn};
use crate::ui::{self, BODY, LABEL};
use crate::ConnectHost;

/// What the key step adds while a model ID may be typed by hand.
pub(super) struct Parts {
    /// Under the key field, above the buttons.
    pub body: El,
    /// Before Continue: the offer, or Test model.
    pub action: El,
}

/// A model test is out: Continue and a second test wait for its answer.
pub(super) fn testing(c: &Conn) -> bool {
    matches!(c, Conn::Manual(.., conn::Manual::Testing(_)))
}

/// An edit to the key or the ID drops a test that is out and a result that was for the old text.
pub(super) fn edited(host: &mut dyn ConnectHost, tx: &mut Tx) {
    if matches!(current(host), Conn::Manual(.., conn::Manual::Testing(_) | conn::Manual::Ready(..))) {
        input(host, Input::ManualEdited, tx);
    }
}

fn open(host: &mut dyn ConnectHost, tx: &mut Tx) {
    input(host, Input::ManualOpened, tx);
    if let Some(o) = host.connect_mut().dialog_mut() {
        o.entry.focused = false;
        o.field.focused = true;
    }
}

/// One press is one test: the machine takes it only while no test is out and none has passed.
fn test(host: &mut dyn ConnectHost, tx: &mut Tx) {
    let Some(o) = host.connect().dialog() else { return };
    let event = Input::ModelTest { key: o.entry.text.clone(), model: o.field.text.clone() };
    input(host, event, tx);
}

/// `destination` is where the key goes when the dialog knows it; the server's refusal names it otherwise.
pub(super) fn parts<H: ConnectHost + 'static>(s: &H, p: &Pal, name: &str, destination: Option<&str>) -> Option<Parts> {
    let Conn::Manual(_, _, why, manual) = current(s) else { return None };
    let field = &s.connect().dialog()?.field;
    if *manual == conn::Manual::Offered {
        let body = text(why.to_string()).key("connect-entry-error").role("alert").font(BODY).color(p.danger).wrap().mt(-16.0);
        let action = ui::button("Enter model ID manually", ButtonVariant::Ghost)
            .on_press(|s: &mut H, tx: &mut Tx| open(s, tx))
            .build(&kit(p))
            .key("connect-manual-open");
        return Some(Parts { body, action });
    }
    let (id, outcome, failed) = match manual {
        conn::Manual::Testing(model) => (&**model, Some("Waiting for the model's reply.".to_owned()), false),
        conn::Manual::Ready(model, ModelTest::Listed) => {
            (&**model, Some("The model list is available again and offers this model ID. Nothing was sent. Continue to connect.".to_owned()), false)
        }
        conn::Manual::Ready(model, _) => (&**model, Some("The model replied. Continue to save this model ID and connect.".to_owned()), false),
        conn::Manual::Editing(Some(conn::EntryError::Required)) => (field.text.trim(), Some("Enter the key above and one model ID.".to_owned()), true),
        conn::Manual::Editing(Some(conn::EntryError::Rejected(message))) => (field.text.trim(), Some(message.to_string()), true),
        _ => (field.text.trim(), None, false),
    };
    let input = TextInput::new(field)
        .large()
        .width(None)
        .spellcheck(false)
        .label("Model ID")
        .placeholder("Enter the exact model ID")
        .selection_style(p.field_selection)
        .invalid(failed)
        .on_edit_opt(|s: &mut H| s.connect_mut().field_mut())
        .on_change(|s: &mut H, tx: &mut Tx| edited(s, tx))
        .on_submit(|s: &mut H, tx: &mut Tx| test(s, tx))
        .build(&kit(p))
        .key("connect-model");
    let sends = match destination {
        Some(to) => format!("Provider: {name}\nDestination: {to}\nModel ID: {id}"),
        None => format!("Provider: {name}\nModel ID: {id}"),
    };
    let body = col()
        .key("connect-manual")
        .w_full()
        .gap(8.0)
        .child(step_text(p, why.to_string()))
        .child(text("Model ID").font(LABEL).color(p.text))
        .child(input)
        .child(text(sends).key("connect-manual-target").font(BODY).color(p.text).wrap())
        .child(step_text(p, MODEL_TEST_NOTICE.to_owned()).key("connect-manual-notice"))
        .children(outcome.map(|words| {
            let line = text(words).key("connect-manual-result").font(BODY).wrap();
            if failed { line.role("alert").color(p.danger) } else { line.role("status").color(p.text) }
        }));
    let action = if testing(current(s)) {
        super::auth::wait_button(p, "Testing model")
    } else {
        ui::button("Test model", ButtonVariant::Ghost)
            .disabled(matches!(manual, conn::Manual::Ready(..)))
            .on_press(|s: &mut H, tx: &mut Tx| test(s, tx))
            .build(&kit(p))
            .key("connect-test-model")
    };
    Some(Parts { body, action })
}
