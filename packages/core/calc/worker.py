"""One private LibreOffice process per document. Only stdin contains user data."""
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
def office(root):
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
            if process.poll() is None:
                process.kill()
                process.wait()


def load(desktop, path, **options):
    return desktop.loadComponentFromURL(path.as_uri(), "_blank", 0, properties(
        Hidden=True, Silent=True, AsTemplate=False, **options,
        MacroExecutionMode=uno.getConstantByName("com.sun.star.document.MacroExecMode.NEVER_EXECUTE"),
        UpdateDocMode=uno.getConstantByName("com.sun.star.document.UpdateDocMode.NO_UPDATE")))


@contextlib.contextmanager
def opened(desktop, path, settings):
    # Calc ignores number format changes in read-only mode. This file is the temporary copy.
    doc = load(desktop, path, ReadOnly=False)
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
    if not sep:
        yield address(sheet.Name, x, y), sheet.getCellByPosition(x, y)
        return
    # Ask Calc for populated areas before expanding potentially whole-sheet references.
    selection = sheet.getCellRangeByPosition(x, y, end_x, end_y)
    for block in selection.queryContentCells(1 | 2 | 4 | 16).getRangeAddresses():
        for row in range(block.StartRow, block.EndRow + 1):
            for col in range(block.StartColumn, block.EndColumn + 1):
                yield address(name, col, row), sheet.getCellByPosition(col, row)


def value(doc, cell):
    result = cell.getDataArray()[0][0]  # Errors are None, whereas .Value would silently give zero.
    if isinstance(result, float) and doc.NumberFormats.getByKey(cell.NumberFormat).Type & 1024:
        return bool(result)
    return result


UNSAFE = re.compile(r"\b(DDE|WEBSERVICE|RTD)\s*\(", re.I)
VOLATILE = re.compile(r"\b(NOW|TODAY|RAND|RANDBETWEEN|RANDARRAY)\s*\(", re.I)
DYNAMIC = re.compile(r"\b(?:_xlfn\.)?(?:_xlws\.)?(FILTER|SORT|SORTBY|UNIQUE|SEQUENCE|RANDARRAY)\s*\(", re.I)
SPILL = "Calc can repeat or omit values when dynamic arrays resize. Spill results and dependent totals are unverified."
TABLE = "Excel what-if data table values and dependent totals are unverified."
EMPTY_TABLE = "Calc returned a blank for a saved Excel what-if data table result."


def check_formula(text, volatile):
    match = UNSAFE.search(text or "")
    if match:
        raise Refused(f"Cannot verify {match[1].upper()} in this workbook. Use Excel to check this model.")
    volatile.update(fn.upper() for fn in VOLATILE.findall(text or ""))


def inspect(path):
    # Use the source caches. Calc may recalculate or replace them during import.
    with zipfile.ZipFile(path) as package:
        names = [name.lower() for name in package.namelist()]
        if any(n.startswith(("xl/externallinks/", "xl/querytables/", "xl/macrosheets/")) for n in names):
            raise Refused("External data or Excel macro sheets prevent a reliable recalculation.")
        warnings = []
        vba = "xl/vbaproject.bin" in names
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
        volatile = set()
        risks = {SPILL: [], TABLE: []}
        for name in book.findall(".//{*}definedName"):
            check_formula(name.text, volatile)
            if DYNAMIC.search(name.text or "") and SPILL not in warnings:
                warnings.append(SPILL)
        calc = book.find("{*}calcPr")
        props = calc.attrib if calc is not None else {}
        settings = dict(enabled=props.get("iterate") in ("true", "1"),
                        count=int(props.get("iterateCount", 100)), epsilon=float(props.get("iterateDelta", 0.001)))
        formulas = {}
        booleans = set()  # Calc imports literal OOXML booleans as =TRUE() or =FALSE().
        for sheet in book.findall("./{*}sheets/{*}sheet"):
            key = next(v for k, v in sheet.attrib.items() if k.endswith("}id"))
            name = sheet.get("name")
            saved = formulas[name] = []
            tables = []
            row_number = 0
            with package.open(paths[key]) as stream:
                for _, row in ET.iterparse(stream):
                    if not row.tag.endswith("}row"):
                        continue
                    # OOXML permits both row and cell addresses to be implicit.
                    row_number = int(row.get("r", row_number + 1))
                    x, y = -1, row_number - 1
                    for cell in row.findall("{*}c"):
                        ref = cell.get("r")
                        x, y = position(ref) if ref else (x + 1, y)
                        formula = cell.find("{*}f")
                        if formula is None:
                            if cell.get("t") == "b":
                                booleans.add(address(name, x, y))
                            # Only the top left of a what-if table carries a formula in the file.
                            if not tables:
                                continue
                            if not any(left <= x <= right and top <= y <= bottom for left, top, right, bottom in tables):
                                continue
                            table = True
                        else:
                            text = formula.text or ""
                            check_formula(text, volatile)
                            extent = formula.get("ref") or ref or address("", x, y)[1:]
                            table = formula.get("t") == "dataTable"
                            if table:
                                risks[TABLE].append((name, extent))
                                tables.append((x, y, *position(extent.split(":")[-1])))
                            elif DYNAMIC.match(text) or (formula.get("t") == "array" and DYNAMIC.search(text)):
                                risks[SPILL].append((name, extent))
                        raw = cell.findtext("{*}v")
                        kind = cell.get("t", "n")
                        cached = raw if kind == "str" else None
                        if raw:
                            cached = float(raw) if kind == "n" else raw == "1" if kind == "b" else raw
                        saved.append((x, y, cached, "table" if table else kind))
                    if tables:
                        tables = [area for area in tables if area[3] >= row_number]
                    row.clear()
        if volatile:
            warnings.append(", ".join(sorted(volatile)) + " can change with time or recalculation.")
        for note, ranges in risks.items():
            if ranges and note not in warnings:
                warnings.append(note)
        return formulas, settings, warnings, booleans, risks, vba


