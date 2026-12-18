//! Only the hidden last window owns a tray icon. Releasing the slot removes it.

use opencode_i18n::t;
use opencode_kernel::Slot;
use rune::{AppHandle, Tray, TrayError, TrayEvent, TrayIcon, TrayItem, TraySpec};

use crate::App;

pub(super) static ICON: Slot<Tray> = Slot::new();

pub(super) fn create(app: AppHandle<App>) -> Result<Tray, TrayError> {
    let product = crate::launch::product();
    let png: &[u8] = include_bytes!("../../../assets/opendiligence/linux/32.png");
    let spec = TraySpec::new(product.id(), product.name(), TrayIcon::from_png(png)?)
        .tooltip(product.name())
        .menu(vec![
            TrayItem::action("open", t!("common.open")),
            TrayItem::Separator,
            TrayItem::action("quit", t!("desktop.backgroundNotice.quit")),
        ]);
    Tray::new(spec, move |event| match event {
        TrayEvent::Activate { .. } => app.open(),
        TrayEvent::Menu(id) if id == "open" => app.open(),
        TrayEvent::Menu(id) if id == "quit" => app.update(|s, tx| {
            if crate::background_notice::holds_quit(s, tx) {
                s.reveal();
            } else {
                tx.quit();
            }
        }),
        _ => {}
    })
}
