//! The source of a workbook's macros (VBA) as text. calamine reads it, and nothing here runs it.
use std::borrow::Cow;
use std::io::{Cursor, Read};
use std::panic::catch_unwind;

use anyhow::{Result, anyhow};
use calamine::vba::VbaProject;
use cfb::CompoundFile;
use office_preview::extract::{Text, macro_project};

/// Adds the macros of a workbook, one line of code a row. Lines are numbered as in Excel's editor.
pub fn add(text: &mut Text, workbook: &[u8]) {
    // calamine panics on some damaged projects. The cells can still be read. It reads all modules or none.
    let (project, locked) = match catch_unwind(|| read(workbook)).unwrap_or_else(|_| Err(anyhow!("damaged project"))) {
        Ok(Some(found)) => found,
        Ok(None) => return,
        Err(_) => {
            return text.note("Macro code (VBA) in this file could not be read, so none of it is included. Open the file in its Office app to check it".into());
        }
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
        let locked = if locked { ". The macro project is locked for viewing, but its code is not encrypted, so it is shown" } else { "" };
        // Core's search knows this note by its first words.
        text.note(format!("Macro code (VBA) is at the end of the text, in: {}. The app never runs it{locked}", shown.join(", ")));
    }
    if !missing.is_empty() {
        text.note(format!("Macro modules without readable code: {}", missing.join(", ")));
    }
}

// The macro project and whether it is locked, or nothing if the workbook has none.
fn read(workbook: &[u8]) -> Result<Option<(VbaProject, bool)>> {
    // An .xls holds the project itself. The other formats are packages with a part for it.
    let (project, root) = match workbook.starts_with(b"PK") {
        true => (macro_project(workbook)?.map(Cow::Owned), "/"),
        false => (Some(Cow::Borrowed(workbook)), "/_VBA_PROJECT_CUR/"),
    };
    let Some(project) = project else { return Ok(None) };
    let mut file = CompoundFile::open(Cursor::new(&project[..]))?;
    if !file.is_storage(root) {
        return Ok(None);
    }
    let mut settings = Vec::new();
    if let Ok(mut stream) = file.open_stream(format!("{root}PROJECT")) {
        stream.read_to_end(&mut settings)?;
    }
    let locked = locked(&String::from_utf8_lossy(&settings));
    Ok(Some((VbaProject::new(&mut Cursor::new(&project[..]))?, locked)))
}

// Whether "Lock project for viewing" is on in Excel: the flags in CMG (MS-OVBA 2.3.1.15), which are stored scrambled
// (2.4.3.3). A project without readable flags is not locked.
fn locked(settings: &str) -> bool {
    let hex = settings.split_once("CMG=\"").and_then(|(_, rest)| rest.split('"').next()).unwrap_or_default();
    let bytes: Vec<u8> = hex.as_bytes().chunks(2).map_while(|pair| u8::from_str_radix(str::from_utf8(pair).ok()?, 16).ok()).collect();
    let [seed, version, key, data @ ..] = &bytes[..] else { return false };
    let (mut older, mut last, mut plain) = (*version, *key, seed ^ key);
    let data = data.iter().map(|&byte| {
        let value = byte ^ older.wrapping_add(plain);
        (older, last, plain) = (last, byte, value);
        value
    });
    // Up to three filler bytes and the length of the flags come first.
    data.skip(usize::from(seed & 6) / 2 + 4).any(|flags| flags != 0)
}