NO_SAVED = "No comparable baseline result."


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
                blank = kind == "table" and old not in (None, "") and new == ""
                if blank or old is None or kind == "e" or new is None:
                    note = EMPTY_TABLE if blank else NO_SAVED
                    missing["count"] += 1
                    if len(missing["cells"]) < 20:
                        missing["cells"].append(key)
                elif old == new or isinstance(old, float) and isinstance(new, float) and math.isclose(old, new, rel_tol=1e-6, abs_tol=1e-9):
                    note = None
                    matching += 1
                else:
                    note = "The recalculated baseline differs from the saved result."
                    different["count"] += 1
                    if len(different["cells"]) < 20:
                        different["cells"].append(dict(cell=key, saved=old, calculated=new))
                original[key] = (old, new, note)
            start = end
        saved.clear()  # Keep only the indexed values for later reads.
    return dict(formulas=total, matching=matching, different=different, notCalculated=missing)


def error_at(ref, cell):
    code = cell.Error
    if code == 523:
        return f"The iteration did not settle at {ref} (Calc error 523)."
    if code == 522:
        return f"Circular reference at {ref} (Calc error 522). Check the workbook's iteration settings."
    if code:
        return f"Calc reported an error at {ref} ({cell.String}, code {code})."


def errors(doc):
    for sheet in doc.Sheets:
        ranges = sheet.queryFormulaCells(4).getRangeAddresses()
        if ranges:
            block = ranges[0]
            cell = sheet.getCellByPosition(block.StartColumn, block.StartRow)
            ref = address(sheet.Name, block.StartColumn, block.StartRow)
            return error_at(ref, cell)


def apply(doc, changes, settings, booleans):
    # Resolve aliases before checking coverage. Only the final literal for each cell matters.
    pending = {}
    for ref, new in changes:
        key, cell = next(cells(doc, ref, edit=True))
        pending[key] = cell, new

    edits = []
    protected = set()
    for key, (cell, new) in pending.items():
        change = {"cell": key, "from": value(doc, cell), "to": new}
        if cell.Type.value == "FORMULA":
            # A Boolean cached at an array follower can look like a literal in OOXML.
            matrix = cell.Formula.startswith("{=")
            if matrix or key not in booleans:
                change["replacedFormula"] = True
            if matrix:
                cursor = cell.Spreadsheet.createCursorByRange(cell)
                cursor.collapseToCurrentArray()
                area = cursor.RangeAddress
                protected.add((cell.Spreadsheet.Name, area.StartColumn, area.StartRow, area.EndColumn, area.EndRow))
        edits.append(change)

    for sheet, left, top, right, bottom in protected:
        if any(address(sheet, x, y) not in pending
               for y in range(top, bottom + 1) for x in range(left, right + 1)):
            raise Refused(f"Cannot replace part of a multi-cell array at {address(sheet, left, top)}. "
                          "Change its inputs or supply the entire array.")
    for key, (cell, new) in pending.items():
        if isinstance(new, str):
            cell.String = new
        else:
            logical = bool(doc.NumberFormats.getByKey(cell.NumberFormat).Type & 1024)
            if logical != isinstance(new, bool):
                kind = 16 if logical else 1024
                cell.NumberFormat = doc.NumberFormats.getStandardFormat(kind, uno.createUnoStruct("com.sun.star.lang.Locale"))
            cell.Value = float(new)
        actual = value(doc, cell)
        if actual != new or isinstance(actual, bool) != isinstance(new, bool) or cell.Type.value == "FORMULA":
            raise Refused(f"Calc did not retain the requested literal at {key}.")
    if edits:
        calculate(doc, settings)
    return edits


