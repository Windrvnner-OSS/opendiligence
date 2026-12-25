//! Grow the exact containing table/filter before the edit. BetterOffice writes
//! new cells outside the original range but leaves both references unchanged.
use crate::{Batch, serial, shows_dates};
use anyhow::{Context, Result, anyhow, bail, ensure};
use betteroffice_xlsx::{
    Cell, CellRange, CellRef, CellValue, DefinedName, SheetId, Workbook, WorkbookModel,
    translate_formula,
};
use ooxml_opc::{rezip_parts_preserving, unzip_parts};
use quick_xml::{
    Reader,
    events::{BytesStart, Event},
    name::LocalName,
};
use std::collections::BTreeMap;
use xlsx_calc::{TokKind, lex_for_rewrite, parse_formula, references};

const SIGNED: &str = "Refused: This workbook has a digital signature or macros, which the app can't keep. \
    Save a copy without them in Excel";

fn unpack(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>> {
    let mut parts = unzip_parts(bytes).map_err(|e| anyhow!(e))?;
    // The XML reader skips a byte order mark without counting it, so the places it gives would be off.
    for (_, data) in (parts.iter_mut()).filter(|(part, _)| part.ends_with(".xml")) {
        if data.starts_with("\u{feff}".as_bytes()) {
            data.drain(.."\u{feff}".len());
        }
    }
    Ok(parts)
}

// Makes room for new questions and formats new dates. Also returns where the formulas of the new rows and the totals
// row go. put_back writes them.
pub fn prepare(
    file: &[u8],
    batch: &Batch,
    book: &Workbook,
    expected: &mut WorkbookModel,
    formulas: &mut Cells,
) -> Result<(Vec<u8>, Vec<CellRef>)> {
    let (id, sheet) = book
        .model()
        .sheet_by_name(&batch.sheet)
        .context("Missing sheet")?;
    let changes = (batch.changes.iter())
        .map(|change| Ok((change.at()?, change.value["formulaRow"].as_u64())))
        .collect::<Result<Vec<_>>>()?;
    let last = (changes.iter().map(|(at, _)| at.row).max()).context("Missing changes")?;
    let prior = last
        .checked_sub(batch.append)
        .context("Missing prior row")?;
    let blank = |cell: &Cell| match &cell.value {
        CellValue::Empty => cell.formula.is_none(),
        CellValue::Text { value } => cell.formula.is_none() && value.trim().is_empty(),
        _ => false,
    };
    // How many rows a table or filter lacks for the new questions. One that ends above the headings or other content stays
    // as it is.
    let missing = |range: CellRange, end: u32| {
        let next = CellRange::new(range.start, CellRef::new(last, range.end.col));
        let new = |&(at, _): &(CellRef, _)| at.row > prior && next.contains(at);
        let other = |(at, cell): (CellRef, &Cell)| {
            (range.end.row + 1..=prior).contains(&at.row)
                && next.contains(at)
                && cell.formula.is_none()
                && !blank(cell)
        };
        if (batch.header - 1..last).contains(&end)
            && changes.iter().any(new)
            && !sheet.iter_cells().any(other)
        {
            last - end
        } else {
            0
        }
    };
    // The new headings directly beside a table or filter that has the log's own.
    let beside = |range: CellRange| {
        let own = |cell: &String| CellRef::parse_a1(cell).is_ok_and(|at| range.contains(at));
        let own = batch.own.iter().any(own);
        let new = |col| {
            let at = CellRef::new(range.start.row, col).to_a1();
            let change = batch.changes.iter().find(|change| change.cell == at)?;
            (change.value.as_str()).filter(|_| own && change.before == "")
        };
        (range.end.col + 1..).map_while(new).collect::<Vec<_>>()
    };
    let mut parts = unpack(file)?;
    let part = crate::part(book, id.0)?;
    let taken = formulas.entry(part.clone()).or_default();
    let cells = &mut expected.sheets[id.0 as usize];
    let mut added = Vec::new();
    // Each formula for a new row: where it comes from and goes to, and its style there.
    let mut copies = Vec::new();
    // Each formula with an address that a totals row takes along.
    let mut follow = Vec::new();
    for table in expected.tables.iter_mut().filter(|t| t.sheet == id) {
        let headings = beside(table.range);
        if !headings.is_empty() {
            let xml = table_part(&mut parts, &table.name)?;
            *xml = widen(std::str::from_utf8(xml)?, &headings)?.into_bytes();
            table.range.end.col += headings.len() as u32;
            table
                .columns
                .extend(headings.iter().map(|&name| name.into()));
        }
        let end = table.range.end.row - table.totals_rows;
        let by = missing(table.range, end);
        let rows = CellRange::new(
            table.range.start,
            CellRef::new(end + by, table.range.end.col),
        );
        if !(changes.iter()).any(|&(at, _)| at.row > prior && rows.contains(at)) {
            continue;
        }
        let below = CellRef::new(end + 1, table.range.start.col);
        let totals = CellRange::new(below, table.range.end);
        let path = CellRange::new(
            below,
            CellRef::new(last + table.totals_rows, table.range.end.col),
        );
        let links = sheet.hyperlinks.iter().map(|link| &link.range);
        if by > 0
            && let Some(range) = sheet.merges.iter().chain(links).find(|r| r.overlaps(&path))
        {
            refuse!(
                "{}!{} is hidden, merged or linked",
                batch.sheet,
                range.to_a1()
            );
        }
        if by > 0 && table.totals_rows > 0 {
            // A formula that is filled down beside the table belongs to the new questions.
            let stays = |&(at, cell): &(CellRef, &Cell)| {
                at.row > end
                    && !totals.contains(at)
                    && !blank(cell)
                    && (at.row > last || cell.formula.is_none())
            };
            if let Some((at, _)) = sheet.iter_cells().find(stays) {
                refuse!(
                    "{}!{} has content below the last question. Unhide it if it is hidden, then move or delete it in Excel",
                    batch.sheet,
                    at.to_a1()
                );
            }
            // Excel follows the names of the table's columns, but an address would still mean the old cell.
            for (owner, place, formula) in crate::formulas(book.model()) {
                let own = place.is_some_and(|(sheet, at)| sheet == id && totals.contains(at));
                // A formula beside the total belongs to a question.
                let fixed = place
                    .filter(|&(sheet, at)| own || sheet != id || at.row < table.range.start.row);
                let next = moved(formula, own, owner, batch, (&table.name, table.range), by);
                // One that shares its formula names the old row, also if the formula stays the same.
                let shared = |(_, at): &(SheetId, CellRef)| {
                    own && (taken.get(&at.to_a1())).is_some_and(|cell| cell.contains(" si=\""))
                };
                let (next, (sheet, mut at)) = match (next, fixed) {
                    (Some(None), Some(place)) if shared(&place) => (formula.clone(), place),
                    (Some(None), _) => continue,
                    // Two tables side by side can both move their totals. The second change would undo the first.
                    (Some(Some(next)), Some(place))
                        if !(follow.iter()).any(|&(sheet, at, _)| (sheet, at) == place) =>
                    {
                        (next, place)
                    }
                    _ => refuse!(
                        "{owner}{} uses an address in {}!{}, a table whose totals row has to move down. \
                         Use the names of the table's columns instead, or turn off its totals row in Excel, under Table Design",
                        place
                            .map(|(_, at)| format!("!{}", at.to_a1()))
                            .unwrap_or_default(),
                        batch.sheet,
                        table.range.to_a1()
                    ),
                };
                // A table keeps the formulas of its columns and totals too.
                let tables = &book.model().tables;
                if let Some(table) =
                    (tables.iter()).find(|t| t.sheet == sheet && t.range.contains(at))
                {
                    let [old, new] = [formula, &next].map(|formula| {
                        let text = quick_xml::escape::partial_escape(formula.as_str());
                        format!("Formula>{text}</")
                    });
                    let xml = table_part(&mut parts, &table.name)?;
                    *xml = std::str::from_utf8(xml)?.replace(&old, &new).into_bytes();
                }
                at.row += if own { by } else { 0 };
                follow.push((sheet, at, next));
            }
            replace_cells(&mut parts, |key, a1, cell| {
                let at = CellRef::parse_a1(a1).ok()?;
                if key != part || !totals.contains(at) {
                    return None;
                }
                let to = CellRef::new(at.row + by, at.col);
                let cell = taken.remove(a1).unwrap_or(cell.into());
                let quoted = [at, to].map(|at| format!("\"{}\"", at.to_a1()));
                taken.insert(to.to_a1(), cell.replace(&quoted[0], &quoted[1]));
                cells.set_cell(to, cells.cell(at).cloned().unwrap_or_default());
                cells.set_cell(at, Cell::default());
                if cells.array_formula(at).is_some() {
                    cells.clear_array_formula(at);
                    cells.set_array_formula(to, CellRange::new(to, to));
                }
                added.push(to);
                Some(String::new())
            })?;
            let to = end + by + 1;
            let (_, xml) = (parts.iter_mut())
                .find(|(key, _)| *key == part)
                .context("Missing worksheet")?;
            if let Some(moved) = move_row(std::str::from_utf8(xml)?, end + 1, to)? {
                *xml = moved.into_bytes();
                for heights in [&mut cells.row_heights, &mut cells.hidden_row_heights] {
                    move_entry(heights, end + 1, to);
                }
                move_entry(&mut cells.row_styles, end + 1, to);
            }
            let (_, xml) = (parts.iter_mut())
                .find(|(key, _)| key == "xl/workbook.xml")
                .context("Missing workbook")?;
            let names = &mut expected.defined_names;
            lengthen_name(xml, names, id, "_xlnm.Print_Area", end + 1, by, 0)?;
        }
        let xml = table_part(&mut parts, &table.name)?;
        // Excel marks an emptied table until it has a row.
        let text = std::str::from_utf8(xml)?.replace(" insertRow=\"1\"", "");
        for (column, col) in (text.split("tableColumn ").skip(1)).zip(table.range.start.col..) {
            let Some((_, own)) = column.split_once("calculatedColumnFormula") else {
                continue;
            };
            // The table's own formula is right in every row if it has no address.
            let own = (own.strip_prefix('>'))
                .and_then(|own| quick_xml::escape::unescape(own.split('<').next()?).ok())
                .filter(|own| parse_formula(own).is_ok_and(|own| references(&own).is_empty()));
            for to in (prior + 1..=last).map(|row| CellRef::new(row, col)) {
                if changes.iter().any(|&(at, _)| at == to) {
                    continue;
                }
                let mut above = (batch.header..to.row)
                    .rev()
                    .map(|row| CellRef::new(row, col));
                let source = above.find_map(|from| {
                    let cell = cells.cell(from)?;
                    Some((from, to, cell.formula.clone()?, cell.style))
                });
                let own = || Some((to, to, own.as_deref()?.into(), cells.effective_style(to)));
                copies.extend(source.or_else(own));
            }
        }
        *xml = lengthen(&text, by, 0)?.into_bytes();
        table.range.end.row += by;
    }
    for &(to, row) in &changes {
        if let Some(row) = row {
            let from = CellRef::new(row as u32 - 1, to.col);
            let formula = (cells.cell(from)).and_then(|cell| cell.formula.clone());
            let formula = formula.context("Missing formula")?;
            copies.push((from, to, formula, cells.effective_style(to)));
        }
    }
    for (from, to, formula, style) in copies {
        if cells.cell(to).is_some_and(|cell| !blank(cell))
            || cells.array_formulas().any(|(_, range)| range.contains(to))
        {
            continue;
        }
        let formula = translate_formula(&formula, from, to)?;
        let a1 = to.to_a1();
        let style_mark = style
            .map(|style| format!(" s=\"{style}\""))
            .unwrap_or_default();
        let (mut mark, mut array) = (String::new(), String::new());
        if cells.array_formula(from).is_some() {
            // Excel's mark for an array formula that it entered itself.
            let raw = taken.get(&from.to_a1()).context("Missing formula")?;
            mark = (raw.split('>').next().unwrap_or_default().split(' '))
                .filter(|mark| mark.starts_with("cm="))
                .flat_map(|mark| [" ", mark])
                .collect();
            array = format!(" t=\"array\" ref=\"{a1}\"");
            cells.set_array_formula(to, CellRange::new(to, to));
        }
        let text = quick_xml::escape::partial_escape(&*formula);
        taken.insert(
            a1.clone(),
            format!("<c r=\"{a1}\"{mark}{style_mark}><f{array}>{text}</f></c>"),
        );
        let formula = Some(formula);
        cells.set_cell(
            to,
            Cell {
                formula,
                style,
                ..Default::default()
            },
        );
        added.push(to);
    }
    // A date takes the number format of the nearest question above that shows one, or else below, and only that: colours
    // and borders often mark answered questions.
    for change in &batch.changes {
        let (at, days) = (change.at()?, change.value["days"].as_i64());
        let Some(days) = days.filter(|_| !shows_dates(&expected.styles, cells, at)) else {
            continue;
        };
        let above = (batch.header..at.row)
            .rev()
            .map(|row| CellRef::new(row, at.col));
        let below = (cells.iter_cells())
            .map(|(cell, _)| cell)
            .filter(|cell| cell.col == at.col && cell.row > at.row);
        let near = (above.chain(below)).find(|&at| shows_dates(&expected.styles, cells, at));
        let Some(near) = near else {
            continue;
        };
        let styles = &mut expected.styles.cell_xfs;
        let [own, dated] = [at, near].map(|at| cells.effective_style(at).unwrap_or(0));
        let mut format = styles[own as usize].clone();
        format.num_fmt_id = styles[dated as usize].num_fmt_id;
        let equal = styles.iter().position(|other| *other == format);
        let style = equal.unwrap_or(styles.len()) as u32;
        if equal.is_none() {
            let (_, xml) = (parts.iter_mut())
                .find(|(key, _)| key.ends_with("/styles.xml"))
                .context("Missing styles")?;
            let number = format.num_fmt_id.context("Missing number format")?;
            *xml = add_format(std::str::from_utf8(xml)?, own, number)?.into_bytes();
            styles.push(format);
        }
        let mut cell = cells.cell(at).cloned().unwrap_or_default();
        cell.style = Some(style);
        cells.set_cell(at, cell);
        let (a1, value) = (at.to_a1(), serial(expected.date_system, days)?);
        let xml = format!("<c r=\"{a1}\" s=\"{style}\"><v>{value}</v></c>");
        taken.insert(a1, xml);
    }
    if batch.append > 0 {
        let asked = (batch.asked.iter().map(|row| row - 1)).filter(|&row| row <= prior);
        let asked = asked.collect::<Vec<_>>();
        let above = asked.iter().rev().nth(1).copied();
        let end = asked.last().copied().unwrap_or(prior + 1);
        // The log's columns: from the first to the last heading that the app knows, and the headings next to them.
        let headed = |&col: &u32| {
            (sheet.cell(CellRef::new(batch.header - 1, col))).is_some_and(|cell| !blank(cell))
        };
        let own = (batch.own.iter()).filter_map(|cell| Some(CellRef::parse_a1(cell).ok()?.col));
        let from = own.clone().min().context("Missing headings")?;
        let to = own.max().unwrap_or(from);
        let new = CellRange::new(
            CellRef::new(
                prior + 1,
                (0..from).rev().take_while(headed).last().unwrap_or(from),
            ),
            CellRef::new(last, (to + 1..).take_while(headed).last().unwrap_or(to)),
        );
        let longer =
            |areas: &str, others: &[CellRange]| lengthen_areas(areas, (above, end), new, others);
        let (_, xml) = (parts.iter_mut())
            .find(|(key, _)| *key == part)
            .context("Missing worksheet")?;
        *xml = lengthen_rules(std::str::from_utf8(xml)?, longer)?.into_bytes();
        for rule in &mut cells.conditional_formats {
            rule.sqref = longer(&rule.sqref, &[]);
        }
    }
    if let Some(filter) = &mut cells.auto_filter
        && let by = missing(filter.range, filter.range.end.row)
        && let wider = beside(filter.range).len() as u32
        && by + wider > 0
    {
        let (_, xml) = (parts.iter_mut())
            .find(|(key, _)| *key == part)
            .context("Missing worksheet")?;
        *xml = lengthen(std::str::from_utf8(xml)?, by, wider)?.into_bytes();
        let end = filter.range.end.row;
        filter.range.end.row += by;
        filter.range.end.col += wider;
        if let Some(raw) = &mut filter.raw_xml {
            *raw = lengthen(raw, by, wider)?;
        }
        let (_, xml) = (parts.iter_mut())
            .find(|(key, _)| key == "xl/workbook.xml")
            .context("Missing workbook")?;
        let names = &mut expected.defined_names;
        lengthen_name(xml, names, id, "_xlnm._FilterDatabase", end, by, wider)?;
    }
    for (sheet, at, formula) in follow {
        let model = &mut expected.sheets[sheet.0 as usize];
        let mut cell = model.cell(at).cloned().context("Missing formula")?;
        cell.formula = Some(formula);
        model.set_cell(at, cell);
        let cells = (formulas.get_mut(&crate::part(book, sheet.0)?)).context("Missing formula")?;
        // Cells that share the formula each get their own.
        let group = |cell: &String| {
            let (_, index) = cell.split_once(" si=\"")?;
            Some(index.split_once('"')?.0.to_owned())
        };
        let at = at.to_a1();
        let places = match cells.get(&at).and_then(group) {
            None => vec![at],
            shared => (cells.iter().filter(|(_, cell)| group(cell) == shared))
                .map(|(at, _)| at.clone())
                .collect(),
        };
        for at in places {
            let own = CellRef::parse_a1(&at).ok().and_then(|at| model.cell(at));
            let formula = own.and_then(|cell| cell.formula.as_ref());
            let next =
                (cells.get(&at).zip(formula)).and_then(|(cell, text)| with_formula(cell, text));
            let Some(next) = next else {
                refuse!(
                    "{}!{at} has a formula that the app can't change",
                    model.name
                );
            };
            cells.insert(at, next);
        }
    }
    if !added.is_empty() {
        // Excel lists the formula cells in here and repairs a file where the list is wrong. It makes a new one.
        parts.retain(|(key, _)| key != "xl/calcChain.xml");
        for (key, xml) in &mut parts {
            if key == "[Content_Types].xml" || key == "xl/_rels/workbook.xml.rels" {
                let tags = std::str::from_utf8(xml)?.split_inclusive('>');
                let others = tags.filter(|tag| !tag.contains("calcChain.xml"));
                *xml = others.collect::<String>().into_bytes();
            }
        }
    }
    Ok((
        rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))?,
        added,
    ))
}

