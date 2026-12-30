//! Deal citations are followed only on an explicit click. Even an already-visible
//! document must pass the current selection and location check before jumping.
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use opencode_kernel::Slot;
use opencode_kit::path;
use rune::Tx;

use super::{FilesHost, Link, links};
use crate::{App, status_toast};

#[derive(Debug, Clone)]
pub struct Source {
    session: String,
    file: String,
}

#[cfg(feature = "perf-monitor")]
impl Source {
    pub(crate) fn estimated_bytes(&self) -> usize {
        self.session.capacity() + self.file.capacity()
    }
}

enum Destination {
    Source,
    Lines(u32, u32),
    Page(u32),
    #[cfg(feature = "office")]
    Cell {
        sheet: String,
        address: String,
        cell: [u32; 2],
    },
    Invalid,
}

impl Destination {
    fn parse(file: &str, lines: Option<(u32, u32)>, heading: Option<&str>) -> Option<Self> {
        if let Some((start, end)) = lines {
            return Some(if start != 0 && end >= start && heading.is_none() {
                Self::Lines(start, end)
            } else {
                Self::Invalid
            });
        }
        let fragment = heading?;
        if opencode_feature_files::pdf::is_pdf(file) {
            let page = fragment
                .strip_prefix("page=")
                .filter(|n| n.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|n| n.parse().ok())
                .filter(|n| *n > 0);
            return Some(page.map_or(Self::Invalid, Self::Page));
        }
        if workbook(file) || binary_workbook(file) {
            #[cfg(feature = "office")]
            {
                let pair = fragment
                    .strip_prefix("sheet=")
                    .and_then(|s| s.rsplit_once("&cell="))
                    .or_else(|| fragment.rsplit_once('!'));
                if let Some((name, address)) = pair
                    && !address.contains([':', '!', '#'])
                    && let Some((sheet, cell)) =
                        opencode_feature_office::link_location(address, name)
                {
                    return Some(Self::Cell {
                        sheet,
                        cell,
                        address: address.replace('$', "").to_ascii_uppercase(),
                    });
                }
            }
            return Some(Self::Invalid);
        }
        if file.rsplit_once('.').is_some_and(|(_, ext)| {
            ["txt", "log", "json", "jsonl"]
                .iter()
                .any(|x| ext.eq_ignore_ascii_case(x))
        }) {
            return Some(Self::Invalid);
        }
        // Preserve ordinary Markdown #heading navigation.
        (fragment.starts_with("page=")
            || fragment.starts_with("sheet=")
            || fragment
                .strip_prefix('L')
                .is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit())))
        .then_some(Self::Invalid)
    }

    fn label(&self) -> Option<String> {
        match self {
            Self::Lines(_, end) => Some(format!("L{end}")),
            Self::Page(n) => Some(format!("Page {n}")),
            #[cfg(feature = "office")]
            Self::Cell { sheet, address, .. } => Some(format!("{sheet}!{address}")),
            Self::Invalid | Self::Source => None,
        }
    }
}

// Workbooks the Excel viewer opens.
fn workbook(file: &str) -> bool {
    has_extension(file, &["xlsx", "xlsm", "xltx", "xltm"])
}

// Core reads and checks cells of these too, but they have no in-app preview: a citation opens the file.
fn binary_workbook(file: &str) -> bool {
    has_extension(file, &["xls", "xlsb"])
}

fn has_extension(file: &str, extensions: &[&str]) -> bool {
    file.rsplit_once('.')
        .is_some_and(|(_, ext)| extensions.iter().any(|x| ext.eq_ignore_ascii_case(x)))
}

static NEXT: AtomicU64 = AtomicU64::new(1);
pub(super) static JUMP: Slot<Jump> = Slot::new();
/// Workbooks this window has open from a citation. A closed one goes when the next opens, and the
/// oldest past [`MAX_WORKBOOKS`]: its next citation reads the file once more.
#[cfg(feature = "office")]
pub(super) static WORKBOOKS: Slot<Vec<Workbook>> = Slot::new();

/// A workbook read right after its citation check saw it at `version`.
#[cfg(feature = "office")]
pub(super) struct Workbook {
    path: String,
    directory: String,
    version: Box<str>,
    doc: u64,
}

#[derive(Default)]
pub(super) enum Jump {
    #[default]
    Idle,
    Checking(u64),
    Lines {
        source: Source,
        range: (u32, u32),
    },
    Pdf {
        source: Source,
        page: u32,
    },
    #[cfg(feature = "office")]
    Workbook {
        ticket: u64,
        session: String,
        path: String,
        version: Option<Box<str>>,
        target: Option<(String, [u32; 2])>,
    },
}

