//! The figures in a chart's own part. BetterOffice reads a chart to draw it, without the outer levels of its categories or
//! the format of their dates.
use std::collections::BTreeMap;

use betteroffice_xlsx::{CellValue, DateSystem};
use docx_parse::xml::{ParseBudget, ParseLimits, XmlElement, parse_xml};
use xlsx_model::numfmt::format_value;

use super::unrounded;

pub struct Chart {
    pub title: String,
    pub axes: Vec<String>,
    pub incomplete: bool,
    /// A table, or one for each series if they do not share their categories. Its first row has the names of the series.
    pub tables: Vec<Vec<Vec<String>>>,
}

/// By place. A blank has none.
type Points = BTreeMap<usize, String>;

/// None if the part has no readable chart content.
pub fn read(part: &[u8]) -> Option<Chart> {
    let limits = ParseLimits::default();
    let document = parse_xml(part, "chart", &mut ParseBudget::new(&limits)).ok()?;
    let space = document.root()?;
    let dates = match space.child_by_local_name("date1904") {
        Some(set) if !matches!(set.attribute(None, "val"), Some("0" | "false")) => DateSystem::V1904,
        _ => DateSystem::V1900,
    };
    let chart = space.child_by_local_name("chart")?;
    let mut shared: Vec<(Points, Vec<(String, Points)>)> = Vec::new();
    let area = chart.child_by_local_name("plotArea")?;
    let mut axes = Vec::new();
    let mut incomplete = area.child_elements().any(|plot| plot.local_name().ends_with("Chart") && plot.child_by_local_name("ser").is_none());
    for axis in area.child_elements().filter(|axis| matches!(axis.local_name(), "valAx" | "catAx" | "dateAx" | "serAx")) {
        if axis.child_by_local_name("delete").is_some_and(|flag| !matches!(flag.attribute(None, "val"), Some("0" | "false" | "off"))) {
            continue;
        }
        let units = axis.child_by_local_name("dispUnits");
        let label = units.and_then(|units| units.child_by_local_name("dispUnitsLbl"));
        for tx in [axis.child_by_local_name("title"), label].into_iter().flatten().filter_map(|item| item.child_by_local_name("tx")) {
            let text = words(tx);
            incomplete |= text.is_empty();
            if !text.is_empty() {
                axes.push(text);
            }
        }
        if let Some(scale) = units
            .and_then(|units| units.child_by_local_name("builtInUnit").or_else(|| units.child_by_local_name("custUnit")))
            .and_then(|unit| unit.attribute(None, "val"))
        {
            axes.push(format!("Display units: {scale}"));
        }
    }
    let plots = area.child_elements().filter(|plot| plot.local_name().ends_with("Chart"));
    for (index, series) in plots.flat_map(|plot| plot.children_by_local_name("ser")).enumerate() {
        let read = |names: &[&str]| names.iter().find_map(|name| series.child_by_local_name(name)).map(|from| points(from, dates));
        let name = series.child_by_local_name("tx").map(words);
        let values = read(&["val", "yVal"]).unwrap_or_default();
        let sizes = read(&["bubbleSize"]);
        let categories = read(&["cat", "xVal"]);
        // A missing series cache is different from an intentional gap between points.
        incomplete |= values.is_empty() || name.as_ref().is_some_and(String::is_empty)
            || sizes.as_ref().is_some_and(Points::is_empty) || categories.as_ref().is_some_and(Points::is_empty)
            || (series.child_by_local_name("yVal").is_some() && categories.is_none());
        let name = name.filter(|name| !name.is_empty()).unwrap_or_else(|| format!("Series {}", index + 1));
        let sizes = sizes.map(|sizes| (format!("{name} (size)"), sizes));
        let columns = [(name, values)].into_iter().chain(sizes);
        let categories = categories.unwrap_or_default();
        match shared.last_mut() {
            Some((same, all)) if *same == categories => all.extend(columns),
            _ => shared.push((categories, columns.collect())),
        }
    }
    shared.retain(|(_, columns)| columns.iter().any(|(_, values)| !values.is_empty()));
    let tables = shared.into_iter().map(|(categories, columns)| {
        let mut rows = vec![std::iter::once(String::new()).chain(columns.iter().map(|(name, _)| name.clone())).collect()];
        let places: std::collections::BTreeSet<_> = columns.iter().flat_map(|(_, values)| values.keys()).chain(categories.keys()).collect();
        rows.extend(places.into_iter().map(|at| {
            let category = categories.get(at).cloned().unwrap_or_else(|| (at + 1).to_string());
            std::iter::once(category).chain(columns.iter().map(|(_, values)| values.get(at).cloned().unwrap_or_default())).collect()
        }));
        rows
    });
    let tables: Vec<_> = tables.collect();
    let title = chart.child_by_local_name("title").and_then(|title| title.child_by_local_name("tx")).map(words);
    incomplete |= tables.is_empty() || title.as_ref().is_some_and(String::is_empty);
    let title = title.unwrap_or_default();
    (!tables.is_empty() || !title.is_empty() || !axes.is_empty()).then_some(Chart { title, axes, incomplete, tables })
}