// Adds a copy of a cell format with another number format.
fn add_format(xml: &str, own: u32, number: u16) -> Result<String> {
    let mut reader = Reader::from_str(xml);
    let (mut list, mut count, mut copy) = (None, 0, String::new());
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event()?;
        let end = reader.buffer_position() as usize;
        match &event {
            Event::Eof => bail!("Unclear styles"),
            Event::Start(node) if node.local_name().as_ref() == b"cellXfs" => list = Some(start),
            Event::End(node) if node.local_name().as_ref() == b"cellXfs" => {
                let list = list.context("Unclear styles")?;
                let formats = xml[list..start].replacen(
                    &format!("count=\"{count}\""),
                    &format!("count=\"{}\"", count + 1),
                    1,
                );
                return Ok([&xml[..list], &formats, &copy, &xml[start..]].concat());
            }
            Event::Start(node) | Event::Empty(node)
                if list.is_some() && node.local_name().as_ref() == b"xf" =>
            {
                if count == own {
                    let mut tag = node.to_owned().clear_attributes().to_owned();
                    tag.extend_attributes((node.attributes().flatten()).filter(|attribute| {
                        !matches!(attribute.key.as_ref(), b"numFmtId" | b"applyNumberFormat")
                    }));
                    tag.push_attribute(("numFmtId", number.to_string().as_str()));
                    tag.push_attribute(("applyNumberFormat", "1"));
                    let mut close = "/>";
                    if let Event::Start(_) = event {
                        reader.read_to_end(node.name())?;
                        close = ">";
                    }
                    let rest = &xml[end..reader.buffer_position() as usize];
                    copy = format!("<{}{close}{rest}", std::str::from_utf8(&tag)?);
                }
                count += 1;
            }
            _ => {}
        }
    }
}