def unverified(doc, risks):
    # Query Calc once per feature, including cells downstream of the declared ranges.
    affected = []
    for note, ranges in risks.items():
        if not ranges:
            continue
        roots = doc.createInstance("com.sun.star.sheet.SheetCellRanges")
        roots.addRangeAddresses(tuple(doc.Sheets.getByName(name).getCellRangeByName(ref).RangeAddress
                                      for name, ref in ranges), False)
        affected.append((note, roots.queryDependents(True)))
    return affected


def read(doc, references, original, booleans, risks, ran):
    outputs = {}
    affected = unverified(doc, risks) if references else []
    for ref in references:
        for key, cell in cells(doc, ref):
            problem = error_at(key, cell)
            current = None if problem else value(doc, cell)
            formula = cell.Type.value == "FORMULA" and key not in booleans
            saved, calculated, note = original.get(
                key, (None, None, NO_SAVED) if formula or ran else (current, current, None))
            if note == EMPTY_TABLE and current == "":
                problem, current = EMPTY_TABLE, None
            item = outputs[key] = dict(cell=key, saved=saved, calculated=calculated, value=current)
            for warning, areas in affected:
                if areas.queryIntersection(cell.RangeAddress).getCount():
                    item.setdefault("unverified", []).append(warning)
            if formula:
                item["formula"] = cell.Formula
            if note and note != problem:
                item["note"] = note
            if problem:
                item["problem"] = problem
    return list(outputs.values())


def modules(doc):
    # Imported module names only. Neither inspect VBA source nor browse application libraries.
    try:
        libraries = doc.BasicLibraries
        project = libraries.ProjectName
        if project.isidentifier() and libraries.hasByName(project) and not libraries.isLibraryLink(project):
            libraries.loadLibrary(project)
            return list(libraries.getByName(project).ElementNames)
    except Exception:
        pass  # An unavailable VBA project must not prevent ordinary modelling.
    return []


def invoke(doc, name, settings):
    # NEVER_EXECUTE prevents autoruns but does not prevent explicit calls. Core sends a
    # routine only for the exact approved bytes. Build the document-local URI here.
    module, _, procedure = name.partition(".")
    if not module.isidentifier() or not procedure.isidentifier() or module not in modules(doc):
        return dict(name=name, status="unavailable")
    project = doc.BasicLibraries.ProjectName
    try:
        script = doc.getScriptProvider().getScript(
            f"vnd.sun.star.script:{project}.{module}.{procedure}?language=Basic&location=document")
        value = script.invoke((), (), ())[0]
        result = dict(name=name, status="returned")
        if isinstance(value, (bool, int, str)) or isinstance(value, float) and math.isfinite(value):
            result["returnValue"] = value
    except Exception:
        result = dict(name=name, status="failed")
    calculate(doc, settings)
    return result


