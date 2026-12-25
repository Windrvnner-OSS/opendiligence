//! The comments on a workbook's cells, which BetterOffice only counts.
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, anyhow};
use betteroffice_xlsx::CellRef;
use docx_parse::relationships::{parse_relationships, resolve_relative_path};
use docx_parse::xml::{ParseBudget, ParseLimits, parse_xml};
use ooxml_opc::{MAX_TOTAL_UNCOMPRESSED_BYTES, unzip_parts_where};

/// The comments of a sheet, by row and column.
pub type Comments = BTreeMap<(u32, u32), String>;

/// The comments of every sheet, by the name of the sheet's part.
pub fn read(file: &[u8]) -> Result<BTreeMap<String, Comments>> {
    let parts = |wanted: &dyn Fn(&str) -> bool| unzip_parts_where(file, MAX_TOTAL_UNCOMPRESSED_BYTES, wanted).map_err(|e| anyhow!(e));
    let limits = ParseLimits::default();
    let mut budget = ParseBudget::new(&limits);
    let mut links = Vec::new();
    for (name, data) in parts(&|part| part.starts_with("xl/") && part.ends_with(".xml.rels"))? {
        let sheet = name.replacen("_rels/", "", 1).trim_end_matches(".rels").to_owned();
        for link in parse_relationships(&data, &name, &mut budget)?.values() {
            let kind = link.relationship_type.rsplit('/').next().unwrap_or_default();
            if ["comments", "threadedComment"].contains(&kind) {
                links.push((sheet.clone(), resolve_relative_path(&sheet, &link.target)?, kind == "comments"));
            }
        }
    }
    // Excel repeats a thread as an old comment that tells the reader to update, so take the thread first.
    links.sort_by_key(|(_, _, old)| *old);
    let data: BTreeMap<_, _> = parts(&|part| links.iter().any(|(_, link, _)| link == part))?.into_iter().collect();
    let mut sheets = BTreeMap::<String, Comments>::new();
    for (sheet, link, _) in links {
        let comments = sheets.entry(sheet).or_default();
        let known: BTreeSet<_> = comments.keys().copied().collect();
        let document = parse_xml(data.get(&link).ok_or_else(|| anyhow!("no {link}"))?, &link, &mut budget)?;
        let (mut found, mut texts) = (Vec::new(), Vec::new());
        for root in &document.roots {
            root.find_all_deep("", "comment", &mut found);
            root.find_all_deep("", "threadedComment", &mut found);
        }
        for comment in found {
            let Some(at) = comment.attribute(None, "ref").and_then(|at| CellRef::parse_a1(at).ok()) else { continue };
            texts.clear();
            comment.find_all_deep("", "text", &mut texts);
            let text = texts.iter().map(|text| text.text_content()).collect::<String>();
            let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
            if text.is_empty() || known.contains(&(at.row, at.col)) {
                continue;
            }
            let all = comments.entry((at.row, at.col)).or_default();
            if !all.is_empty() {
                all.push_str(" / ");
            }
            all.push_str(&text);
        }
    }
    Ok(sheets)
}