fn move_entry<T>(rows: &mut BTreeMap<u32, T>, from: u32, to: u32) {
    rows.remove(&to);
    if let Some(entry) = rows.remove(&from) {
        rows.insert(to, entry);
    }
}

// Moves the attributes of a row, such as its height. Returns nothing if it has none.
fn move_row(xml: &str, from: u32, to: u32) -> Result<Option<String>> {
    let mut reader = Reader::from_str(xml);
    let mut rows = BTreeMap::new();
    let next = loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Start(node) | Event::Empty(node) if node.local_name().as_ref() == b"row" => {
                let row = node.try_get_attribute("r")?.context("Missing address")?;
                let row = std::str::from_utf8(&row.value)?.parse::<u32>()? - 1;
                rows.insert(row, (start..reader.buffer_position() as usize, node));
                if row >= to {
                    break start;
                }
            }
            Event::End(node) if node.local_name().as_ref() == b"sheetData" => break start,
            Event::Eof => bail!("Missing rows"),
            _ => {}
        }
    };
    let Some((old, node)) = rows.get(&from) else {
        return Ok(None);
    };
    // The address and the columns in use stay.
    let attributes = |node: &BytesStart, stay: bool| -> Result<String> {
        (node.attributes())
            .map(|attribute| {
                let attribute = attribute?;
                let key = std::str::from_utf8(attribute.key.into_inner())?;
                let value = std::str::from_utf8(&attribute.value)?;
                let text = format!(" {key}=\"{value}\"");
                Ok(if matches!(key, "r" | "spans") == stay {
                    text
                } else {
                    String::new()
                })
            })
            .collect()
    };
    let moved = attributes(node, false)?;
    if moved.is_empty() {
        return Ok(None);
    }
    let close = |tag: &str| if tag.ends_with("/>") { "/>" } else { ">" };
    let name = std::str::from_utf8(node.name().into_inner())?;
    let (new, own, end) = match rows.get(&to) {
        Some((new, node)) => (
            new.clone(),
            attributes(node, true)?,
            close(&xml[new.clone()]),
        ),
        None => (next..next, format!(" r=\"{}\"", to + 1), "/>"),
    };
    Ok(Some(format!(
        "{}<{name}{}{}{}<{name}{own}{moved}{end}{}",
        &xml[..old.start],
        attributes(node, true)?,
        close(&xml[old.clone()]),
        &xml[old.end..new.start],
        &xml[new.end..]
    )))
}

