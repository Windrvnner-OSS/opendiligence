//! The source of a workbook's macros (VBA) as text. calamine reads it, and nothing here runs it.
use std::io::Cursor;
use std::panic::{AssertUnwindSafe, catch_unwind};

use calamine::vba::VbaProject;
use office_preview::extract::{Text, macro_project};

const UNREADABLE: &str = "Macro code (VBA) in this file could not be read, so none of it is included. Open the file in its Office app to check it";
// How the project's settings start if it has a password. Excel's editor asks for it, but the code is not encrypted.
const LOCKED: &[u8] = b"ID=\"{00000000-0000-0000-0000-000000000000}\"";

/// Adds the macros of an Office package, such as `.xlsm` or `.xlsb`.
pub fn package(text: &mut Text, bytes: &[u8]) {
    match macro_project(bytes) {
        Ok(None) => {}
        Ok(Some(project)) => add(text, &project, || VbaProject::new(&mut Cursor::new(&project)).map(Some)),
        Err(_) => text.note(UNREADABLE.into()),
    }
}

/// Adds the macros that `read` finds in `bytes`, one line of code a row. Lines are numbered as in Excel's editor.
pub fn add<E>(text: &mut Text, bytes: &[u8], read: impl FnOnce() -> Result<Option<VbaProject>, E>) {
    // calamine panics on some damaged projects. The cells can still be read. It reads all modules or none.
    let project = match catch_unwind(AssertUnwindSafe(read)) {
        Ok(Ok(Some(project))) => project,
        Ok(Ok(None)) => return,
        _ => return text.note(UNREADABLE.into()),
    };
    let (mut shown, mut missing) = (Vec::new(), Vec::new());
    for module in project.get_module_names() {
        let code = project.get_module(module).unwrap_or_default();
        // Every module has at least its attributes. Some tools take the source out and leave only the compiled code.
        if code.trim().is_empty() {
            missing.push(module);
            continue;
        }
        // The editor hides these lines and does not count them.
        let lines = code.lines().filter(|line| !(line.starts_with("Attribute ") && line.contains("VB_")));
        let mut any = false;
        for (index, line) in lines.enumerate().filter(|(_, line)| !line.trim().is_empty()) {
            any = true;
            text.push(format!("Macro {module} line {}", index + 1), line.into());
        }
        if any {
            shown.push(module);
        }
    }
    text.keep_last();
    if !shown.is_empty() {
        let locked = if bytes.windows(LOCKED.len()).any(|at| at == LOCKED) {
            ". The macro project is locked with a password, but its code is not encrypted, so it is shown"
        } else {
            ""
        };
        // Core's search knows this note by its first words.
        text.note(format!("Macro code (VBA) is at the end of the text, in: {}. The app never runs it{locked}", shown.join(", ")));
    }
    if !missing.is_empty() {
        text.note(format!("Macro modules without readable code: {}", missing.join(", ")));
    }
}