enum Event<'a> {
    Check(Option<u64>),
    Checked {
        ticket: u64,
        source: &'a Source,
        root: &'a str,
        destination: Option<&'a Destination>,
        version: Option<&'a str>,
    },
    PdfLoaded(&'a str, &'a str),
    #[cfg(feature = "office")]
    WorkbookLoaded(u64),
}

/// Where a workbook's citation points, and the version its check saw.
#[cfg(feature = "office")]
#[derive(Default)]
pub(crate) struct Cited {
    pub(crate) target: Option<(String, [u32; 2])>,
    pub(crate) version: Option<Box<str>>,
}

enum Follow {
    Ignore,
    Apply,
    ClearLines(Source, (u32, u32)),
    Page(u32),
    #[cfg(feature = "office")]
    Cell(Cited),
}

// A second click supersedes the first, including any late reader replies.
fn step(state: &mut Jump, event: Event<'_>) -> Follow {
    match event {
        Event::Check(ticket) => {
            let next = ticket.map_or(Jump::Idle, Jump::Checking);
            if let Jump::Lines { source, range } = std::mem::replace(state, next) {
                return Follow::ClearLines(source, range);
            }
        }
        Event::Checked {
            ticket,
            source,
            root,
            destination,
            version,
        } => {
            if !matches!(state, Jump::Checking(n) if *n == ticket) {
                return Follow::Ignore;
            }
            #[cfg(not(feature = "office"))]
            let _ = (root, version);
            *state = match destination {
                Some(Destination::Lines(first, last)) => Jump::Lines {
                    source: source.clone(),
                    range: (*first, *last),
                },
                Some(Destination::Page(page)) => Jump::Pdf {
                    source: source.clone(),
                    page: *page,
                },
                #[cfg(feature = "office")]
                Some(dest) if workbook(&source.file) => {
                    let target = match dest {
                        Destination::Cell { sheet, cell, .. } => Some((sheet.clone(), *cell)),
                        _ => None,
                    };
                    Jump::Workbook {
                        ticket,
                        session: source.session.clone(),
                        path: path::absolute(root, &source.file),
                        version: version.map(Box::from),
                        target,
                    }
                }
                _ => Jump::Idle,
            };
            return Follow::Apply;
        }
        Event::PdfLoaded(sid, file) => {
            if let Jump::Pdf { source, page } = state
                && source.session == sid
                && source.file == file
            {
                let page = *page;
                *state = Jump::Idle;
                return Follow::Page(page);
            }
        }
        #[cfg(feature = "office")]
        Event::WorkbookLoaded(id) => {
            if let Jump::Workbook {
                ticket,
                version,
                target,
                ..
            } = state
                && id == *ticket
            {
                let cited = Cited {
                    target: target.take(),
                    version: version.take(),
                };
                *state = Jump::Idle;
                return Follow::Cell(cited);
            }
        }
    }
    Follow::Ignore
}

// File links clamp zero and reversed ranges, and discard the column in path:12:5.
// Only follow the original line or range, never a clamped substitute.
fn exact_lines(href: &str, start: u32, end: u32) -> bool {
    let suffix = if let Some((_, fragment)) = href.rsplit_once("#L") {
        fragment
    } else if let Some((path, suffix)) = href.rsplit_once(':') {
        if let Some((_, line)) = path.rsplit_once(':')
            && let Ok(line) = line.parse::<u32>()
        {
            return line == start && line == end && suffix.parse::<u32>().is_ok_and(|col| col > 0);
        }
        suffix
    } else {
        return false;
    };
    let (a, b) = suffix.split_once('-').unwrap_or((suffix, suffix));
    a.parse::<u32>() == Ok(start) && b.strip_prefix('L').unwrap_or(b).parse::<u32>() == Ok(end)
}

// Only lexical classification is needed here: never stat or reveal a source from a menu.
fn classify(app: &App, href: &str) -> Option<Result<(Source, Destination), ()>> {
    if !crate::dirs::installed() {
        return None;
    }
    let sid = app.active_session_id()?;
    let href = href
        .strip_prefix(opencode_ui::style::CODE_LINK)
        .unwrap_or(href)
        .trim();
    if browser_policy::is_raw_unc_href(href)
        || (browser_policy::is_file_scheme(href) && browser_policy::local_file_path(href).is_none())
    {
        return Some(Err(()));
    }
    let link = links::classify(href, "", &app.link_directory(sid), &app.home_directory());
    match link {
        // Core checks an outside path against documents sent in this chat before the viewer can open it.
        Link::Inside { path, lines, heading } | Link::Outside { path, lines, heading } => {
            let mut dest = Destination::parse(&path, lines, heading.as_deref())?;
            if let Some((start, end)) = lines
                && !exact_lines(href, start, end)
            {
                dest = Destination::Invalid;
            }
            Some(Ok((
                Source {
                    session: sid.to_owned(),
                    file: path,
                },
                dest,
            )))
        }
        Link::Machine { lines: Some(_), .. } | Link::Skill { lines: Some(_), .. } => Some(Err(())),
        _ => None,
    }
}

