// OpenDiligence publishes the public beta after its numbered release candidates.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Stage {
    Rc(u32),
    Beta,
    Stable,
}

pub(super) type Version = ([u32; 3], Stage);

pub(super) fn version(number: &str) -> Option<Version> {
    let (number, stage) = match number.split_once('-') {
        None => (number, Stage::Stable),
        Some((base, "beta")) => (base, Stage::Beta),
        Some((base, suffix)) => {
            let rc = suffix.strip_prefix("rc.")?;
            if !rc.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (base, Stage::Rc(rc.parse().ok()?))
        }
    };
    let (major, rest) = number.split_once('.')?;
    let (minor, patch) = rest.split_once('.')?;
    if !number.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    Some((
        [
            major.parse().ok()?,
            minor.parse().ok()?,
            patch.parse().ok()?,
        ],
        stage,
    ))
}
