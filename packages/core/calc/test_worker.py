"""Run from packages/core with OPENDILIGENCE_CALC_DIR pointing at a staged Calc runtime."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile


def workbook(formula, *, link=False, iterate=True, extra=""):
    fixture = Path(__file__).resolve().parents[1] / "test/fixtures/xlsx/financial-model.xlsx"
    data = io.BytesIO()
    with zipfile.ZipFile(fixture) as original, zipfile.ZipFile(data, "w") as output:
        for name in original.namelist():
            xml = original.read(name).decode()
            if name == "xl/workbook.xml" and iterate:
                xml = xml.replace("</workbook>", '<calcPr iterate="1" iterateCount="100" iterateDelta="1e-10"/></workbook>')
            if name == "xl/worksheets/sheet1.xml":
                xml = xml.replace("A1*2", formula).replace("2469.2", "4").replace("1234.6", "2")
                xml = xml.replace("</sheetData>", extra + '<row r="5"><c r="A5" t="inlineStr"><is><t>label</t></is></c>'
                                  '<c r="B5" t="b"><v>0</v></c></row></sheetData>')
            output.writestr(name, xml)
        if link:
            output.writestr("xl/externalLinks/externalLink1.xml", "<externalLink/>")
    return data.getvalue()


class Worker(unittest.TestCase):
    def run_worker(self, args, payload):
        runtime = Path(os.environ["OPENDILIGENCE_CALC_DIR"]).resolve()
        manifest = json.loads((runtime / "manifest.json").read_text("utf-8"))
        program = runtime / manifest["program"]
        command = [runtime / manifest["python"], "-I", "-S", "-B", runtime / "worker.py", *args]
        with tempfile.TemporaryDirectory() as root:
            env = dict(HOME=root, TMPDIR=root, TEMP=root, TMP=root)
            if sys.platform.startswith("linux"):
                env["LD_LIBRARY_PATH"] = str(program)
            if os.name == "nt":
                env.update(SystemRoot=os.environ["SystemRoot"], USERPROFILE=root)
            result = subprocess.run(command, cwd=root, env=env, input=payload, capture_output=True, timeout=60)
            self.assertFalse(list(Path(root).glob("calc-*")))
            self.assertFalse(list(Path(root).glob("writer-*")))
            return result

    def test_word_preview(self):
        memo = Path(__file__).resolve().parents[1] / "test/fixtures/office/memo.docx"
        result = self.run_worker(["--word-preview"], memo.read_bytes())
        result.check_returncode()
        self.assertTrue(result.stdout.startswith(b"%PDF-"))
        self.assertTrue(result.stdout.rstrip().endswith(b"%%EOF"))

    def test_word_preview_rejects_other_formats(self):
        for data in (b"not a document", workbook("A1*2")):
            result = self.run_worker(["--word-preview"], data)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(result.stdout)

    def run_calc(self, book, outputs=(), changes=(), scenarios=(), followups=None):
        args = [".xlsx"]
        request = dict(changes=changes, scenarios=scenarios, outputs=outputs)
        if followups is not None:
            args.append("--session")
            request["byteLength"] = len(book)
        payload = json.dumps(request).encode() + b"\n" + book
        for refs, edits in followups or ():
            payload += json.dumps(dict(changes=edits, scenarios=[], outputs=refs)).encode() + b"\n"
        result = self.run_worker(args, payload)
        result.check_returncode()
        if followups is not None:
            return [json.loads(line) for line in result.stdout.splitlines()]
        return json.loads(result.stdout)

    def test_live_baseline_and_delta_edits(self):
        opened, read, updated, again = self.run_calc(
            workbook("A1*2"), changes=[["Forecast!A1", 3]],
            followups=[(["Forecast!A4"], []), (["Forecast!A1"], [["Forecast!A1", 5]]),
                       (["Forecast!A4"], [])])
        self.assertFalse(opened["reused"])
        self.assertTrue(all(item["reused"] for item in (read, updated, again)))
        self.assertEqual(read["outputs"], [
            dict(cell="Forecast!A4", saved=4, calculated=4, value=6, formula="=A1*2")])
        self.assertEqual(updated["outputs"], [dict(cell="Forecast!A1", saved=2, calculated=2, value=5)])
        self.assertEqual(again["outputs"][0]["value"], 10)
        self.assertEqual(again["changes"], [{"cell": "Forecast!A1", "from": 2, "to": 5}])

    def test_edits_survive_an_error_and_replay_until_corrected(self):
        book = workbook("A1*2", extra='<row r="6"><c r="A6"><f>1/(A1-3)</f><v>-1</v></c></row>')
        edit = [["Forecast!A1", 3]]
        refs = ["Forecast!A4", "Forecast!A6"]
        changed, read, fixed = self.run_calc(book, refs, changes=edit, followups=[
            (["Forecast!A4"], []), (refs, [["Forecast!A1", 4]])])
        replay, = self.run_calc(book, refs, changes=edit, followups=[])
        for response in (changed, read, replay):
            self.assertEqual(response["outputs"][0]["value"], 6)
            self.assertNotIn("problem", response["outputs"][0])
            self.assertIn("Forecast!A6", str(response["warnings"]))
        for response in (changed, replay):
            self.assertIsNone(response["outputs"][1]["value"])
            self.assertIn("Forecast!A6", response["outputs"][1]["problem"])
        self.assertTrue(read["reused"])
        self.assertFalse(replay["reused"])
        self.assertEqual(fixed["warnings"], [])
        self.assertEqual([item["value"] for item in fixed["outputs"]], [8, 1])

    def test_live_mismatch_keeps_comparison_and_new_values(self):
        book = workbook("A1*2", extra='<row r="6"><c r="A6"><f>A1*3</f><v>9</v></c></row>')
        result, = self.run_calc(book, ["Forecast!A4", "Forecast!A6"], changes=[["Forecast!A1", 10]], followups=[])
        self.assertEqual([item["value"] for item in result["outputs"]], [20, 30])
        self.assertEqual(result["different"]["cells"], [{"cell": "Forecast!A6", "saved": 9, "calculated": 6}])
        self.assertIn("unverified", str(result["warnings"]))
        self.assertIn("differs", result["outputs"][1]["note"])

    def test_cached_error_does_not_hide_other_results(self):
        book = workbook("A1*2", extra='<row r="6"><c r="A6" t="e"><f>1/0</f><v>#DIV/0!</v></c></row>')
        refs = ["Forecast!A4", "Forecast!A6"]
        result = self.run_calc(book, refs, scenarios=[[["Forecast!A1", 10]]])
        self.assertIn("Forecast!A6", str(result["warnings"]))
        self.assertIsNone(result["outputs"][1]["value"])
        scenario = result["scenarios"][0]
        self.assertEqual(scenario["results"], {"Forecast!A4": 20, "Forecast!A6": None})
        self.assertIn("Forecast!A6", scenario["errors"])
        live, = self.run_calc(book, refs, changes=[["Forecast!A1", 10]], followups=[])
        self.assertEqual(live["outputs"][0]["value"], 20)
        self.assertIsNone(live["outputs"][1]["value"])

    def test_live_error_discards_session(self):
        extra = '<row r="6"><c r="A6"><f t="array" ref="A6:B6">A1:B1*2</f><v>4</v></c><c r="B6"><v>0</v></c></row>'
        book = workbook("A1*2", extra=extra)
        opened, failure = self.run_calc(book, followups=[
            ([], [["Forecast!A1", 10], ["Forecast!A6", 5]]), (["Forecast!A1"], [])])
        self.assertFalse(opened["reused"])
        self.assertIn("multi-cell array", failure["refused"])
        batch = self.run_calc(book, scenarios=[[["Forecast!B6", 1]]])
        self.assertIn("multi-cell array", batch["refused"])
        boolean = ('<row r="6"><c r="A6" t="b"><f t="array" ref="A6:B6">A1:B1&gt;1</f><v>1</v></c>'
                   '<c r="B6" t="b"><v>0</v></c></row>')
        follower = self.run_calc(workbook("A1*2", extra=boolean), changes=[["Forecast!B6", 9]])
        self.assertIn("multi-cell array", follower["refused"])
        outputs = ["Forecast!A6:B6"]
        complete, revised = self.run_calc(book, outputs, changes=[["Forecast!A6", 7], ["Forecast!B6", 8]],
                                          followups=[(outputs, [["Forecast!B6", 9]])])
        self.assertEqual([item["value"] for item in complete["outputs"]], [7, 8])
        self.assertEqual([item["value"] for item in revised["outputs"]], [7, 9])

    def test_rejects_external_functions_before_loading(self):
        for book, message in [(workbook("A1*2", link=True), "External"),
                              (workbook('WEBSERVICE("https://example.invalid/")'), "WEBSERVICE"),
                              (workbook('DDE("app","topic","item")'), "DDE"),
                              (workbook('RTD("app",,"topic")'), "RTD")]:
            self.assertIn(message, self.run_calc(book)["refused"])

    def test_local_formulas_do_not_block_other_outputs(self):
        formulas = ["TODAY()", "NOW()", "RAND()", "RANDBETWEEN(1,10)", "_xlfn.RANDARRAY(1)",
                    "_xlfn.SEQUENCE(1)", "_xlfn._xlws.SORT(A1:A2)", "_xlfn.SORTBY(A1:A2,A1:A2)", "_xlfn.UNIQUE(A1:A2)"]
        extra = "".join(f'<row r="{i}"><c r="A{i}"><f>{text}</f></c></row>' for i, text in enumerate(formulas, 6))
        result = self.run_calc(workbook("A1*2", extra=extra), ["Forecast!A4", "Forecast!A6:A9"],
                               scenarios=[[["Forecast!A1", 5]]])
        self.assertIn("TODAY", str(result["warnings"]))
        self.assertEqual(result["scenarios"][0]["results"]["Forecast!A4"], 10)
        self.assertTrue(all(isinstance(cell["value"], (int, float)) for cell in result["outputs"]))

    def test_filter_resize_flags_spill_and_totals_but_not_inline_filter(self):
        extra = '''<row r="6"><c r="A6"><v>10</v></c><c r="B6"><v>10</v></c>
        <c r="C6" cm="1"><f t="array" ref="C6:C8">_xlfn._xlws.FILTER(A6:A9,A6:A9&gt;B6)</f><v>20</v></c>
        <c r="D6"><f>SUM(C6:C8)</f><v>90</v></c>
        <c r="E6"><f>SUM(D6,2)</f><v>92</v></c>
        <c r="F6"><f>A6*2</f><v>20</v></c>
        <c r="G6"><f>SUM(_xlfn._xlws.FILTER(A6:A9,A6:A9&gt;B6))</f><v>90</v></c>
        <c r="H6"><f>SUM(C6:C9)</f><v>90</v></c>
        </row><row r="7"><c r="A7"><v>20</v></c><c r="C7"><v>30</v></c></row>
        <row r="8"><c r="A8"><v>30</v></c><c r="C8"><v>40</v></c></row>
        <row r="9"><c r="A9"><v>40</v></c></row>'''
        book = workbook("A1*2", extra=extra)
        outputs = ["Forecast!C6:H6", "Forecast!C7:C8"]
        shrink = [["Forecast!B6", 30]]
        base, changed, restored, grown = self.run_calc(book, outputs, followups=[
            (outputs, shrink), (outputs, [["Forecast!B6", 10]]), (outputs + ["Forecast!C9"], [["Forecast!B6", 0]])])
        # FILTER now returns 10, 20, 30, 40. Only H6 includes the fourth row.
        # https://support.microsoft.com/en-us/excel/functions/filter-function
        for response, expected in [(base, 90), (changed, 40), (restored, 90), (grown, 100)]:
            cells = {item["cell"]: item for item in response["outputs"]}
            self.assertEqual(cells["Forecast!G6"]["value"], expected)
            self.assertEqual(cells["Forecast!F6"]["value"], 20)
            self.assertNotIn("unverified", cells["Forecast!G6"])
            self.assertNotIn("unverified", cells["Forecast!F6"])
            for key in ["C6", "C7", "C8", "D6", "E6"]:
                self.assertIn("dependent totals are unverified", str(cells["Forecast!" + key]["unverified"]))
            if response is grown:
                self.assertEqual([cells["Forecast!" + key]["value"] for key in ("C6", "C7", "C8")], [10, 20, 30])
                self.assertEqual(cells["Forecast!D6"]["value"], 60)
                last = cells["Forecast!C9"]
                self.assertNotIn("problem", last)
                if last["value"] == "":
                    self.assertIn("omit values", str(grown["warnings"]))
                else:
                    self.assertEqual(last["value"], 40)
            if expected == 90:
                self.assertEqual(cells["Forecast!D6"]["value"], expected)
            total = cells["Forecast!H6"]
            if response in (changed, grown) and total["value"] != expected:
                self.assertIn("dependent totals are unverified", str(total["unverified"]))
            else:
                self.assertEqual(total["value"], expected)
        partial = self.run_calc(book, scenarios=[[["Forecast!C7", 12]]])
        self.assertIn("multi-cell array", partial["refused"])
        scenario = self.run_calc(book, outputs, scenarios=[shrink])["scenarios"][0]
        self.assertEqual(scenario["results"]["Forecast!G6"], 40)
        self.assertCountEqual(scenario["unverified"], ["Forecast!" + key for key in ("C6", "C7", "C8", "D6", "E6", "H6")])

    def test_empty_range_can_be_populated_by_one_scenario(self):
        result = self.run_calc(workbook("A1*2"), ["Forecast!Z1:Z1048576"],
                               scenarios=[[["Forecast!Z1000000", 7]], [["Forecast!A1", 5]]])
        self.assertEqual(result["outputs"], [])
        self.assertEqual(result["scenarios"][0]["results"], {"Forecast!Z1000000": 7})
        self.assertEqual(result["scenarios"][1]["results"], {})

    def test_iteration_and_isolated_scenarios(self):
        # A4 = 2 + A4/A1. At 0.5 the iteration diverges, at 3 it converges to 3.
        book = workbook("2+A4/A1")
        result = self.run_calc(book, ["Forecast!A4"], scenarios=[[["Forecast!A1", 0.5]], [["Forecast!A1", 3]]])
        self.assertEqual(result["iteration"], {"enabled": True, "count": 100, "epsilon": 1e-10})
        self.assertIn("problem", result["scenarios"][0])
        self.assertAlmostEqual(result["scenarios"][1]["results"]["Forecast!A4"], 3)
        disabled = self.run_calc(workbook("2+A4/A1", iterate=False), ["Forecast!A4"])
        self.assertFalse(disabled["iteration"]["enabled"])
        self.assertIsNone(disabled["outputs"][0]["value"])
        self.assertIn("522", str(disabled["warnings"]))

    def test_literal_changes_and_ranges(self):
        result = self.run_calc(workbook("A1*2"), ["'Forecast'!$A$4:B5"],
                               [["Forecast!A1", 5], ["Forecast!A5", "=1+1"], ["Forecast!B5", True]])
        cells = {item["cell"]: item for item in result["outputs"]}
        self.assertEqual(cells["Forecast!A4"]["formula"], "=A1*2")
        self.assertEqual(cells["Forecast!A4"]["value"], 10)
        self.assertEqual(cells["Forecast!A5"]["value"], "=1+1")
        self.assertIs(cells["Forecast!B5"]["value"], True)
        self.assertNotIn("formula", cells["Forecast!A5"])

    def test_literal_overrides_and_implicit_cells(self):
        extra = ('<row r="7"><c><v>3</v></c><c><f>A7*2</f><v>6</v></c><c t="b"><v>0</v></c>'
                 '<c><f t="array" ref="D7">A1*2</f><v>4</v></c></row>')
        book = workbook("A1*2", extra=extra + '<row><c><f>A7+1</f><v>4</v></c></row>')
        outputs = ["Forecast!A4", "Forecast!B7", "Forecast!C7", "Forecast!D7", "Forecast!A8", "Forecast!Z10"]
        edits = [["Forecast!A4", "=1+1"], ["Forecast!A7", 8], ["Forecast!C7", 5], ["Forecast!D7", 9],
                 ["Forecast!Z10", True]]
        live, updated = self.run_calc(book, outputs, changes=edits,
            followups=[(outputs, [["'Forecast'!$a$4", 11], ["Forecast!Z10", 1]])])
        self.assertEqual(live["matching"], 4)
        self.assertEqual([item["value"] for item in live["outputs"]], ["=1+1", 16, 5, 9, 9, True])
        self.assertIs(live["outputs"][-1]["value"], True)
        self.assertNotIn("formula", live["outputs"][0])
        self.assertEqual(len(updated["changes"]), 5)
        self.assertEqual(updated["changes"][0], {"cell": "Forecast!A4", "from": 4, "to": 11, "replacedFormula": True})
        self.assertIsNot(updated["outputs"][-1]["value"], True)
        scenario = self.run_calc(book, outputs, scenarios=[edits])["scenarios"][0]
        self.assertEqual(scenario["results"]["Forecast!A4"], "=1+1")
        self.assertTrue(scenario["changes"][0]["replacedFormula"])
        self.assertFalse(scenario["changes"][2].get("replacedFormula"))


if __name__ == "__main__":
    unittest.main()