pub(super) fn is_citation(app: &App, href: &str) -> bool {
    classify(app, href).is_some()
}

pub(crate) fn click(app: &mut App, href: &str, _: &mut Tx) -> bool {
    match classify(app, href) {
        Some(Ok((source, dest))) => check(app, source, dest),
        Some(Err(())) => unavailable(app),
        None => return false,
    }
    true
}

pub(crate) fn open_source(app: &mut App, source: Source) {
    check(app, source, Destination::Source);
}

// Retire the last citation before checking the next one. A different selection belongs to the
// reader. A pending jump would otherwise put the old highlight back when the file finishes loading.
fn begin(app: &mut App, ticket: Option<u64>) {
    if let Follow::ClearLines(source, range) = step(app.kernel.slots.get_mut(&JUMP), Event::Check(ticket))
        && let Some(ws) = app.files_mut().sessions.get_mut(&source.session)
    {
        if ws.pending_jump.get(&source.file) == Some(&range) {
            ws.pending_jump.remove(&source.file);
        }
        if let Some(doc) = ws.docs.get_mut(&source.file)
            && doc.selection().is_some_and(|s| (s.start, s.end) == range)
        {
            doc.set_selection(None);
        }
    }
}

fn check(app: &mut App, source: Source, destination: Destination) {
    let Some(root) = app.session_directory(&source.session).map(str::to_owned) else {
        return unavailable(app);
    };
    if app.active_session_id() != Some(&source.session) || root.is_empty() || !app.live() {
        return unavailable(app);
    }
    let ticket = NEXT.fetch_add(1, Ordering::Relaxed);
    begin(app, Some(ticket));
    let mut route = format!(
        "/api/experimental/session/{}/citation?file={}",
        crate::switcher::encode(&source.session),
        crate::switcher::encode(&source.file)
    );
    if let Some(label) = destination.label() {
        route.push_str("&location=");
        route.push_str(&crate::switcher::encode(&label));
    }
    app.job(move |server| {
        // Checking a page or cell reads the document, which can take a while on a network share.
        let checked = server.get_within(&route, Duration::from_secs(120)).ok();
        Box::new(move |app: &mut App, tx: &mut Tx| {
            let active = app.active_session_id() == Some(&source.session)
                && app.session_directory(&source.session) == Some(&root);
            let checked = checked.as_ref().filter(|c| {
                c["directory"]
                    .as_str()
                    .is_some_and(|d| path::same(d, &root))
            });
            let status = checked.and_then(|c| c["status"].as_str());
            // Never select a hidden sheet or scroll to a neighboring visible cell.
            // Opening just the workbook requires its own click and access check.
            let visibility = checked.and_then(|c| c["visibility"].as_str());
            let version = checked.and_then(|c| c["version"].as_str());
            let valid = active
                && status == Some("available")
                && visibility.is_none()
                && !matches!(destination, Destination::Invalid);
            let event = Event::Checked {
                ticket,
                source: &source,
                root: &root,
                destination: valid.then_some(&destination),
                version,
            };
            if !matches!(step(app.kernel.slots.get_mut(&JUMP), event), Follow::Apply) || !active {
                return;
            }
            match status {
                Some("available") if valid => open(app, source, destination, version, tx),
                Some("stale" | "available") => {
                    let reason = match destination {
                        Destination::Lines(..) => "Cited lines missing",
                        Destination::Page(_) => "Cited page missing",
                        #[cfg(feature = "office")]
                        Destination::Cell { .. } => match visibility {
                            Some("hidden") => "Cited sheet, row or column is hidden",
                            Some(_) => "Cited sheet visibility is unknown",
                            None => "Sheet or cell missing",
                        },
                        _ => "Invalid citation location",
                    };
                    let entry = status_toast::Entry {
                        action: Some(status_toast::ToastAction::Custom(
                            status_toast::DesktopToastAction::OpenSource(source),
                        )),
                        ..status_toast::Entry::new(reason, None, false)
                    };
                    status_toast::show(app, entry, Some(status_toast::DURATION));
                }
                Some("unreadable") => status_toast::say(
                    app,
                    "Cited file can’t be read",
                    "It may be open in another program, damaged or on a drive that doesn’t answer.",
                ),
                _ => unavailable(app),
            }
        }) as crate::jobs::Apply
    });
}

fn unavailable(app: &mut App) {
    begin(app, None);
    status_toast::say(
        app,
        "Source unavailable",
        "Check the file and this deal’s current selection.",
    );
}