// A title or a name: text, or a copy of a cell.
fn words(from: &XmlElement) -> String {
    let text = match from.child_by_local_name("rich") {
        Some(text) => text.children_by_local_name("p").map(XmlElement::text_content).collect::<Vec<_>>().join(" "),
        None => match from.child_by_local_name("v") {
            Some(text) => text.text_content(),
            None => points(from, DateSystem::V1900).into_values().collect::<Vec<_>>().join(" "),
        },
    };
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

// The values that the file keeps, next to where they are from in a workbook or without one.
fn points(from: &XmlElement, dates: DateSystem) -> Points {
    let Some(source) = from.child_elements().next() else { return Points::new() };
    let cache = source.child_elements().find(|kept| kept.local_name().ends_with("Cache")).unwrap_or(source);
    let format = cache.child_by_local_name("formatCode").map(XmlElement::text_content);
    let level = |level: &XmlElement| -> Points {
        level.children_by_local_name("pt").filter_map(|point| {
            let text = point.child_by_local_name("v")?.text_content().trim().to_owned();
            let number = cache.local_name().starts_with("num").then(|| text.parse::<f64>().ok()).flatten();
            let code = point.attribute(None, "formatCode").or(format.as_deref()).unwrap_or("General");
            let text = number.map_or(text, |value| unrounded(value, format_value(&CellValue::Number { value }, code, dates).text, code, super::Results::Saved));
            Some((point.attribute(None, "idx")?.parse().ok()?, text))
        }).collect()
    };
    let mut levels = cache.children_by_local_name("lvl").map(level);
    let Some(mut all) = levels.next() else { return level(cache) };
    // Such as the year of a quarter, kept once at its first one.
    for outer in levels {
        for (at, text) in &mut all {
            if let Some((_, group)) = outer.range(..=*at).next_back() {
                text.insert_str(0, &format!("{group} / "));
            }
        }
    }
    all
}

/// The texts of a SmartArt drawing, in the order of the file. None if the part is not one.
pub fn diagram(part: &[u8]) -> Option<Vec<String>> {
    let limits = ParseLimits::default();
    let document = parse_xml(part, "diagram", &mut ParseBudget::new(&limits)).ok()?;
    let texts = document.root()?.child_by_local_name("ptLst")?.children_by_local_name("pt").filter_map(|point| {
        let lines = point.child_by_local_name("t")?.children_by_local_name("p").map(XmlElement::text_content);
        Some(lines.filter(|line| !line.trim().is_empty()).collect::<Vec<_>>().join(" / "))
    });
    Some(texts.filter(|text| !text.is_empty()).collect())
}
