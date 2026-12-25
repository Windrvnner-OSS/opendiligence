//! One North sign-in in its own browser, from the token a past sign-in left to a new one.
//!
//! `step` is pure. `north.rs` owns the browser, runs the effects and hands back each answer; an
//! answer that never comes is a deadline here.

/// Presses the login page's single sign-on control. Its answer is whether it did.
pub(super) const PRESS_SSO: &str = include_str!("sso.js");
/// A function of whether this is the login page. Its answer is a number, and 0 is a page without a problem.
pub(super) const CHECK: &str = include_str!("check.js");

const UNAVAILABLE: &str = "The integrated browser stopped answering. Try again or paste a North API token instead.";
/// An answer that takes longer is lost, and asked for again.
const ANSWER: f64 = 10.0;
/// `sso.js` looks for up to 10 s on a page it hasn't seen.
const LOOK: f64 = 20.0;
/// How long a pressed control has to leave the login page.
const LEAVE: f64 = 5.0;
const READ_EVERY: f64 = 0.5;
const SAVE: f64 = 3.0;
const TRIES: u8 = 3;
const READS_LOST: u8 = 5;
/// A page that has sat still this long is waiting for the user.
const STILL: f64 = 8.0;
const PATIENCE: f64 = 30.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Place {
    Login,
    /// The deployment past its login page.
    North,
    /// The company's sign-in, or a page that isn't open yet.
    Elsewhere,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Seen {
    /// The engine is downloading or starting.
    Starting,
    Page { place: Place, loading: bool },
    Failed(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Press {
    Pressed,
    /// No control is clear, or the user started: the page is theirs.
    Left,
    /// The page went away before it answered.
    Lost,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Read {
    Token(String),
    Nothing,
    Lost,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Event {
    /// What the browser shows, on every poll: this also moves the clock.
    Seen(Seen),
    Cleared(bool),
    Pressed(Press),
    Read(Read),
}

/// Each asks once. Asking again replaces the earlier request, whose answer no longer counts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Effect {
    /// Deletes North's token from the browser and writes the rest of its cookies to disk.
    Clear,
    OpenLogin,
    PressSso,
    ReadToken,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) enum State {
    #[default]
    Starting,
    /// Until the old token is gone, a read could hand it over again.
    Clearing { tries: u8, until: f64 },
    SigningIn(SigningIn),
    /// The token is known; the company's sign-in is being saved for next time.
    Saving { token: String, until: f64 },
    Done(Result<String, String>),
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct SigningIn {
    sso: Sso,
    token: Token,
    place: Place,
    opened: f64,
    /// When the page last loaded or moved.
    moved: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Sso {
    /// For the login page to finish loading.
    Waiting { tries: u8 },
    Looking { tries: u8, until: f64 },
    Pressed { tries: u8, until: f64 },
    /// The page moved on, or is the user's.
    Over,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Token {
    Unread { from: f64, lost: u8 },
    Reading { until: f64, lost: u8 },
}

/// Whether the page waits for something only the user can do.
pub(super) fn needs_user(state: &State, now: f64) -> bool {
    let State::SigningIn(s) = state else { return false };
    let busy = s.place == Place::Login && s.sso != Sso::Over || matches!(s.token, Token::Reading { .. });
    now - s.opened >= PATIENCE || !busy && now - s.moved >= STILL
}

pub(super) fn step(state: State, now: f64, event: Event) -> (State, Vec<Effect>) {
    match (state, event) {
        (State::Done(result), _) => (State::Done(result), vec![]),
        (State::Saving { token, .. }, Event::Cleared(_) | Event::Seen(Seen::Failed(_))) => (State::Done(Ok(token)), vec![]),
        (State::Saving { token, until }, _) if now >= until => (State::Done(Ok(token)), vec![]),
        (state @ State::Saving { .. }, _) => (state, vec![]),
        (_, Event::Seen(Seen::Failed(why))) => fail(&why),
        (State::Starting, Event::Seen(Seen::Page { .. })) => clear(1, now),
        (State::Clearing { .. }, Event::Cleared(true)) => (
            State::SigningIn(SigningIn {
                sso: Sso::Waiting { tries: 0 },
                token: Token::Unread { from: now, lost: 0 },
                place: Place::Elsewhere,
                opened: now,
                moved: now,
            }),
            vec![Effect::OpenLogin],
        ),
        (State::Clearing { tries: TRIES, .. }, Event::Cleared(false)) => fail(UNAVAILABLE),
        (State::Clearing { tries, .. }, Event::Cleared(false)) => clear(tries + 1, now),
        (State::Clearing { tries, until }, _) if now >= until => match tries {
            TRIES => fail(UNAVAILABLE),
            _ => clear(tries + 1, now),
        },
        (State::SigningIn(s), event) => sign_in(s, now, event),
        (state, _) => (state, vec![]),
    }
}

fn fail(why: &str) -> (State, Vec<Effect>) {
    (State::Done(Err(why.to_owned())), vec![])
}

fn clear(tries: u8, now: f64) -> (State, Vec<Effect>) {
    (State::Clearing { tries, until: now + ANSWER }, vec![Effect::Clear])
}

fn sign_in(mut s: SigningIn, now: f64, event: Event) -> (State, Vec<Effect>) {
    match event {
        Event::Read(Read::Token(token)) => {
            return (State::Saving { token, until: now + SAVE }, vec![Effect::Clear]);
        }
        Event::Read(Read::Nothing) => s.token = Token::Unread { from: now + READ_EVERY, lost: 0 },
        Event::Read(Read::Lost) => s.token = lost(s.token, now + READ_EVERY),
        Event::Pressed(press) => {
            if let Sso::Looking { tries, .. } = s.sso {
                s.sso = match press {
                    Press::Pressed => Sso::Pressed { tries, until: now + LEAVE },
                    Press::Left => Sso::Over,
                    Press::Lost => again(tries),
                };
            }
        }
        Event::Seen(Seen::Page { place, loading }) => return look(s, now, place, loading),
        Event::Seen(_) => s.moved = now,
        Event::Cleared(_) => {}
    }
    (State::SigningIn(s), vec![])
}

fn look(mut s: SigningIn, now: f64, place: Place, loading: bool) -> (State, Vec<Effect>) {
    if loading || place != s.place {
        s.moved = now;
    }
    s.place = place;
    let mut effects = Vec::new();
    s.sso = match s.sso {
        Sso::Waiting { tries } if place == Place::Login && !loading => {
            effects.push(Effect::PressSso);
            Sso::Looking { tries: tries + 1, until: now + LOOK }
        }
        // A press can move the page on before it is answered, or lose its answer that way. A login page that
        // comes back after that is the user's: it can say why they were refused.
        Sso::Waiting { tries: 1.. } | Sso::Looking { .. } | Sso::Pressed { .. } if place != Place::Login => Sso::Over,
        Sso::Looking { tries, until } if now >= until => again(tries),
        // The page reloaded under the press, or wasn't listening yet.
        Sso::Pressed { tries, until } if now >= until && !loading => again(tries),
        sso => sso,
    };
    if matches!(s.token, Token::Reading { until, .. } if now >= until) {
        s.token = lost(s.token, now);
    }
    s.token = match s.token {
        Token::Unread { from, lost } if lost < READS_LOST && place == Place::North && now >= from => {
            effects.push(Effect::ReadToken);
            Token::Reading { until: now + ANSWER, lost }
        }
        token => token,
    };
    match s.token {
        Token::Unread { lost: READS_LOST, .. } => fail(UNAVAILABLE),
        _ => (State::SigningIn(s), effects),
    }
}

fn again(tries: u8) -> Sso {
    if tries < TRIES { Sso::Waiting { tries } } else { Sso::Over }
}

fn lost(token: Token, from: f64) -> Token {
    let (Token::Unread { lost, .. } | Token::Reading { lost, .. }) = token;
    Token::Unread { from, lost: lost + 1 }
}
