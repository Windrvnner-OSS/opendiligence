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
            "sheet": "Example", "header": 0, "append": 0, "own": [], "now": 20808.75,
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
    // E1 is filled from D1.
    let other = r#"<c r="C1"><f>1+1</f><v>99</v></c><c r="D1" t="str"><f t="shared" ref="D1:E1" si="0">$A1</f><v>Original</v></c><c r="E1" t="str"><f t="shared" si="0"/><v>Original</v></c>"#;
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
        .replace("<v>Original</v>", "<v>  Revised &amp; &lt;checked&gt;  </v>");
    expected.insert(SHEET.to_owned(), changed.into_bytes());
    assert_eq!(
        BTreeMap::from_iter(unzip_parts(&output.stdout).unwrap()),
        expected
    );
}

#[test]
fn protected_unsupported_and_stale_targets_produce_no_workbook() {
    let formula = r#"<c r="C1" t="str"><f>A1</f><v>Original</v></c>"#;
    let mut signed = unzip_parts(&fixture("", "", "")).unwrap();
    signed.push(("_xmlsignatures/sig1.xml".into(), b"<Signature/>".to_vec()));
    for (source, cell, before, refusal) in [
        (fixture("", "", ""), "A1", "Wrong", "Changed target"),
        (
            rezip_parts(&signed).unwrap(),
            "A1",
            "Original",
            "Refused: This workbook has a digital signature or macros, which the app can't keep. ",
        ),
        (
            fixture(formula, "", ""),
            "C1",
            "Original",
            "Refused: Example!C1 is a formula",
        ),
        (
            fixture("", r#" hidden="1""#, ""),
            "A1",
            "Original",
            "Refused: Example!A1 is hidden, merged or linked",
        ),
        (
            fixture("", "", r#"<sheetProtection sheet="1"/>"#),
            "A1",
            "Original",
            "Refused: The sheet Example is protected or hidden. Unprotect or unhide it in Excel",
        ),
        (
            fixture(
                "",
                "",
                r#"<mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>"#,
            ),
            "A1",
            "Original",
            "Refused: Example!A1 is hidden, merged or linked",
        ),
        (
            fixture(
                "",
                "",
                r#"<hyperlinks><hyperlink ref="A1" location="B1"/></hyperlinks>"#,
            ),
            "A1",
            "Original",
            "Refused: Example!A1 is hidden, merged or linked",
        ),
        (
            fixture(
                r#"<c r="C1" t="str"><f>UNKNOWNFUNCTION(A1)</f><v>Original</v></c>"#,
                "",
                "",
            ),
            "A1",
            "Original",
            "Refused: Example!C1 has a formula the app can't calculate. ",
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
fn dynamic_formulas_are_brought_up_to_date() {
    // Excel recalculates these each time, so the last one changes even though the edit doesn't touch B1.
    for (formula, saved, result) in [
        (r#"INDIRECT(&quot;A1&quot;)"#, "Original", "Revised"),
        ("OFFSET(B1,0,D1)", "Original", "Revised"),
        (r#"INDIRECT(&quot;B1&quot;)"#, "Stale", "Original"),
    ] {
        let cells = format!(
            r#"<c r="C1" t="str"><f>{formula}</f><v>{saved}</v></c><c r="D1"><v>-1</v></c>"#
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
                .contains(&format!("<f>{formula}</f><v>{result}</v>"))
        );
    }
}

#[test]
fn array_formulas_are_never_changed() {
    let resizes = |cell: &str, text: &str| {
        format!("IF({cell}=&quot;{text}&quot;,_xlfn.SEQUENCE(2,1,0,0),_xlfn.SEQUENCE(3,1,0,0))")
    };
    let edited = resizes("INDIRECT(&quot;A1&quot;)", "Revised");
    let stale = resizes("INDIRECT(&quot;B1&quot;)", "Original");
    let average = "AVERAGE(IF(A1:B1=&quot;Original&quot;,TODAY()-A2:B2))";
    let count = "SUM(IF(A1:B1=&quot;Original&quot;,1,0))";
    let changed = Err("Example!C1 holds an array formula that this save would change");
    let spill = Err("Example!C1 would become #SPILL!");
    let (mark, bad) = (r#" cm="2""#, r#" t="e""#);
    for (attributes, range, formula, saved, result) in [
        // The first two shrink. Excel only recalculates the third if B1 changes.
        ("", "C1:C3", &*edited, "0", changed),
        ("", "C1:C3", &stale, "0", changed),
        ("", "C1:C3", &resizes("B1", "Original"), "0", Ok("0")),
        // Grows into D1, or is blocked by C2.
        ("", "C1", "TODAY()-A2:B2", "46366", changed),
        ("", "C1", "TODAY()-A2:A3", "46366", spill),
        ("", "C1", "MAX(TODAY()-A2:A3)", "46366", Ok("46377")),
        // Excel marks these when they are typed without Ctrl+Shift+Enter. The first one spills into D1.
        (mark, "C1:D1", "TODAY()-A2:B2", "46366", Ok("46377")),
        (mark, "C1", "TODAY()-A2:B2", "46366", changed),
        (mark, "C1", "MAX(TODAY()-A2:B2)", "46366", Ok("46377")),
        (mark, "C1", average, "46366", Ok("46377")),
        // A text that isn't a date leaves the library without a result. Excel had one.
        (
            mark,
            "C1",
            "MAX(TODAY()-DATEVALUE(A1:B1))",
            "46366",
            Ok("46366"),
        ),
        (mark, "C1", count, "2", Ok("1")),
        (mark, "C1", "TODAY()", "46377", Ok("46377")),
        (bad, "C1", "INDIRECT(&quot;D&quot;)", "#REF!", Ok("#REF!")),
    ] {
        let cell = |result| {
            format!(
                r#"<c r="C1"{attributes}><f t="array" ref="{range}">{formula}</f><v>{result}</v></c>"#
            )
        };
        let rest = r#"</row><row r="2"><c r="C2"><v>0</v></c></row><row r="3"><c r="C3"/>"#;
        let source = fixture(&(cell(saved) + rest), "", "");
        let output = edit(&source, "A1", "Original", "Revised");
        let error = String::from_utf8_lossy(&output.stderr);
        match result {
            Ok(result) => {
                assert!(output.status.success(), "{formula}: {error}");
                let parts = BTreeMap::from_iter(unzip_parts(&output.stdout).unwrap());
                let sheet = std::str::from_utf8(&parts[SHEET]).unwrap();
                assert!(sheet.contains(&cell(result)), "{sheet}");
            }
            Err(refusal) => assert_eq!(
                error.trim(),
                format!("Error: Refused: {refusal}"),
                "{formula}"
            ),
        }
    }
}
