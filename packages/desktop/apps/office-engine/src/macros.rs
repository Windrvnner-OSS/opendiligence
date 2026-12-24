//! A workbook's macro (VBA) code as text, so that the assistant can explain it. Nothing here runs it.
use std::borrow::Cow;
use std::io::{Cursor, Read};

use anyhow::{Result, anyhow};
use calamine::vba::VbaProject;
use cfb::CompoundFile;
use office_preview::extract::{Text, part};

/// What a workbook has of macro code, by module name.
enum Code {
    Locked,
    Modules(Vec<(String, String)>),
}

/// The text to put a workbook's cells in. It ends with the macro code, which so has its room in the largest workbook too.
pub fn text(workbook: &[u8]) -> Text {
    let mut text = Text::default();
    // calamine panics on some damaged projects.
    let code = std::panic::catch_unwind(|| read(workbook)).unwrap_or_else(|_| Err(anyhow!("damaged project")));
    match code {
        Ok(None) => {}
        Ok(Some(Code::Locked)) => text.note("The macro code is locked for viewing, so it is not shown".into()),
        Ok(Some(Code::Modules(modules))) => {
            let lines = modules.iter().flat_map(|(module, code)| {
                // Excel's own editor hides the attributes and does not count them.
                let shown = code.lines().filter(|line| !line.starts_with("Attribute "));
                shown.zip(1..).filter(|(line, _)| !line.trim().is_empty()).map(move |(line, number)| (module, number, line))
            });
            let rows = lines.map(|(module, number, line)| (format!("Macro {module} line {number}"), line.trim_end().into()));
            let shown = rows.map(|(label, line)| text.push(label, line)).take_while(|fits| *fits).count();
            if shown > 0 {
                text.note("Macro code was not run. It follows the cells, labelled Macro, module and line".into());
            }
        }
        Err(_) => text.note("The macro code could not be read".into()),
    }
    text.ending()
}

fn read(workbook: &[u8]) -> Result<Option<Code>> {
    // An .xls holds the project itself. The other formats are packages with a part for it.
    let project = match workbook.starts_with(b"PK") {
        true => part(workbook, "xl/vbaProject.bin")?.map(Cow::Owned),
        false => Some(Cow::Borrowed(workbook)),
    };
    let Some(project) = project else { return Ok(None) };
    let mut file = CompoundFile::open(Cursor::new(&project[..]))?;
    let root = match &project {
        Cow::Owned(_) => "/",
        Cow::Borrowed(_) if file.is_storage("/_VBA_PROJECT_CUR") => "/_VBA_PROJECT_CUR/",
        Cow::Borrowed(_) => return Ok(None),
    };
    let mut settings = Vec::new();
    file.open_stream(format!("{root}PROJECT"))?.read_to_end(&mut settings)?;
    if locked(&String::from_utf8_lossy(&settings)) {
        return Ok(Some(Code::Locked));
    }
    let project = VbaProject::new(&mut Cursor::new(&project[..]))?;
    let modules = project.get_module_names().into_iter().map(|name| Ok((name.into(), project.get_module(name)?)));
    Ok(Some(Code::Modules(modules.collect::<Result<_>>()?)))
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