// Lengthens a range that Excel keeps for the sheet under this name, if it ends in this row.
fn lengthen_name(
    xml: &mut Vec<u8>,
    names: &mut [DefinedName],
    sheet: SheetId,
    kind: &str,
    end: u32,
    by: u32,
    wider: u32,
) -> Result<()> {
    let text = std::str::from_utf8(xml)?;
    let Some(name) =
        (names.iter_mut()).find(|name| name.local_sheet == Some(sheet) && name.name == kind)
    else {
        return Ok(());
    };
    let before = name
        .formula
        .rsplit('!')
        .next()
        .unwrap_or_default()
        .to_owned();
    let mut range = match CellRange::parse_a1(&before) {
        Ok(range) if range.end.row == end => range,
        _ => return Ok(()),
    };
    range.end.row += by;
    range.end.col += wider;
    // Another app can have left out this name in the file, or saved an older range.
    let owner = format!(" localSheetId=\"{}\"", sheet.0);
    let place = text.match_indices("definedName ").find_map(|(start, _)| {
        let node = &text[start..start + text[start..].find('<')?];
        (node.contains(&format!(" name=\"{kind}\"")) && node.contains(&owner))
            .then(|| node.strip_suffix(&before))?
            .map(|rest| start + rest.len())
    });
    if let Some(place) = place {
        name.formula.truncate(name.formula.len() - before.len());
        name.formula += &range.to_a1();
        xml.splice(place..place + before.len(), range.to_a1().into_bytes());
    }
    Ok(())
}

