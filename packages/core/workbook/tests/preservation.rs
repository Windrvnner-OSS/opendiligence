use ooxml_opc::{rezip_parts, unzip_parts};
use serde_json::json;
use std::{
    collections::BTreeMap,
    io::Write,
    process::{Command, Output, Stdio},
};

const SHEET: &str = "xl/worksheets/sheet1.xml";
const TARGET: &str = r#"<c r="A1" t="s"><v>0</v></c>"#;

fn fixture(extra_cells: &str, row_attrs: &str, sheet_metadata: &str) -> Vec<u8> {
    let worksheet = format!(
        r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"{row_attrs}>{TARGET}<c r="B1" t="s"><v>0</v></c>{extra_cells}</row></sheetData>{sheet_metadata}</worksheet>"#
    );
    rezip_parts(
        &[
            ("[Content_Types].xml", r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>"#),
            ("_rels/.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#),
            ("xl/workbook.xml", r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Example" sheetId="1" r:id="rId1"/></sheets><calcPr iterate="1" iterateCount="20"/></workbook>"#),
            ("xl/_rels/workbook.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>"#),
            ("xl/sharedStrings.xml", r#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Original</t></si></sst>"#),
            (SHEET, &worksheet),
        ]
        .map(|(name, data)| (name.to_owned(), data.as_bytes().to_vec())),
    )
    .unwrap()
}

fn edit(source: &[u8], cell: &str, before: &str, value: &str) -> Output {
    let mut helper = Command::new(env!("CARGO_BIN_EXE_opencode-workbook"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = helper.stdin.take().unwrap();
    writeln!(
        input,
        "{}",
        json!({
            "sheet": "Example", "header": 0, "append": 0,
            "changes": [{"cell": cell, "before": before, "value": value}]
        })
    )
    .unwrap();
    input.write_all(source).unwrap();
    drop(input);
    helper.wait_with_output().unwrap()
}

#[test]
fn only_requested_text_and_dependent_text_cache_change() {
    let other =
        r#"<c r="C1"><f>1+1</f><v>99</v></c><c r="D1" t="str"><f>A1</f><v>Original</v></c>"#;
    let source = fixture(other, r#" ht="25" customHeight="1""#, "");
    let output = edit(&source, "A1", "Original", "  Revised & <checked>  ");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let mut expected = BTreeMap::from_iter(unzip_parts(&source).unwrap());
    let worksheet = std::str::from_utf8(expected.get(SHEET).unwrap()).unwrap();
    let changed = worksheet
        .replace(TARGET, r#"<c r="A1" t="inlineStr"><is><t xml:space="preserve">  Revised &amp; &lt;checked&gt;  </t></is></c>"#)
        .replace("<f>A1</f><v>Original</v>", "<f>A1</f><v>  Revised &amp; &lt;checked&gt;  </v>");
    expected.insert(SHEET.to_owned(), changed.into_bytes());
    assert_eq!(
        BTreeMap::from_iter(unzip_parts(&output.stdout).unwrap()),
        expected
    );
}

#[test]
fn protected_unsupported_and_stale_targets_produce_no_workbook() {
    let formula = r#"<c r="C1" t="str"><f>A1</f><v>Original</v></c>"#;
    for (source, cell, before, refusal) in [
        (
            fixture("", "", ""),
            "A1",
            "Wrong",
            "Changed or formula target",
        ),
        (
            fixture(formula, "", ""),
            "C1",
            "Original",
            "Changed or formula target",
        ),
        (
            fixture("", r#" hidden="1""#, ""),
            "A1",
            "Original",
            "Example!A1 is hidden, merged or linked",
        ),
        (
            fixture("", "", r#"<sheetProtection sheet="1"/>"#),
            "A1",
            "Original",
            "Protected or hidden sheet",
        ),
        (
            fixture(
                "",
                "",
                r#"<mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>"#,
            ),
            "A1",
            "Original",
            "Example!A1 is hidden, merged or linked",
        ),
        (
            fixture(
                "",
                "",
                r#"<hyperlinks><hyperlink ref="A1" location="B1"/></hyperlinks>"#,
            ),
            "A1",
            "Original",
            "Example!A1 is hidden, merged or linked",
        ),
        (
            fixture(
                r#"<c r="C1" t="str"><f>UNKNOWNFUNCTION(A1)</f><v>Original</v></c>"#,
                "",
                "",
            ),
            "A1",
            "Original",
            "Incomplete calculation",
        ),
    ] {
        let output = edit(&source, cell, before, "Revised");
        assert!(!output.status.success(), "unexpected success for {refusal}");
        assert!(output.stdout.is_empty());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains(refusal), "{error}");
    }
}

#[test]
fn dynamic_formulas_must_follow_the_edit() {
    for formula in [r#"INDIRECT(&quot;A1&quot;)"#, "OFFSET(B1,0,D1)"] {
        let cells = format!(
            r#"<c r="C1" t="str"><f>{formula}</f><v>Original</v></c><c r="D1"><v>-1</v></c>"#
        );
        let source = fixture(&cells, "", "");
        let output = edit(&source, "A1", "Original", "Revised");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let parts = BTreeMap::from_iter(unzip_parts(&output.stdout).unwrap());
        assert!(
            std::str::from_utf8(&parts[SHEET])
                .unwrap()
                .contains(&format!("<f>{formula}</f><v>Revised</v>"))
        );
    }
    // This cache would refresh even without the edit. Never silently accept it.
    let unrelated = r#"<c r="C1" t="str"><f>INDIRECT(&quot;B1&quot;)</f><v>Stale</v></c>"#;
    let output = edit(&fixture(unrelated, "", ""), "A1", "Original", "Revised");
    assert!(!output.status.success() && output.stdout.is_empty());
}

#[test]
fn only_resize_array_ranges_that_depend_on_the_edit() {
    // The range changes even though both cached numbers remain zero.
    for (cell, value, dependent) in [("A1", "Revised", true), ("B1", "Original", false)] {
        let cells = format!(
            r#"<c r="C1"><f t="array" ref="C1:C3">IF(INDIRECT(&quot;{cell}&quot;)=&quot;{value}&quot;,_xlfn.SEQUENCE(2,1,0,0),_xlfn.SEQUENCE(3,1,0,0))</f><v>0</v></c></row><row r="2"><c r="C2"><v>0</v></c></row><row r="3"><c r="C3"/>"#
        );
        let output = edit(&fixture(&cells, "", ""), "A1", "Original", "Revised");
        if dependent {
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let parts = BTreeMap::from_iter(unzip_parts(&output.stdout).unwrap());
            assert!(
                std::str::from_utf8(&parts[SHEET])
                    .unwrap()
                    .contains(r#"ref="C1:C2""#)
            );
        } else {
            assert!(!output.status.success() && output.stdout.is_empty());
            assert!(
                String::from_utf8_lossy(&output.stderr).contains("Unexpected change in Example!C1")
            );
        }
    }
}