def run(desktop, path, request, session, formulas, settings, warnings, booleans, risks, vba):
    progress(request, "Opening workbook")
    with opened(desktop, path, settings) as doc:
        if list(doc.Sheets.ElementNames) != list(formulas):
            raise Refused("Calc and the workbook disagree on which sheets are present.")
        progress(request, "Calculating baseline")
        iteration = calculate(doc, settings)
        original = {}
        progress(request, "Checking saved results")
        report = baseline(doc, formulas, original)
        if report["notCalculated"]["count"]:
            warnings.append("Some formula results could not be checked against the file and remain unverified.")
        if report["different"]["count"]:
            warnings.append("Some recalculated values differ from the saved baseline. Affected results are unverified.")
        result = dict(engine="LibreOffice Calc", sheets=list(formulas), iteration=iteration, **report,
                      changes=[], scenarios=[], reused=False)
        if vba:
            result["macroModules"] = modules(doc)
        effective = {}
        while True:
            if session and request["scenarios"]:
                raise Refused("Run independent scenarios outside the working copy.")
            if request["changes"]:
                progress(request, "Recalculating assumptions")
                for edit in apply(doc, request["changes"], settings, booleans):
                    original.setdefault(edit["cell"], (edit["from"], edit["from"], None))
                    effective.setdefault(edit["cell"], edit)["to"] = edit["to"]
                result["changes"] = list(effective.values())
                if "macro" in result:
                    result["macro"] = dict(name=result["macro"]["name"], status="stale")
            routine = request.get("macro") if vba else None
            if routine and not request["scenarios"]:
                progress(request, f"Running {routine}")
                result["macro"] = invoke(doc, routine, settings)
            # Refresh only after a calculation. A later edit may fix an error.
            if request["changes"] or routine or not result["reused"]:
                issue = errors(doc)
                result["warnings"] = warnings + ([issue] if issue else [])
                if vba:
                    macro = result.get("macro")
                    if routine and request["scenarios"]:
                        note = "Only scenarios request a macro. Check each status before relying on results."
                    elif not macro:
                        note = "Macros were disabled. A solver must run again after reopening to restore its results."
                    elif macro["status"] == "stale":
                        note = "Assumptions changed since the last macro call. Run the required routine again."
                    else:
                        note = f"Macro {macro['name']} {macro['status']}."
                    result["warnings"].insert(0, note + " Macro-dependent values may be stale and are unverified.")
            result["outputs"] = read(doc, request["outputs"], original, booleans, risks, "macro" in result)
            if not session:
                break
            respond(result)
            line = sys.stdin.buffer.readline()
            if not line:
                return
            request = json.loads(line)
            result["reused"] = True

    scenarios = result["scenarios"]
    for index, changeset in enumerate(request["scenarios"], 1):
        progress(request, f"Calculating scenario {index} of {len(request['scenarios'])}")
        # A routine may save its document. Reopening that file would carry the
        # previous scenario's edits into the next one.
        with contextlib.ExitStack() as case:
            source = path
            if routine:
                folder = case.enter_context(tempfile.TemporaryDirectory(dir=path.parent))
                source = shutil.copyfile(path, Path(folder) / path.name)
            doc = case.enter_context(opened(desktop, source, settings))
            calculate(doc, settings)
            edits = apply(doc, changeset, settings, booleans)
            scenario = dict(changes=edits, results={})
            if routine:
                scenario["macro"] = invoke(doc, routine, settings)
            if issue := errors(doc):
                scenario["problem"] = issue
            # A scenario can populate cells that were blank in the original range.
            for item in read(doc, request["outputs"], original, booleans, risks, bool(routine)):
                key = item["cell"]
                scenario["results"][key] = item["value"]
                if "unverified" in item:
                    scenario.setdefault("unverified", []).append(key)
                if "problem" in item:
                    scenario.setdefault("errors", {})[key] = item["problem"]
            scenarios.append(scenario)
    return result


def progress(request, stage):
    if request.get("progress"):
        respond(dict(progress=stage))


def respond(result):
    print(json.dumps(result, allow_nan=False, separators=(",", ":")), flush=True)


def preview():
    with tempfile.TemporaryDirectory(prefix="writer-") as folder:
        root = Path(folder).resolve()
        path = root / "input.docx"
        with path.open("wb") as output:
            shutil.copyfileobj(sys.stdin.buffer, output)
        # DOCX and DOCM share the same OOXML reader. Don't auto-detect other formats.
        with zipfile.ZipFile(path) as package:
            package.getinfo("word/document.xml")
        pdf = root / "preview.pdf"
        with office(root) as desktop:
            doc = load(desktop, path, ReadOnly=True, FilterName="Office Open XML Text")
            try:
                doc.storeToURL(pdf.as_uri(), properties(FilterName="writer_pdf_Export"))
            finally:
                doc.close(True)
        with pdf.open("rb") as source:
            shutil.copyfileobj(source, sys.stdout.buffer)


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
        progress(request, "Checking workbook")
        source = inspect(path)
        with office(root) as desktop:
            result = run(desktop, path, request, session, *source)
        if not session:
            respond(result)


if __name__ == "__main__":
    if sys.argv[1:] == ["--word-preview"]:
        preview()
        sys.exit(0)
    try:
        main()
    except Refused as error:
        respond(dict(refused=str(error)))
    except Exception:
        respond(dict(refused="Calc could not safely process this workbook. Check the file and component."))