// Changes the areas of the dropdowns and colour rules in a sheet's XML. For a dropdown, longer also gets the areas of
// all of them, since a cell can have only one. The kinds that Excel added later list their areas in an element.
fn lengthen_rules(xml: &str, longer: impl Fn(&str, &[CellRange]) -> String) -> Result<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().expand_empty_elements = true;
    let kind = |name: LocalName| match name.as_ref() {
        b"dataValidation" => Some(true),
        b"conditionalFormatting" => Some(false),
        _ => None,
    };
    let mut lists = Vec::new();
    let mut inside = None;
    loop {
        match reader.read_event()? {
            Event::Eof => break,
            Event::End(node) if kind(node.local_name()).is_some() => inside = None,
            Event::Start(node) => {
                if let Some(dropdown) = kind(node.local_name()) {
                    inside = Some(dropdown);
                    if let Some(areas) = node.try_get_attribute("sqref")? {
                        // The reader gives the piece of this XML itself.
                        let from = areas.value.as_ptr() as usize - xml.as_ptr() as usize;
                        lists.push((dropdown, from..from + areas.value.len()));
                    }
                }
                if let Some(dropdown) = inside.filter(|_| node.local_name().as_ref() == b"sqref") {
                    let from = reader.buffer_position() as usize;
                    let to = from + reader.read_text(node.name())?.len();
                    lists.push((dropdown, from..to));
                }
            }
            _ => {}
        }
    }
    let dropdowns = (lists.iter().filter(|(dropdown, _)| *dropdown))
        .flat_map(|(_, place)| xml[place.clone()].split(' '))
        .filter_map(|area| CellRange::parse_a1(area).ok())
        .collect::<Vec<_>>();
    let mut next = String::new();
    let mut copied = 0;
    for (dropdown, place) in lists {
        let others = if dropdown { &dropdowns[..] } else { &[] };
        next += &xml[copied..place.start];
        next += &longer(&xml[place.clone()], others);
        copied = place.end;
    }
    Ok(next + &xml[copied..])
}

// Areas that end at the last question, or between it and the last new row, go on to that row, except where they or these
// others are already. One that starts at the last question is only for that question, unless the one above has it too or
// there is none.
pub fn lengthen_areas(
    sqref: &str,
    (above, last): (Option<u32>, u32),
    new: CellRange,
    others: &[CellRange],
) -> String {
    let areas = (sqref.split(' '))
        .map(|area| (area, CellRange::parse_a1(area).ok()))
        .collect::<Vec<_>>();
    let ranges = (areas.iter().filter_map(|&(_, range)| range)).collect::<Vec<_>>();
    let goes_on = |range: &CellRange| {
        let shared = |row| {
            let [from, to] = [row, last - 1].map(|row| CellRef::new(row, range.start.col));
            (ranges.iter()).any(|range| range.overlaps(&CellRange::new(from, to)))
        };
        range.start.row <= last
            && (last..new.end.row).contains(&range.end.row)
            && above.is_none_or(shared)
            && range.start.col <= new.end.col
            && new.start.col <= range.end.col
    };
    (areas.iter())
        .map(|&(area, range)| {
            let Some(range) = range.filter(goes_on) else {
                return area.into();
            };
            let mut next = vec![range];
            for row in new.start.row.max(range.end.row + 1)..=new.end.row {
                let cells = (range.start.col..=range.end.col)
                    .map(|col| CellRef::new(row, col))
                    .filter(|&at| !(ranges.iter().chain(others)).any(|range| range.contains(at)))
                    .collect::<Vec<_>>();
                for cells in cells.chunk_by(|left, right| left.col + 1 == right.col) {
                    let (from, to) = (cells[0], cells[cells.len() - 1]);
                    let own = (row, from.col, to.col);
                    let mut above = next.iter_mut();
                    match above.find(|area| (area.end.row + 1, area.start.col, area.end.col) == own)
                    {
                        Some(area) => area.end = to,
                        None => next.push(CellRange::new(from, to)),
                    }
                }
            }
            let next = next.iter().map(CellRange::to_a1).collect::<Vec<_>>();
            next.join(" ")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn table_part<'a>(parts: &'a mut [(String, Vec<u8>)], name: &str) -> Result<&'a mut Vec<u8>> {
    let name = format!("displayName=\"{name}\"");
    (parts.iter_mut())
        .find(|(key, xml)| {
            key.starts_with("xl/tables/") && String::from_utf8_lossy(xml).contains(&name)
        })
        .map(|(_, xml)| xml)
        .context("Missing table source")
}

// Adds columns with these headings to a table.
fn widen(xml: &str, headings: &[&str]) -> Result<String> {
    let parts = xml.split_once("tableColumns count=\"");
    let (start, (count, columns)) = parts
        .and_then(|(start, rest)| Some((start, rest.split_once('"')?)))
        .context("Unclear table")?;
    // Some apps write each tag with a prefix.
    let prefix = start.rsplit('<').next().unwrap_or_default();
    let (columns, end) = columns
        .split_once(&format!("</{prefix}tableColumns>"))
        .context("Unclear table")?;
    let ids = (columns.split(" id=\"").skip(1)).filter_map(|id| id.split('"').next()?.parse().ok());
    let new = (headings.iter().zip(ids.max().unwrap_or(0) + 1..))
        .map(|(name, id): (_, u32)| {
            let name = quick_xml::escape::escape(*name);
            format!("<{prefix}tableColumn id=\"{id}\" name=\"{name}\"/>")
        })
        .collect::<String>();
    let count = count.parse::<usize>()? + headings.len();
    let xml =
        format!("{start}tableColumns count=\"{count}\"{columns}{new}</{prefix}tableColumns>{end}");
    lengthen(&xml, 0, headings.len() as u32)
}

// Lengthens the table or filter in this XML, and the filter inside a table.
fn lengthen(xml: &str, by: u32, wider: u32) -> Result<String> {
    let mut reader = Reader::from_str(xml);
    let mut next = String::new();
    let mut copied = 0;
    let mut depth = 0;
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event()?;
        match &event {
            Event::Start(_) => depth += 1,
            Event::End(_) => depth -= 1,
            _ => {}
        }
        match event {
            Event::Eof => break,
            // A custom view has its own filter further down.
            Event::Start(node) | Event::Empty(node)
                if depth <= 2 && matches!(node.local_name().as_ref(), b"table" | b"autoFilter") =>
            {
                let tag = &xml[start..];
                let from = start + tag.find(" ref=\"").context("Unclear table or filter")? + 6;
                let to = from + xml[from..].find('"').context("Unclear table or filter")?;
                let mut range = CellRange::parse_a1(&xml[from..to])
                    .ok()
                    .context("Unclear table or filter")?;
                range.end.row += by;
                range.end.col += wider;
                next += &xml[copied..from];
                next += &range.to_a1();
                copied = to;
            }
            _ => {}
        }
    }
    Ok(next + &xml[copied..])
}

