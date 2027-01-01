// From script/ run rustc --edition=2024 --test test-update-order.rs -o /tmp/test-update-order && /tmp/test-update-order
#[path = "../packages/desktop/apps/desktop/src/dialogs/settings/releases/order.rs"]
mod order;

#[test]
fn beta_follows_the_release_candidates_for_its_version() {
    let versions = [
        "0.1.3",
        "0.1.4-rc.2",
        "0.1.4-rc.10",
        "0.1.4-beta",
        "0.1.4",
        "0.1.5-rc.1",
    ];
    for [older, newer] in versions.array_windows() {
        assert!(
            order::version(older).unwrap() < order::version(newer).unwrap(),
            "{older} should precede {newer}"
        );
    }
}
