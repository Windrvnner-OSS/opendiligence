//! Settings › About. Product information and upstream credits are available offline.

pub mod notices;

use opencode_i18n::t;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{Cursor, El, Link, LinkPaint, TextStyle, Tx, col, row, text};

pub use self::notices::{NoticesState, close as close_notices, dialog as notices_dialog};

use crate::host::SettingsHost;

const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);

/// Every version of OpenDiligence, the newest first.
pub const RELEASES: &str = "https://github.com/Windrvnner-OSS/opendiligence/releases";

fn copy_version(host: &mut dyn SettingsHost, value: &str, tx: &mut Tx) {
    tx.copy(value.to_owned());
    host.mark_copied("settings-about-version", tx);
}

pub fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> El {
    let info = s.about_info();
    let version = if info.version.is_empty() { crate::build_version().to_owned() } else { info.version };
    let label = t!("settings.about.version", version = version);
    let copied = s.is_copied("settings-about-version");
    let copy = label.clone();
    let version_button = row()
        .key("settings-about-version")
        .role("button")
        .label(if copied { t!("common.copied") } else { t!("ui.message.copy") })
        .help(if copied { t!("common.copied") } else { t!("ui.message.copy") })
        .help_above()
        .help_open(copied)
        .h(24.0)
        .my(-2.0)
        .px(6.0)
        .mx(-6.0)
        .radius(4.0)
        .center_y()
        .cursor(Cursor::Pointer)
        .hover_group_focus()
        .hover(p.layer2)
        // The ring follows the hover fill, which reaches past the label (`settings.css`, opencode#65215).
        .focus_default(p)
        .on_press(move |s: &mut H, tx: &mut Tx| copy_version(s, &copy, tx))
        .child(text(label).font(BODY).color(p.muted).group_color(p.text));
    let link_hover = LinkPaint::new().color(p.text).underline(p.text);
    let notices_words = t!("settings.about.notices.title");
    let notices = text(notices_words)
        .key("settings-about-notices")
        .font(BODY)
        .color(p.muted)
        .link(Link::new(0..notices_words.len(), "notices").role("button").label(notices_words).hover(link_hover))
        .on_link(|s: &mut H, _: &str, tx: &mut Tx| notices::open(s, tx));
    let by_hand = t!("rune.settings.about.updates");
    let releases = t!("rune.update.release");
    let updates = text([by_hand, " ", releases].concat())
        .key("settings-about-updates")
        .font(BODY)
        .color(p.muted)
        .wrap()
        .align(rune::Align::Center)
        .link(Link::new(by_hand.len() + 1..by_hand.len() + 1 + releases.len(), RELEASES).role("link").label(releases).hover(link_hover))
        .on_link(|s: &mut H, url: &str, tx: &mut Tx| crate::open_external(s, url, tx));
    let lead = "Built on ";
    let name = "OpenCode";
    let by = " by Anomaly and its ";
    let authors = "contributors";
    let start = lead.len() + name.len() + by.len();
    let credit = text([lead, name, by, authors, "."].concat())
        .key("settings-about-credits")
        .font(BODY)
        .color(p.muted)
        .wrap()
        .align(rune::Align::Center)
        .link(Link::new(lead.len()..lead.len() + name.len(), "https://github.com/anomalyco/opencode").role("link").label(name).hover(link_hover))
        .link(Link::new(start..start + authors.len(), "https://github.com/anomalyco/opencode/graphs/contributors").role("link").label(authors).hover(link_hover))
        .on_link(|s: &mut H, url: &str, tx: &mut Tx| crate::open_external(s, url, tx));
    content(p, version_button, updates, credit, notices)
}

fn content(p: &Pal, version: El, updates: El, credit: El, notices: El) -> El {
    let line = |key: &'static str, words: &'static str| {
        text(words).key(key).font(BODY).color(p.muted).wrap().align(rune::Align::Center)
    };
    let intro = col()
        .key("settings-about-intro")
        .w_full()
        .items_center()
        .gap(12.0)
        .child(text("OpenDiligence").key("settings-about-wordmark").font(TextStyle::new(24.0, 560.0).lh(32.0)).color(p.text))
        .child(version)
        .child(updates)
        .child(line("description", t!("rune.settings.about.description")));
    let details = col()
        .key("settings-about-details")
        .w_full()
        .items_center()
        .gap(10.0)
        .child(credit)
        .child(line("license", t!("settings.about.license")))
        .child(text(["OpenCode ", t!("settings.about.copyright")].concat()).key("copyright").font(BODY).color(p.muted).wrap().align(rune::Align::Center))
        .child(line("trademark", t!("settings.about.trademark")))
        .child(line("typeset", t!("settings.about.typeset")))
        .child(notices);
    let content = col()
        .key("settings-about-content")
        .w_full()
        .max_w(560.0)
        .py(64.0)
        .gap(32.0)
        .items_center()
        .child(intro)
        .child(details);
    col().key("settings-about").w_full().px(24.0).items_center().child(content)
}

#[cfg(target_arch = "wasm32")]
pub fn poll(s: &mut dyn SettingsHost, tx: &mut Tx) -> bool {
    let changed = notices::poll(s);
    if changed {
        tx.instant();
    }
    changed
}