// Reuse only changed worksheets. Preserve unrelated package parts byte-for-byte.
// Model equality after reopening also covers formulas, styles and hidden sheets.
pub fn preserve(source: &[u8], saved: Vec<u8>) -> Result<Vec<u8>> {
    let mut original = unpack(source)?;
    let mut updates = BTreeMap::from_iter(unpack(&saved)?);
    for (key, data) in &mut original {
        ensure!(
            !key.starts_with("_xmlsignatures/") && !key.ends_with("vbaProject.bin"),
            SIGNED
        );
        if !key.starts_with("xl/worksheets/") || !key.ends_with(".xml") {
            continue;
        }
        // The library declares the namespace of its new cells at every save. Twice would make the file invalid.
        let namespace = r#" xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main""#;
        let next = String::from_utf8(updates.remove(key).context("Lost worksheet")?)?
            .replace(&namespace.repeat(2), namespace)
            .into_bytes();
        if *data == next {
            continue;
        }
        ensure!(
            metadata(data)? == metadata(&next)?,
            "Worksheet metadata changed"
        );
        *data = next;
    }
    rezip_parts_preserving(&original, source).map_err(|e| anyhow!(e))
}

// The characters that XML can't hold. Excel has codes for them, such as _x000B_.
pub fn needs_code(c: char) -> bool {
    matches!(c, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}')
}

// The library also opens a file with broken XML, which Excel would refuse or repair.
pub fn check_xml(source: &[u8], saved: &[u8]) -> Result<()> {
    let source = BTreeMap::from_iter(unpack(source)?);
    for (part, data) in unpack(saved)? {
        if source.get(&part) == Some(&data) {
            continue;
        }
        let text = std::str::from_utf8(&data)?;
        ensure!(!text.contains(needs_code), "{part} has a broken character");
        let mut reader = Reader::from_str(text);
        reader.config_mut().expand_empty_elements = true;
        let (mut open, mut roots) = (0, 0);
        loop {
            // This also fails on an end tag that doesn't match.
            match reader.read_event()? {
                Event::Eof => break,
                Event::End(_) => open -= 1,
                Event::Start(node) => {
                    roots += u32::from(open == 0);
                    open += 1;
                    // The reader takes a tag that starts inside another one for a part of its name.
                    ensure!(!node.contains(&b'<'), "{part} has a broken tag");
                    node.attributes().collect::<Result<Vec<_>, _>>()?;
                }
                Event::Text(text) if open == 0 => {
                    ensure!(
                        text.trim_ascii().is_empty(),
                        "{part} has text outside its tags"
                    );
                }
                _ => {}
            }
        }
        ensure!(open == 0 && roots == 1, "{part} is incomplete");
    }
    Ok(())
}

// None of these makes a list of its own or picks a row by its number.
const PLAIN: &str = "ABS AGGREGATE AND AVERAGE AVERAGEIF AVERAGEIFS COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS IF IFERROR \
    INT ISBLANK ISNUMBER LARGE LEN MATCH MAX MAXIFS MEDIAN MIN MINIFS NOT OR PRODUCT ROUND ROUNDDOWN ROUNDUP ROWS \
    SMALL SUBTOTAL SUM SUMIF SUMIFS SUMPRODUCT TEXT TODAY TRIM VLOOKUP XLOOKUP";

