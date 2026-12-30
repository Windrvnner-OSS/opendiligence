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
            "sheet": "Example", "header": 0, "append": 0, "own": [], "asked": [],
            "changes": [{"cell": cell, "before": before, "value": value}]
        })
    )
    .unwrap();
    input.write_all(source).unwrap();
    drop(input);
    helper.wait_with_output().unwrap()
}

#[test]
fn protected_unsupported_and_stale_targets_produce_no_workbook() {
    let formula = r#"<c r="C1" t="str"><f>A1</f><v>Original</v></c>"#;
    let array = r#"<c r="C1" t="str"><f t="array" ref="C1:D1">A1:B1</f><v>Original</v></c><c r="D1" t="str"><v>Original</v></c>"#;
    let mut signed = unzip_parts(&fixture("", "", "")).unwrap();
    signed.push(("_xmlsignatures/sig1.xml".into(), b"<Signature/>".to_vec()));
    for (source, cell, before, refusal) in [
        (fixture("", "", ""), "A1", "Wrong", "Changed target"),
        (
            fixture("", "", r#"<pageSetup scale="1" scale="1"/>"#),
            "A1",
            "Original",
            "duplicated attribute",
        ),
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
            "Refused: Example!C1 is a formula. Clear it in Excel if the app should fill in this cell",
        ),
        (
            fixture(array, "", ""),
            "D1",
            "Original",
            "Refused: Example!D1 is a formula. Clear it in Excel if the app should fill in this cell",
        ),
        (
            fixture(
                "",
                "",
                r#"<cols><col min="1" max="1" width="9" hidden="1"/></cols>"#,
            ),
            "A1",
            "Original",
            "Refused: Example!A1 is hidden or merged",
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
                r#"<mergeCells count="1"><mergeCell ref="A1:B2"/></mergeCells>"#,
            ),
            "A1",
            "Original",
            "Refused: Example!A1 is hidden or merged",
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
fn mixed_case_parts_keep_the_same_save_protections() {
    for part in ["_XMLSIGNATURES/sig1.xml", "XL/VBAPROJECT.BIN"] {
        let mut parts = unzip_parts(&fixture("", "", "")).unwrap();
        parts.push((part.into(), b"protected".to_vec()));
        let output = edit(&rezip_parts(&parts).unwrap(), "A1", "Original", "Revised");
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr).contains("digital signature or macros"));
    }
}

