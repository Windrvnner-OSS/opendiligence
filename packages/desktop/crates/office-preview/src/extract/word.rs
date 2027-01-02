//! Word's structured reader expects the conventional w: prefix in some story parts.
//! Resolve names in their XML scope before writing changes or parsing footnotes.
use docx_edit::structured::Anchor;
use quick_xml::{
    NsReader, Writer,
    events::{BytesEnd, BytesStart, Event},
    name::ResolveResult,
};

use super::{HIDDEN_MERGED, Text};

const WORD: &[u8] = b"http://schemas.openxmlformats.org/wordprocessingml/2006/main";

fn word(ns: ResolveResult<'_>) -> bool {
    matches!(ns, ResolveResult::Bound(uri) if uri.as_ref() == WORD)
}

impl Text<'_> {
    // BetterOffice anchors this diagnostic to a table, not a specific continuation cell.
    pub(super) fn hidden_merge(&mut self, anchor: Option<&Anchor>) {
        if let Some(Anchor::Table { story, table_index }) = anchor {
            self.hidden_merges.insert((story.clone(), *table_index));
        } else {
            self.note(HIDDEN_MERGED.into());
        }
    }

    // Use the table number in the extracted text, which can differ from the source index.
    pub(super) fn locate_hidden_merge(&mut self, anchor: &Anchor, prefix: &str, name: &str) {
        if !self.hidden_merges.is_empty()
            && let Anchor::Table { story, table_index } = anchor
            && self.hidden_merges.remove(&(story.clone(), *table_index))
        {
            self.omit(HIDDEN_MERGED, format!("{prefix}{name}"));
        }
    }

    pub(super) fn word_part(&mut self, name: &str, part: &[u8]) -> Option<Vec<u8>> {
        let mut reader = NsReader::from_reader(part);
        reader.config_mut().allow_dangling_amp = true;
        let mut writer = Writer::new(Vec::with_capacity(part.len()));
        let mut changed = false;
        let mut paragraph = 0;
        loop {
            let event = reader.read_event().ok()?;
            match &event {
                Event::Eof => return changed.then(|| writer.into_inner()),
                Event::Start(tag) | Event::Empty(tag) => {
                    let (ns, local) = reader.resolver().resolve_element(tag.name());
                    if word(ns.clone()) && local.as_ref() == b"p" {
                        paragraph += 1;
                    }
                    // An OLE workbook can also have a picture of its last view. Seeing the picture
                    // does not mean that the workbook, chart data or diagram has been examined.
                    if let ResolveResult::Bound(uri) = &ns {
                        let omitted = match (uri.as_ref(), local.as_ref()) {
                            (b"urn:schemas-microsoft-com:office:office", b"OLEObject") => {
                                let program = tag.try_get_attribute("ProgID").ok().flatten();
                                if program.is_some_and(|p| p.value.starts_with(b"Excel.")) {
                                    Some("Embedded Excel workbooks not read")
                                } else {
                                    Some("Embedded objects not read")
                                }
                            }
                            (
                                b"http://schemas.openxmlformats.org/drawingml/2006/chart",
                                b"chart",
                            ) => Some("Charts not read"),
                            (
                                b"http://schemas.openxmlformats.org/drawingml/2006/diagram",
                                b"relIds",
                            ) => Some("SmartArt not read"),
                            _ => None,
                        };
                        if let Some(what) = omitted {
                            let place = if name == "word/document.xml" {
                                format!("Paragraph {paragraph}")
                            } else {
                                format!("{name} paragraph {paragraph}")
                            };
                            self.omit(what, place);
                        }
                    }
                    let rename = word(ns) && !tag.name().as_ref().starts_with(b"w:");
                    if !rename
                        && !tag.attributes().flatten().any(|attr| {
                            !attr.key.as_ref().starts_with(b"w:")
                                && word(reader.resolver().resolve_attribute(attr.key).0)
                        })
                    {
                        writer.write_event(event).ok()?;
                        continue;
                    }
                    let key = if rename {
                        format!("w:{}", str::from_utf8(local.as_ref()).ok()?)
                    } else {
                        str::from_utf8(tag.name().as_ref()).ok()?.to_owned()
                    };
                    let mut out = BytesStart::new(key);
                    for attr in tag.attributes() {
                        let attr = attr.ok()?;
                        let (ns, local) = reader.resolver().resolve_attribute(attr.key);
                        if word(ns) && !attr.key.as_ref().starts_with(b"w:") {
                            let key = format!("w:{}", str::from_utf8(local.as_ref()).ok()?);
                            out.push_attribute((key.as_bytes(), attr.value.as_ref()));
                        } else {
                            out.push_attribute(attr);
                        }
                    }
                    if !word(
                        reader
                            .resolver()
                            .resolve_prefix(quick_xml::name::QName(b"w:p").prefix(), false),
                    ) {
                        out.push_attribute((b"xmlns:w".as_slice(), WORD));
                    }
                    changed = true;
                    writer
                        .write_event(if matches!(event, Event::Empty(_)) {
                            Event::Empty(out)
                        } else {
                            Event::Start(out)
                        })
                        .ok()?;
                    continue;
                }
                Event::End(tag)
                    if !tag.name().as_ref().starts_with(b"w:")
                        && word(reader.resolver().resolve_element(tag.name()).0) =>
                {
                    let key = format!("w:{}", str::from_utf8(tag.local_name().as_ref()).ok()?);
                    writer.write_event(Event::End(BytesEnd::new(key))).ok()?;
                    continue;
                }
                _ => {}
            }
            writer.write_event(event).ok()?;
        }
    }
}