// A formula after the table's totals row has moved down. The address of a total follows it, and a range of questions
// down to the last one, or to the total, takes in the new ones. Some(None) if it stays the same, and None if the app can't
// be sure.
pub fn moved(
    formula: &str,
    own: bool,
    owner: &str,
    batch: &Batch,
    (name, table): (&str, CellRange),
    by: u32,
) -> Option<Option<String>> {
    // BetterOffice can't read the heading "#", which Excel writes as '#.
    let readable = match lex_for_rewrite(formula) {
        Ok(_) => formula.into(),
        Err(_) => formula.replace("'#", "__"),
    };
    let Ok(tokens) = lex_for_rewrite(&readable) else {
        let sheet = batch.sheet.replace('\'', "''");
        let named = |end| formula.contains(&format!("{sheet}{end}"));
        return (!own && !named("!") && !named("'!")).then_some(None);
    };
    let here = |sheet: &Option<String>| {
        (sheet.as_deref().unwrap_or(owner)).eq_ignore_ascii_case(&batch.sheet)
    };
    // The addresses on the log's sheet that are below the headings, and those on other sheets.
    let (mut typed, mut others) = (Vec::new(), Vec::new());
    // Whether something else, such as a name or another table, can be a list or pick a row in one.
    let (mut offset, mut unseen) = (false, false);
    for token in tokens {
        let (sheet, range) = match token.kind {
            TokKind::Ident(word) => {
                // Excel writes the newer functions as _xlfn.XLOOKUP.
                let word = word.to_ascii_uppercase().replace("_XLFN.", "");
                offset |= word == "OFFSET";
                let call = formula[token.end..].starts_with('(');
                unseen |= !call || !PLAIN.split(' ').any(|plain| plain == word);
                continue;
            }
            TokKind::TableRef { table, .. } => {
                unseen |= !table.eq_ignore_ascii_case(name);
                continue;
            }
            TokKind::Name { .. } | TokKind::LBrace => {
                unseen = true;
                continue;
            }
            TokKind::Ref { sheet, cell } => (sheet, CellRange::new(cell, cell)),
            TokKind::Range { sheet, range } => (sheet, range),
            TokKind::RowRange { sheet, range } => (sheet, range.cell_range()),
            _ => continue,
        };
        // An index in brackets is another workbook.
        if !here(&sheet) || formula[..token.start].ends_with(']') {
            others.push(range);
        } else if range.end.row > table.start.row {
            typed.push((token.start..token.end, range));
        }
    }
    // Without $ signs, as in what the formula reads.
    let plain = |(_, range): &(_, CellRange)| {
        let [start, end] = [range.start, range.end].map(|at| CellRef::new(at.row, at.col));
        CellRange::new(start, end)
    };
    // The formula can also read cells that aren't typed, as with OFFSET.
    let mut reads = typed.iter().map(plain).collect::<Vec<_>>();
    let parsed = parse_formula(&readable).map(|formula| references(&formula));
    let known = parsed.unwrap_or_default().into_iter();
    reads.extend(known.filter_map(|(sheet, range)| here(&sheet).then_some(range)));

    let total = table.end.row;
    let list = |range: &CellRange| {
        range.start.row < range.end.row.min(total) && (total - 1..=total).contains(&range.end.row)
    };
    let stale = |range: &CellRange| {
        let columns = range.start.col..=range.end.col;
        let log = |cell: &String| CellRef::parse_a1(cell).is_ok_and(|at| columns.contains(&at.col));
        let totals = CellRange::new(CellRef::new(total, table.start.col), table.end);
        let read = if own {
            range.overlaps(&table) || list(range) && batch.own.iter().any(log)
        } else {
            range.overlaps(&totals)
        };
        read && (range.start.row >= total || range.end.row < total + by)
    };
    if !reads.iter().any(stale) {
        return Some(None);
    }
    let clear = |range: &CellRange| {
        (table.start.col <= range.start.col && range.end.col <= table.end.col)
            && (list(range) || range.start.row == total && range.end.row == total)
    };
    // Two lists of the same length can belong together, as in SUMPRODUCT, so one can't grow without the other. Nor can
    // one of the log grow if another doesn't, as in a share of the total.
    let rows = |range: &CellRange| range.end.row - range.start.row;
    let (stale_reads, same) = reads.into_iter().partition::<Vec<_>, _>(stale);
    let short = same.iter().any(list);
    others.extend(same);
    let pair = |range: &CellRange| {
        list(range) && (unseen || short || others.iter().any(|other| rows(other) == rows(range)))
    };
    if offset || stale_reads.iter().any(|range| pair(range) || !clear(range)) {
        return None;
    }
    let (mut next, mut done) = (String::new(), 0);
    for (place, range) in typed.iter().filter(|(_, range)| stale(range)) {
        let sheet = formula[place.clone()].strip_suffix(&range.to_a1())?;
        let before = &formula[done..place.start];
        if before.ends_with(':') || !sheet.is_empty() && !sheet.ends_with('!') {
            return None;
        }
        let mut range = *range;
        range.end.row += by;
        if range.start.row >= total {
            range.start.row += by;
        }
        next += &format!("{before}{sheet}{}", range.to_a1());
        done = place.end;
    }
    Some(Some(next + &formula[done..]))
}

// The cell with this text as its formula.
fn with_formula(cell: &str, formula: &str) -> Option<String> {
    let (start, rest) = cell.split_once("<f")?;
    let (tag, rest) = rest.split_once('>')?;
    let end = if tag.ends_with('/') {
        rest
    } else {
        rest.split_once("</f>")?.1
    };
    let tag = if tag.contains("\"shared\"") { "" } else { tag };
    let text = quick_xml::escape::partial_escape(formula);
    Some(format!("{start}<f{tag}>{text}</f>{end}"))
}

// The XML of a worksheet's cells, by worksheet and address.
pub type Cells = BTreeMap<String, BTreeMap<String, String>>;

// Excel calculates every formula when it opens the file. Until then each keeps the result it saved, so take the formula
// cells out before the edit, and put them back as they were at the end.
pub fn take_out(file: &[u8]) -> Result<(Vec<u8>, Cells)> {
    let mut parts = unpack(file)?;
    let mut taken = Cells::new();
    replace_cells(&mut parts, |part, at, cell| {
        let mut tags = cell
            .split('<')
            .filter_map(|tag| tag.split([' ', '\t', '\r', '\n', '/', '>']).next());
        tags.find(|&tag| tag == "f" || tag.ends_with(":f"))?;
        (taken.entry(part.into()).or_default()).insert(at.into(), cell.into());
        Some(format!("<c r=\"{at}\"><v>0</v></c>"))
    })?;
    if !taken.is_empty() {
        let (_, data) = (parts.iter_mut())
            .find(|(key, _)| key == "xl/workbook.xml")
            .context("Missing workbook")?;
        calculate_on_load(data)?;
    }
    let file = rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))?;
    Ok((file, taken))
}

pub fn put_back(file: &[u8], mut taken: Cells) -> Result<Vec<u8>> {
    let mut parts = unpack(file)?;
    replace_cells(&mut parts, |part, at, _| taken.get_mut(part)?.remove(at))?;
    ensure!(taken.values().all(BTreeMap::is_empty), "Lost formula");
    rezip_parts_preserving(&parts, file).map_err(|e| anyhow!(e))
}

fn replace_cells(
    parts: &mut [(String, Vec<u8>)],
    mut replace: impl FnMut(&str, &str, &str) -> Option<String>,
) -> Result<()> {
    for (part, data) in parts {
        if !part.starts_with("xl/worksheets/") || !part.ends_with(".xml") {
            continue;
        }
        let mut reader = Reader::from_reader(data.as_slice());
        let mut next = Vec::new();
        let mut copied = 0;
        loop {
            let start = reader.buffer_position() as usize;
            let (node, open) = match reader.read_event()? {
                Event::Eof => break,
                Event::Start(node) => (node, true),
                Event::Empty(node) => (node, false),
                _ => continue,
            };
            if node.local_name().as_ref() != b"c" {
                continue;
            }
            let at = node.try_get_attribute("r")?.map(|at| at.value);
            let at = std::str::from_utf8(at.as_deref().unwrap_or_default())?;
            if open {
                reader.read_to_end(node.name())?;
            }
            let end = reader.buffer_position() as usize;
            if let Some(cell) = replace(part, at, std::str::from_utf8(&data[start..end])?) {
                next.extend_from_slice(&data[copied..start]);
                next.extend_from_slice(cell.as_bytes());
                copied = end;
            }
        }
        next.extend_from_slice(&data[copied..]);
        *data = next;
    }
    Ok(())
}