fn open(app: &mut App, source: Source, dest: Destination, version: Option<&str>, tx: &mut Tx) {
    let (sid, file) = (&source.session, &source.file);
    #[cfg(feature = "office")]
    if let Some(version) = version {
        follow_open_workbook(app, sid, version);
    }
    if !version.is_some_and(|v| app.files().shows_version(sid, file, v)) {
        // The last successful preview can predate the file on disk. Supersede old
        // reads and let Files seed the new read's highlight/scroll at the requested line.
        let files = app.files_mut();
        files.reads.clear(sid, file);
        if let Some(version) = version {
            files.reads.checked(sid, file, version);
        }
        if let Some(ws) = files.sessions.get_mut(sid) {
            ws.link_opens.remove(file);
            ws.pending_jump.remove(file);
            // Detach the old private renderer before replacing the URL. A late
            // navigation event for its revoked token isn't a user-clicked PDF link.
            if ws.invalidate_document(file) {
                app.close_pdf_preview(sid, file);
            }
        }
    }
    if let Destination::Lines(first, last) = dest {
        return app.open_workspace_file_source(sid, file, false, Some((first, last)), false, tx);
    }
    app.open_workspace_file_viewer(sid, file, false, None, false, tx);
    // A PDF being read takes the cited page when it loads. One that already shows moves there now.
    let files = app.files();
    if matches!(dest, Destination::Page(_))
        && !files.reads.running(sid, file)
        && let Some(bytes) = files
            .sessions
            .get(sid)
            .and_then(|ws| ws.pdfs.get(file)?.bytes.clone())
    {
        super::pdf::sync_preview(app, sid, file, bytes);
    }
}

/// The cited page to show once `file`'s PDF loads.
pub(super) fn take_page(app: &mut App, sid: &str, file: &str) -> Option<u32> {
    match step(app.kernel.slots.get_mut(&JUMP), Event::PdfLoaded(sid, file)) {
        Follow::Page(page) => Some(page),
        _ => None,
    }
}

#[cfg(feature = "office")]
pub(crate) fn workbook_request(app: &App, sid: &str, file: &str) -> Option<u64> {
    match app.kernel.slots.try_untracked(&JUMP)? {
        Jump::Workbook {
            ticket,
            session,
            path,
            ..
        } if session == sid && path::same(path, file) => Some(*ticket),
        _ => None,
    }
}

#[cfg(feature = "office")]
pub(crate) fn take_cell(app: &mut App, ticket: u64) -> Cited {
    match step(
        app.kernel.slots.get_mut(&JUMP),
        Event::WorkbookLoaded(ticket),
    ) {
        Follow::Cell(cited) => cited,
        _ => Cited::default(),
    }
}

/// Remembers `doc`, read for a citation whose check saw it at `version`, for the next citation.
#[cfg(feature = "office")]
pub(crate) fn workbook_opened(
    app: &mut App,
    path: String,
    directory: String,
    version: Box<str>,
    doc: u64,
) {
    let open = app.kernel.slots.get_mut(&WORKBOOKS);
    open.retain(|w| opencode_feature_office::registry::version(w.doc) != 0);
    if open.len() >= MAX_WORKBOOKS {
        open.remove(0);
    }
    open.push(Workbook {
        path,
        directory,
        version,
        doc,
    });
    if open.capacity() > open.len() * 4 {
        open.shrink_to(open.len() * 2);
    }
}

#[cfg(feature = "office")]
const MAX_WORKBOOKS: usize = 32;

/// Heap bytes of the open workbooks' paths and versions, for the memory breakdown.
#[cfg(feature = "office")]
pub(crate) fn workbooks_bytes(app: &App) -> usize {
    app.kernel.slots.try_untracked(&WORKBOOKS).map_or(0, |open| {
        open.iter().fold(open.capacity() * size_of::<Workbook>(), |sum, w| {
            sum + w.path.capacity() + w.directory.capacity() + w.version.len()
        })
    })
}

/// Moves the cited workbook to its cell when it's still open at `version`. Otherwise the jump
/// stays waiting, and the viewer reads the file again to take it.
#[cfg(feature = "office")]
fn follow_open_workbook(app: &mut App, sid: &str, version: &str) {
    let directory = app.link_directory(sid);
    let Some(Jump::Workbook {
        ticket,
        path,
        target,
        ..
    }) = app.kernel.slots.try_untracked(&JUMP)
    else {
        return;
    };
    let ticket = *ticket;
    let followed = app.kernel.slots.try_untracked(&WORKBOOKS).is_some_and(|open| {
        open.iter()
            .rfind(|w| path::same(&w.path, path) && path::same(&w.directory, &directory))
            .filter(|w| *w.version == *version)
            .is_some_and(|w| {
                opencode_feature_office::registry::follow_citation(w.doc, target.clone())
            })
    });
    if followed {
        take_cell(app, ticket);
    }
}