#[test]
fn a_save_changes_only_its_own_cells_and_leaves_formulas_to_excel() {
    let formulas = [
        r#"<c r="C1"><f>COUNTIF(A1:B1,"Original")</f><v>2</v></c>"#,
        r#"<c r="D1"><f>TODAY()-B2</f><v>7</v></c>"#,
        r#"<c r="E1"><f>DAYS(B2,"21/12/2026")&amp;IF(A1="Revised",B1,"")</f><v>-17</v></c>"#,
        r#"<c r="F1" t="b"><f>COUNTIF(A1:B2,"&gt;=04/12/2026")=0</f><v>1</v></c>"#,
        r#"<c r="G1" t="str"><f>UNKNOWNFUNCTION(A1)</f><v>Original</v></c>"#,
        r#"<c r="H1" t="e"><f>H1+LEN(A1)</f><v>#REF!</v></c>"#,
        // Filled down, once without a result yet.
        r#"<c r="I1" t="str"><f t="shared" ref="I1:K1" si="0">$A1&amp;$B2</f><v>Original04/12/2026</v></c>"#,
        r#"<c r="J1" t="str"><f t="shared" si="0"/><v></v></c>"#,
        r#"<c r="K1"><f t="shared" si="0"/></c>"#,
        r#"<c r="L1"><f t="array" ref="L1">SUM(IF(A1:B1="Original",1,0))</f><v>2</v></c>"#,
        // Longer once A1 is revised.
        r#"<c r="M1" t="str" cm="1"><f t="array" ref="M1:M2">_xlfn._xlws.FILTER(B1:B3,(B1:B3&lt;&gt;"")*(A1="Original")+(A1="Revised"))</f><v>Original</v></c>"#,
    ];
    let rest = r#"</row><row r="2"><c r="B2" t="inlineStr"><is><t>04/12/2026</t></is></c><c r="M2" t="str"><v>04/12/2026</v></c>"#;
    let calc = r#"<calcPr iterate="1" iterateCount="20"/>"#;
    let flagged = r#"<calcPr iterate="1" iterateCount="20" fullCalcOnLoad="1"/>"#;
    // An area in one row is like a single cell, and a cell keeps its link.
    let joined = r#"<mergeCells count="1"><mergeCell ref="A3:B3"/></mergeCells><hyperlinks><hyperlink ref="A1" location="B1"/><hyperlink ref="A3" location="B1"/></hyperlinks>"#;
    let names =
        r#"<definedNames><definedName name="Due">Example!$B$2</definedName></definedNames>"#;
    for (formulas, before, after) in [
        (&formulas[..], calc, flagged.to_owned()),
        // Without a calcPr, it goes behind the names.
        (
            &formulas,
            names,
            format!(r#"{names}<calcPr fullCalcOnLoad="1"/>"#),
        ),
        (&[], calc, calc.to_owned()),
    ] {
        // The app may write into a hidden row.
        let source = fixture(&(formulas.concat() + rest), r#" hidden="1""#, joined);
        let mut parts = unzip_parts(&source).unwrap();
        let (_, workbook) = (parts.iter_mut())
            .find(|(name, _)| name == "xl/workbook.xml")
            .unwrap();
        let xml = String::from_utf8(workbook.clone()).unwrap();
        *workbook = xml.replace(calc, before).into_bytes();
        let mut file = rezip_parts(&parts).unwrap();
        let mut expected = BTreeMap::from_iter(parts);
        expected.insert(
            "xl/workbook.xml".into(),
            xml.replace(calc, &after).into_bytes(),
        );
        // The first edit replaces text, the second one fills in a blank cell. Then the same again.
        for (cell, before, value) in [
            ("A1", "Original", "  Revised & <checked>  "),
            ("A3", "", "Answered."),
            ("A1", "  Revised & <checked>  ", "Revised"),
            ("A3", "Answered.", ""),
        ] {
            let output = edit(&file, cell, before, value);
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(output.status.success(), "{cell}: {error}");
            let mut saved = BTreeMap::from_iter(unzip_parts(&output.stdout).unwrap());
            let sheet = String::from_utf8(saved[SHEET].clone()).unwrap();
            for formula in formulas {
                assert!(sheet.contains(formula), "{formula}: {sheet}");
            }
            assert!(sheet.contains(joined), "{sheet}");
            if value.contains('&') {
                let text = r#"<c r="A1" t="inlineStr"><is><t xml:space="preserve">  Revised &amp; &lt;checked&gt;  </t></is></c>"#;
                let source = std::str::from_utf8(&expected[SHEET]).unwrap();
                assert_eq!(sheet, source.replace(TARGET, text));
            }
            saved.insert(SHEET.into(), expected[SHEET].clone());
            assert_eq!(saved, expected);
            file = output.stdout;
        }
    }
}

// Such as a manual line break from Word.
#[test]
fn text_that_xml_cannot_hold_can_replace_other_text() {
    let (source, value) = (fixture("", "", ""), "Yes\u{b}see\u{fffe} _x0041_");
    let saved = edit(&source, "A1", "Original", value).stdout;
    let text = (unzip_parts(&saved).unwrap().into_iter())
        .map(|(_, data)| String::from_utf8(data).unwrap())
        .collect::<String>();
    assert!(
        text.contains(">Yes_x000B_see_xFFFE_ _x005F_x0041_<"),
        "{text}"
    );
    assert!(edit(&saved, "A1", value, "Yes").status.success());
}