fn calculate_on_load(workbook: &mut Vec<u8>) -> Result<()> {
    let mut reader = Reader::from_reader(workbook.as_slice());
    while !matches!(reader.read_event()?, Event::Start(_) | Event::Eof) {}
    // Without a calcPr, it goes after the last of the elements that come before it.
    let mut place = None;
    loop {
        let start = reader.buffer_position() as usize;
        let node = match reader.read_event()? {
            Event::Start(node) => {
                reader.read_to_end(node.name())?;
                node
            }
            Event::Empty(node) => node,
            Event::End(_) | Event::Eof => break,
            _ => continue,
        };
        let end = reader.buffer_position() as usize;
        match node.local_name().as_ref() {
            b"calcPr" => {
                place = Some((start..end, node));
                break;
            }
            b"sheets" | b"functionGroups" | b"externalReferences" | b"definedNames" => {
                let name = std::str::from_utf8(node.name().into_inner())?;
                let prefix = name.rfind(':').map_or("", |i| &name[..=i]);
                place = Some((end..end, BytesStart::new(format!("{prefix}calcPr"))));
            }
            _ => {}
        }
    }
    let (range, node) = place.context("Missing sheets")?;
    let mut next = node.clone();
    next.clear_attributes();
    for attribute in node.attributes() {
        let attribute = attribute?;
        if attribute.key.as_ref() != b"fullCalcOnLoad" {
            next.push_attribute(attribute);
        }
    }
    next.push_attribute(("fullCalcOnLoad", "1"));
    let mut writer = quick_xml::Writer::new(Vec::new());
    writer.write_event(Event::Empty(next))?;
    workbook.splice(range, writer.into_inner());
    Ok(())
}

fn metadata(data: &[u8]) -> Result<Vec<u8>> {
    let mut reader = Reader::from_reader(data);
    let mut result = Vec::new();
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::Empty(node)
                if matches!(node.local_name().as_ref(), b"dimension" | b"sheetData") =>
            {
                continue;
            }
            Event::Start(node) if node.local_name().as_ref() == b"sheetData" => {
                reader.read_to_end(node.name())?;
                continue;
            }
            _ => result.extend_from_slice(&data[start..reader.buffer_position() as usize]),
        }
    }
    Ok(result)
}

// Keep all unedited XML and the shared string table. Updating a shared string
// in place would change every cell that uses the same index.
pub fn replace_text(
    source: &[u8],
    sheet: &str,
    texts: BTreeMap<(u32, u32), &str>,
) -> Result<Vec<u8>> {
    let mut parts = unpack(source)?;
    ensure!(parts.iter().all(|(key, _)| !key.starts_with("_xmlsignatures/")
        && !key.ends_with("vbaProject.bin")), SIGNED);
    let (_, data) = parts
        .iter_mut()
        .find(|(key, _)| key == sheet)
        .context("Missing worksheet")?;
    patch_sheet(data, texts)?;
    rezip_parts_preserving(&parts, source).map_err(|e| anyhow!(e))
}

fn patch_sheet(data: &mut Vec<u8>, mut targets: BTreeMap<(u32, u32), &str>) -> Result<()> {
    let mut reader = Reader::from_reader(data.as_slice());
    let mut patches = Vec::new();
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event()? {
            Event::Eof => break,
            Event::End(node) if node.local_name().as_ref() == b"sheetData" => break,
            Event::Start(node) if node.local_name().as_ref() == b"c" => {
                let address = node
                    .try_get_attribute("r")?
                    .context("Missing cell reference")?;
                let address = CellRef::parse_a1(std::str::from_utf8(&address.value)?)
                    .ok()
                    .context("Invalid source address")?;
                let Some(text) = targets.remove(&(address.row, address.col)) else {
                    reader.read_to_end(node.name())?;
                    continue;
                };
                let kind = node.try_get_attribute("t")?.context("Missing text type")?;
                let text = quick_xml::escape::escape(text).replace('\r', "&#13;");
                let child = match kind.value.as_ref() {
                    b"s" | b"str" => b"v".as_slice(),
                    b"inlineStr" => b"is".as_slice(),
                    _ => anyhow::bail!("Unsupported text type"),
                };
                let name = std::str::from_utf8(node.name().into_inner())?;
                let prefix = name.strip_suffix('c').unwrap_or_default();
                let mut next = BytesStart::new(name);
                for attr in node.attributes() {
                    let attr = attr?;
                    if attr.key.as_ref() != b"t" {
                        next.push_attribute(attr);
                    }
                }
                next.push_attribute(("t", "inlineStr"));
                ensure!(
                    matches!(reader.read_event()?, Event::Start(node) if node.local_name().as_ref() == child),
                    "Unsupported text cell contents"
                );
                reader.read_to_end(quick_xml::name::QName(&[prefix.as_bytes(), child].concat()))?;
                ensure!(
                    matches!(reader.read_event()?, Event::End(end) if end.name() == node.name()),
                    "Unsupported text cell contents"
                );
                let mut writer = quick_xml::Writer::new(Vec::new());
                writer.write_event(Event::Start(next))?;
                writer.get_mut().extend_from_slice(
                    format!(
                        "<{prefix}is><{prefix}t xml:space=\"preserve\">{text}</{prefix}t></{prefix}is></{name}>"
                    )
                    .as_bytes(),
                );
                patches.push((
                    start..reader.buffer_position() as usize,
                    writer.into_inner(),
                ));
            }
            _ => {}
        }
    }
    ensure!(targets.is_empty(), "Missing source text cell");
    for (range, replacement) in patches.into_iter().rev() {
        data.splice(range, replacement);
    }
    Ok(())
}
