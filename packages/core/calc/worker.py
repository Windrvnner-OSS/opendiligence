"""One private Calc process per workbook. Only stdin contains user data."""
import contextlib
import json
import math
import os
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import xml.etree.ElementTree as ET
import zipfile


class Refused(Exception):
    pass


def properties(**values):
    return tuple(uno.createUnoStruct("com.sun.star.beans.PropertyValue", name, 0, value, 0)
                 for name, value in values.items())


@contextlib.contextmanager
def office(root, session):
    # The caller verifies the runtime and owns the process group, including on cancellation.
    global uno
    base = Path(__file__).resolve().parent
    program = base / json.loads((base / "manifest.json").read_text("utf-8"))["program"]
    resources = program.parent / "Resources" if sys.platform == "darwin" else program
    sys.path.insert(0, str(resources))
    if sys.platform == "darwin":
        sys.path.insert(0, str(program.parent / "Frameworks"))
    if os.name == "nt":
        dlls = os.add_dll_directory(str(program))
        os.environ["PATH"] = str(program)
    bootstrap = resources / ("fundamental.ini" if os.name == "nt" else "fundamentalrc")
    os.environ["UNO_PATH"] = str(program)
    os.environ["URE_BOOTSTRAP"] = "vnd.sun.star.pathname:" + str(bootstrap)
    import uno

    pipe = "pipe,name=calc" + uuid.uuid4().hex + ";urp;StarOffice.ComponentContext"
    command = [program / ("soffice" if sys.platform == "darwin" else "soffice.bin"),
               "-env:UserInstallation=" + (root / "profile").as_uri(), "--accept=" + pipe,
               "--headless", "--norestore", "--nodefault", "--nofirststartwizard"]
    local = uno.getComponentContext()
    resolver = local.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", local)
    env = dict(os.environ, TMPDIR=str(root), TEMP=str(root), TMP=str(root))
    env.pop("URE_BOOTSTRAP")
    if sys.platform.startswith("linux"):
        env["SAL_USE_VCLPLUGIN"] = "svp"
    start = time.monotonic()
    # The first launch can request a restart after initializing the new profile.
    for attempt in range(2):
        process = subprocess.Popen(command, env=env, cwd=root, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        watchdog = threading.Timer(270, process.kill)
        # Core owns per-turn timeouts and closes stdin when a live workbook goes idle.
        if not session:
            watchdog.start()
        try:
            while process.poll() is None:
                try:
                    context = resolver.resolve("uno:" + pipe)
                except uno.getClass("com.sun.star.connection.NoConnectException"):
                    if time.monotonic() - start > 30:
                        raise Refused("Calc took too long to start.")
                    time.sleep(0.05)
                    continue
                desktop = context.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", context)
                yield desktop
                desktop.terminate()
                process.wait(timeout=5)
                return
            if process.returncode != 81 or attempt:
                raise Refused("The Calc component stopped before it was ready.")
        finally:
            watchdog.cancel()
            if process.poll() is None:
                process.kill()
                process.wait()


@contextlib.contextmanager
def opened(desktop, path, settings):
    doc = desktop.loadComponentFromURL(path.as_uri(), "_blank", 0, properties(
        Hidden=True, Silent=True, ReadOnly=True, AsTemplate=False,
        MacroExecutionMode=uno.getConstantByName("com.sun.star.document.MacroExecMode.NEVER_EXECUTE"),
        UpdateDocMode=uno.getConstantByName("com.sun.star.document.UpdateDocMode.NO_UPDATE")))
    if not doc:
        raise Refused("Calc could not open the workbook. Check for encryption or damage.")
    try:
        doc.enableAutomaticCalculation(False)
        doc.IsIterationEnabled = settings["enabled"]
        if settings["enabled"]:
            doc.IterationCount = settings["count"]
            doc.IterationEpsilon = settings["epsilon"]
        yield doc
    finally:
        doc.close(True)


def calculate(doc, settings):
    doc.calculateAll()
    actual = dict(enabled=doc.IsIterationEnabled, count=doc.IterationCount, epsilon=doc.IterationEpsilon)
    if actual["enabled"] != settings["enabled"] or actual["enabled"] and actual != settings:
        raise Refused("Calc could not apply the workbook's iteration settings.")
    return actual


def position(a1):
    match = re.fullmatch(r"\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})", a1)
    if not match:
        raise Refused("Use an Excel cell reference such as Sheet!A1.")
    column = 0
    for char in match[1].upper():
        column = column * 26 + ord(char) - 64
    row = int(match[2])
    if column > 16384 or row > 1048576:
        raise Refused("The cell is outside Excel's worksheet limits.")
    return column - 1, row - 1


def address(sheet, x, y):
    column = ""
    while x >= 0:
        x, n = divmod(x, 26)
        column = chr(65 + n) + column
        x -= 1
    return f"{sheet}!{column}{y + 1}"


def cells(doc, reference, edit=False):
    name, _, a1 = reference.rpartition("!")
    if not name:
        raise Refused(f"Write {reference} as Sheet!A1.")
    if name.startswith("'") and name.endswith("'"):
        name = name[1:-1].replace("''", "'")
    if not doc.Sheets.hasByName(name):
        raise Refused(f'No sheet "{name}" in this workbook.')
    sheet = doc.Sheets.getByName(name)
    first, sep, last = a1.partition(":")
    if edit and sep:
        raise Refused("Change one cell at a time.")
    x, y = position(first)
    end_x, end_y = position(last) if sep else (x, y)
    if x > end_x or y > end_y:
        raise Refused(f"Invalid range {reference}.")
    # Ask Calc for populated areas before expanding potentially whole-sheet references.
    selection = sheet.getCellRangeByPosition(x, y, end_x, end_y)
    found = False
    for block in selection.queryContentCells(1 | 2 | 4 | 16).getRangeAddresses():
        for row in range(block.StartRow, block.EndRow + 1):
            for col in range(block.StartColumn, block.EndColumn + 1):
                found = True
                yield address(name, col, row), sheet.getCellByPosition(col, row)
    if not found:
        raise Refused(f"{reference} is empty in this workbook.")


def value(doc, cell):
    result = cell.getDataArray()[0][0]  # Errors are None, whereas .Value would silently give zero.
    if isinstance(result, float) and doc.NumberFormats.getByKey(cell.NumberFormat).Type & 1024:
        return bool(result)
    return result


UNSAFE = re.compile(r"\b(FILTER|SORT|SORTBY|UNIQUE|SEQUENCE|RANDARRAY|NOW|TODAY|RAND|RANDBETWEEN|DDE|WEBSERVICE|RTD)\s*\(", re.I)


def check_formula(text):
    match = UNSAFE.search(text or "")
    if match:
        raise Refused(f"Cannot verify {match[1].upper()} in this workbook. Use Excel to check this model.")


def inspect(path):
    # Use the source caches. Calc may recalculate or replace them during import.
    with zipfile.ZipFile(path) as package:
        names = [name.lower() for name in package.namelist()]
        if any(n.startswith(("xl/externallinks/", "xl/querytables/", "xl/macrosheets/")) for n in names):
            raise Refused("External data or Excel macro sheets prevent a reliable recalculation.")
        warnings = []
        if "xl/vbaproject.bin" in names:
            warnings.append("Macros were disabled. Results that depend on them cannot be verified.")
        if "xl/connections.xml" in names:
            connections = ET.fromstring(package.read("xl/connections.xml"))
            for connection in connections:
                db = connection.find("{*}dbPr")
                if db is None or "Data Source=$Workbook$;" not in db.get("connection", ""):
                    raise Refused("The workbook contains an external data connection.")
            warnings.append("Workbook queries were not refreshed. Verify any inputs they supply.")
        book = ET.fromstring(package.read("xl/workbook.xml"))
        links = ET.fromstring(package.read("xl/_rels/workbook.xml.rels"))
        paths = {r.get("Id"): posixpath.normpath(posixpath.join("xl", r.get("Target"))).lstrip("/") for r in links}
        for name in book.findall(".//{*}definedName"):
            check_formula(name.text)
        calc = book.find("{*}calcPr")
        props = calc.attrib if calc is not None else {}
        settings = dict(enabled=props.get("iterate") in ("true", "1"),
                        count=int(props.get("iterateCount", 100)), epsilon=float(props.get("iterateDelta", 0.001)))
        formulas = {}
        booleans = set()  # Calc imports literal OOXML booleans as =TRUE() or =FALSE().
        for sheet in book.findall("./{*}sheets/{*}sheet"):
            key = next(v for k, v in sheet.attrib.items() if k.endswith("}id"))
            saved = formulas[sheet.get("name")] = []
            with package.open(paths[key]) as stream:
                for _, row in ET.iterparse(stream):
                    if not row.tag.endswith("}row"):
                        continue
                    for cell in row:
                        formula = cell.find("{*}f")
                        if formula is None:
                            if cell.get("t") == "b":
                                booleans.add(address(sheet.get("name"), *position(cell.get("r"))))
                            continue
                        if formula.get("t") == "dataTable":
                            raise Refused("An Excel what-if data table cannot be checked in Calc.")
                        check_formula(formula.text)
                        raw = cell.findtext("{*}v")
                        kind = cell.get("t", "n")
                        cached = raw if kind == "str" else None
                        if raw:
                            cached = float(raw) if kind == "n" else raw == "1" if kind == "b" else raw
                        saved.append((*position(cell.get("r")), cached, kind))
                    row.clear()
        return formulas, settings, warnings, booleans


def baseline(doc, formulas, original):
    total = matching = 0
    different = dict(count=0, cells=[])
    missing = dict(count=0, cells=[])
    # Read dense blocks across the UNO bridge, bounding the area even on sparse sheets.
    for sheet, saved in formulas.items():
        source = doc.Sheets.getByName(sheet)
        start = 0
        while start < len(saved):
            left, top = right, bottom = saved[start][:2]
            end = start
            while end < len(saved):
                x, y = saved[end][:2]
                if (max(right, x) - min(left, x) + 1) * (max(bottom, y) - min(top, y) + 1) > 32768:
                    break
                left, top = min(left, x), min(top, y)
                right, bottom = max(right, x), max(bottom, y)
                end += 1
            block = source.getCellRangeByPosition(left, top, right, bottom).getDataArray()
            for x, y, old, kind in saved[start:end]:
                total += 1
                new = block[y - top][x - left]
                key = address(sheet, x, y)
                if kind == "b" and new in (0.0, 1.0):
                    new = bool(new)
                unchecked = old is None or kind == "e" or new is None
                original[key] = (old, new, unchecked)
                if unchecked:
                    missing["count"] += 1
                    if len(missing["cells"]) < 20:
                        missing["cells"].append(key)
                elif old == new or isinstance(old, float) and isinstance(new, float) and math.isclose(old, new, rel_tol=1e-6, abs_tol=1e-9):
                    matching += 1
                else:
                    different["count"] += 1
                    if len(different["cells"]) < 20:
                        different["cells"].append(dict(cell=key, saved=old, calculated=new))
            start = end
        saved.clear()  # Keep only the indexed values for later reads.
    return dict(formulas=total, matching=matching, different=different, notCalculated=missing)


def errors(doc):
    for sheet in doc.Sheets:
        ranges = sheet.queryFormulaCells(4).getRangeAddresses()
        if ranges:
            block = ranges[0]
            cell = sheet.getCellByPosition(block.StartColumn, block.StartRow)
            ref = address(sheet.Name, block.StartColumn, block.StartRow)
            if cell.Error == 523:
                return f"The iteration did not settle at {ref} (Calc error 523)."
            if cell.Error == 522:
                return f"Circular reference at {ref} (Calc error 522). Check the workbook's iteration settings."
            return f"Calc reported an error at {ref} ({cell.String}, code {cell.Error})."


def apply(doc, changes, settings, booleans, scenario):
    edits = []
    for ref, new in changes:
        key, cell = next(cells(doc, ref, edit=True))
        old = value(doc, cell)
        change = {"cell": key, "from": old, "to": new}
        if cell.Type.value == "FORMULA" and key not in booleans:
            if not scenario or cell.Formula.startswith("{="):
                raise Refused(f"{key} contains a formula. Change a typed input instead.")
            change["replacedFormula"] = True
        if isinstance(new, str):
            if isinstance(old, (float, bool)):
                raise Refused(f"{key} holds a number. Give a number or an Excel date serial.")
            cell.String = new
        elif isinstance(new, bool):
            cell.NumberFormat = doc.NumberFormats.getStandardFormat(1024, uno.createUnoStruct("com.sun.star.lang.Locale"))
            cell.Value = float(new)
        else:
            if isinstance(old, bool):
                raise Refused(f"{key} holds a logical value. Give it true or false.")
            cell.Value = float(new)
        if value(doc, cell) != new or cell.Type.value == "FORMULA":
            raise Refused(f"Calc did not retain the requested literal at {key}.")
        edits.append(change)
    if changes:
        calculate(doc, settings)
    return edits


def read(doc, references, original, booleans, problem):
    outputs = {}
    for ref in references:
        for key, cell in cells(doc, ref):
            if len(outputs) >= 200:
                raise Refused("Ask for at most 200 output cells.")
            current = value(doc, cell)
            formula = cell.Type.value == "FORMULA" and key not in booleans
            saved, calculated, unchecked = original.get(
                key, (None, None, True) if formula else (current, current, False))
            item = outputs[key] = dict(cell=key, saved=saved, calculated=calculated, value=current)
            if formula:
                item["formula"] = cell.Formula
            if unchecked:
                item["note"] = "No comparable saved result."
            if problem:
                item["problem"] = cell.String if cell.Error else problem
    return list(outputs.values())


def run(desktop, path, request, session, formulas, settings, warnings, booleans):
    with opened(desktop, path, settings) as doc:
        if list(doc.Sheets.ElementNames) != list(formulas):
            raise Refused("Calc and the workbook disagree on which sheets are present.")
        iteration = calculate(doc, settings)
        original = {}
        report = baseline(doc, formulas, original)
        if report["notCalculated"]["count"]:
            warnings.append("Some formula results cannot be checked against the file. Treat these results as unverified.")
        problem = errors(doc)
        if not problem and report["different"]["count"]:
            problem = "The recalculated baseline does not match the workbook's saved results."
        if problem:
            warnings.append(problem + " Changed results are withheld.")
        result = dict(engine="LibreOffice Calc", sheets=list(formulas), iteration=iteration, **report,
                      changes=[], scenarios=[], warnings=warnings, reused=False)
        while True:
            if session and request["scenarios"]:
                raise Refused("Run independent scenarios outside the working copy.")
            if request["changes"]:
                if problem:
                    raise Refused(problem + " No edits were applied.")
                edits = apply(doc, request["changes"], settings, booleans, False)
                issue = errors(doc)
                if issue:
                    raise Refused(issue + " No edits were retained.")
                for edit in edits:
                    original.setdefault(edit["cell"], (edit["from"], edit["from"], False))
                result["changes"].extend(edits)
            result["outputs"] = read(doc, request["outputs"], original, booleans, problem)
            if not session:
                break
            respond(result)
            line = sys.stdin.buffer.readline()
            if not line:
                return
            request = json.loads(line)
            result["reused"] = True

    scenarios = result["scenarios"]
    for changeset in request["scenarios"]:
        if problem:
            scenarios.append(dict(problem=problem))
            continue
        with opened(desktop, path, settings) as doc:
            calculate(doc, settings)
            edits = apply(doc, changeset, settings, booleans, True)
            issue = errors(doc)
            if issue:
                scenarios.append(dict(changes=edits, problem=issue))
                continue
            results = {item["cell"]: value(doc, next(cells(doc, item["cell"]))[1]) for item in result["outputs"]}
            scenarios.append(dict(changes=edits, results=results))
    return result


def respond(result):
    print(json.dumps(result, allow_nan=False, separators=(",", ":")), flush=True)


def main():
    ext = sys.argv[1].lower().lstrip(".")
    if ext not in ("xlsx", "xlsm", "xltx", "xltm"):
        raise Refused("Choose an Excel workbook.")
    session = sys.argv[2:] == ["--session"]
    request = json.loads(sys.stdin.buffer.readline())
    with tempfile.TemporaryDirectory(prefix="calc-") as folder:
        root = Path(folder).resolve()
        path = root / ("input." + ext)
        with path.open("wb") as output:
            if session:
                remaining = request["byteLength"]
                while remaining > 0:
                    chunk = sys.stdin.buffer.read(min(remaining, 65536))
                    if not chunk:
                        raise Refused("The workbook transfer was incomplete.")
                    output.write(chunk)
                    remaining -= len(chunk)
            else:
                shutil.copyfileobj(sys.stdin.buffer, output)
        source = inspect(path)
        with office(root, session) as desktop:
            result = run(desktop, path, request, session, *source)
        if not session:
            respond(result)


if __name__ == "__main__":
    try:
        main()
    except Refused as error:
        respond(dict(refused=str(error)))
    except Exception:
        respond(dict(refused="Calc could not safely process this workbook. Check the file and component."))
