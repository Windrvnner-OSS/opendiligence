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
    def run_calc(self, book, outputs=(), changes=(), scenarios=(), followups=None):
        runtime = Path(os.environ["OPENDILIGENCE_CALC_DIR"]).resolve()
        manifest = json.loads((runtime / "manifest.json").read_text("utf-8"))
        program = runtime / manifest["program"]
        args = [runtime / manifest["python"], "-I", "-S", "-B", runtime / "worker.py", ".xlsx"]
        request = dict(changes=changes, scenarios=scenarios, outputs=outputs)
        if followups is not None:
            args.append("--session")
            request["byteLength"] = len(book)
        payload = json.dumps(request).encode() + b"\n" + book
        for refs, edits in followups or ():
            payload += json.dumps(dict(changes=edits, scenarios=[], outputs=refs)).encode() + b"\n"
        with tempfile.TemporaryDirectory() as root:
            env = dict(HOME=root, TMPDIR=root, TEMP=root, TMP=root)
            if sys.platform.startswith("linux"):
                env["LD_LIBRARY_PATH"] = str(program)
            if os.name == "nt":
                env.update(SystemRoot=os.environ["SystemRoot"], USERPROFILE=root)
            result = subprocess.run(args, cwd=root, env=env, input=payload,
                                    capture_output=True, check=True, timeout=60)
            self.assertFalse(list(Path(root).glob("calc-*")))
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
        self.assertEqual([e["from"] for e in again["changes"]], [2, 3])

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
        opened, failure = self.run_calc(workbook("A1*2"), followups=[
            ([], [["Forecast!A1", 10], ["Forecast!A4", 5]]), (["Forecast!A1"], [])])
        self.assertFalse(opened["reused"])
        self.assertIn("contains a formula", failure["refused"])

    def test_rejects_refresh_and_spills_before_loading(self):
        for book, message in [(workbook("A1*2", link=True), "External"),
                              (workbook('WEBSERVICE("https://example.invalid/")'), "WEBSERVICE"),
                              (workbook("_xlfn._xlws.FILTER(A1:A2,A1:A2>0)"), "FILTER")]:
            self.assertIn(message, self.run_calc(book)["refused"])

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
        result = self.run_calc(workbook("A1*2"), changes=[["Forecast!A4", 7]])
        self.assertIn("contains a formula", result["refused"])


if __name__ == "__main__":
    unittest.main()
