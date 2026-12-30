"""Stage the pinned, private LibreOffice engine. Only the owner build reads the network."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile

VERSION = "26.8.4.1"
MIRROR = f"https://github.com/Windrvnner-OSS/opendiligence/releases/download/libreoffice-{VERSION}"
SOURCE = f"https://download.documentfoundation.org/libreoffice/src/{VERSION.rpartition('.')[0]}"
ARCHIVES = {
    "linux": (f"deb/x86_64/LibreOffice_{VERSION}_Linux_x86-64_deb.tar.gz", 222768289,
              "85f94dd96f82406b84270e3818666ef3a906a5963105fcf4c8e7724d3e6bff75"),
    "win32": (f"win/x86_64/LibreOffice_{VERSION}_Win_x86-64.msi", 376360960,
              "ee44cbdb322e78eb730ccc4f6a3363443f71918b8ac7970dd3297a44da4588db"),
    "darwin": (f"mac/aarch64/LibreOffice_{VERSION}_MacOS_aarch64.dmg", 301958954,
               "1629464ee5531ffc20f22a9136ec0161931de99d79ca0013e5cab547117dcf5d"),
}


def linux(archive, work, dest):
    # TDF's Calc, Writer, English, URE and PyUNO packages and their declared dependencies.
    # Extract data only. No package registration, maintainer scripts or update service.
    packages = {
        "libobasis26.8-" + name for name in ("calc", "writer", "core", "images", "ooofonts", "pyuno", "en-us")
    } | {"libreoffice26.8", "libreoffice26.8-calc", "libreoffice26.8-writer", "libreoffice26.8-ure", "libreoffice26.8-en-us"}
    with tarfile.open(archive, "r|gz") as inputs:
        for member in inputs:
            name = Path(member.name).name
            package = name.partition("_")[0]
            if package in packages and name == f"{package}_{VERSION}-1_amd64.deb":
                subprocess.run(["dpkg-deb", "--extract", "-", work], input=inputs.extractfile(member).read(), check=True)
                packages.remove(package)
    if packages:
        raise ValueError(f"Incomplete Calc archive, missing {sorted(packages)}")
    shutil.move(work / "opt/libreoffice26.8", dest)


def windows(archive, work, dest):
    # An administrative image extracts the MSI on the builder only. No product is
    # installed, registered, downloaded or repaired on the owner's computer.
    image = work / "image"
    subprocess.run(["msiexec.exe", "/a", archive, "/qn", f"TARGETDIR={image}"], check=True)
    binary, = image.rglob("program/soffice.bin")
    # Ignore the administrative MSI itself and files intended for Windows system directories.
    for name in ("program", "share", "presets", "license.txt", "LICENSE.html", "NOTICE", "CREDITS.fodt"):
        src = binary.parent.parent / name
        if src.exists():
            shutil.move(src, dest / name)
    # Keep the locale/format registry, filters and English UI. Omit optional
    # dictionaries, Wiki Publisher, NLP Solver and other UI translations to
    # fit the Windows installer's 2 GiB, 32,768-header limit.
    shutil.rmtree(dest / "share/extensions")
    for locale in (dest / "program/resource").iterdir():
        if locale.is_dir() and locale.name.split("_")[0] != "en":
            shutil.rmtree(locale)
    # Windows Installer maps both ARM64 and x64 VC libraries to System64. Use
    # the unique x64 cabinet IDs, not a machine-wide runtime or a possibly
    # overwritten DLL from the administrative image. The runner includes 7-Zip.
    crt = work / "crt"
    subprocess.run(["7z.exe", "e", "-y", f"-o{crt}", archive, "*.dll_amd64.*"], check=True)
    libraries = list(crt.glob("*.dll_amd64.*"))
    if len(libraries) != 10:
        raise ValueError("Unexpected x64 runtime in the LibreOffice MSI")
    for dll in libraries:
        shutil.move(dll, dest / "program" / dll.name.partition("_amd64.")[0])
    # Run CPython directly beside its matching python313.dll, without a launcher child.
    shutil.copy2(dest / "program/python-core-3.13.18/bin/python.exe", dest / "program/calc-python.exe")


def macos(archive, work, dest):
    # Keep the vendor-signed nested bundle intact, including framework symlinks.
    mount = work / "mounted"
    subprocess.run(["hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, archive], check=True)
    app = dest / "LibreOffice.app"
    try:
        subprocess.run(["ditto", mount / app.name, app], check=True)
    finally:
        subprocess.run(["hdiutil", "detach", mount], check=True)
    subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)


def manifest(dest, digest):
    mac = "LibreOffice.app/Contents"
    python = {
        "linux": "program/python.bin",
        "win32": "program/calc-python.exe",
        "darwin": f"{mac}/Frameworks/LibreOfficePython.framework/Versions/3.13/bin/python3.13",
    }[sys.platform]
    program = f"{mac}/MacOS" if sys.platform == "darwin" else "program"
    resources = dest / mac / "Resources" if sys.platform == "darwin" else dest
    soffice = {"darwin": "soffice", "linux": "soffice.bin", "win32": "soffice.bin"}[sys.platform]
    for path in (dest / python, dest / program / soffice, resources / "NOTICE", resources / "LICENSE.html"):
        if not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Missing Calc runtime file {path}")
    files, links = {}, {}
    for path in dest.rglob("*"):
        name = path.relative_to(dest).as_posix()
        if path.is_symlink():
            target = path.readlink()
            if target.is_absolute() or not path.resolve(strict=True).is_relative_to(dest.resolve()):
                raise ValueError(f"External Calc link {name}")
            links[name] = target.as_posix()
        elif path.is_file() and name != "manifest.json":
            files[name] = digest(path)
    return dict(python=python, program=program, files=files, links=links)


def seal(dest, worker, digest):
    # -I ignores PYTHONHOME and PYTHONPATH. Keep CPython's module search path
    # relative to the private binary and do not enable system/site packages.
    if sys.platform != "darwin":
        pth = "python313._pth" if sys.platform == "win32" else "python.bin._pth"
        (dest / "program" / pth).write_text("python-core-3.13.18/lib\npython-core-3.13.18/lib/lib-dynload\n.\n")
    shutil.copy2(worker, dest / "worker.py")
    (dest / "SOURCES.txt").write_text(
        f"LibreOffice {VERSION} by The Document Foundation and contributors\n"
        "LibreOffice is available under the Mozilla Public License 2.0.\n"
        "See LICENSE.html and NOTICE in this folder (on macOS, LibreOffice.app/Contents/Resources)\n"
        "for the full licenses and third-party acknowledgments.\n"
        "This app packages upstream executables with a private Python search path on Windows and Linux.\n"
        f"Corresponding source and build instructions: {SOURCE}/libreoffice-{VERSION}.tar.xz\n"
        f"Companion sources (dictionaries, translations and help): {SOURCE}/\n"
        "Third-party source archives listed in download.lst: https://dev-www.libreoffice.org/src/\n",
        encoding="utf-8",
    )
    (dest / "manifest.json").write_text(json.dumps(manifest(dest, digest), sort_keys=True) + "\n", encoding="utf-8")


def stage(work, engines, worker, download, digest):
    dest = engines / "calc"
    directory = work / "calc"
    directory.mkdir()
    if not dest.exists():
        name, size, sha = ARCHIVES[sys.platform]
        data = download(f"{MIRROR}/{Path(name).name}", size)
        if len(data) != size or hashlib.sha256(data).hexdigest() != sha:
            raise ValueError(f"Unexpected LibreOffice archive {name}")
        archive = directory / Path(name).name
        archive.write_bytes(data)
        del data
        if sys.platform == "linux":
            linux(archive, directory, dest)
        else:
            dest.mkdir()
            if sys.platform == "darwin":
                macos(archive, directory, dest)
            else:
                windows(archive, directory, dest)
        seal(dest, worker, digest)

    pin = dest / "manifest.json"
    spec = json.loads(pin.read_text(encoding="utf-8"))
    if manifest(dest, digest) != spec or spec["files"]["worker.py"] != digest(worker):
        raise ValueError("Cached Calc engine differs from its manifest or current worker")
    preflight(dest.resolve(), spec, worker, directory)
    return digest(pin)


def preflight(dest, spec, worker, temp):
    # Exercise the same isolated private interpreter and UNO connection as Core,
    # including native library loading. Fail the package before compiling the CLI.
    temp = temp.resolve()
    env = dict(HOME=str(temp), TEMP=str(temp), TMP=str(temp), TMPDIR=str(temp))
    if sys.platform == "win32":
        env.update(SystemRoot=os.environ["SystemRoot"], USERPROFILE=str(temp))
    if sys.platform == "linux":
        env["LD_LIBRARY_PATH"] = str(dest / spec["program"])
    python = [dest / spec["python"], "-I", "-S", "-B"]
    subprocess.run([*python, "-c", """
from pathlib import Path
import encodings, sys
root = Path(sys.argv[1]).resolve()
if not Path(encodings.__file__).resolve().is_relative_to(root):
    raise SystemExit("The Python standard library escaped the private Calc runtime")
""", dest], cwd=temp, env=env, check=True, timeout=20)
    source = worker.parents[1] / "test/fixtures/xlsx/financial-model.xlsx"
    request = dict(outputs=["Forecast!A4"], changes=[], scenarios=[[["Forecast!A1", 2000]]])
    result = subprocess.run([*python, dest / "worker.py", "xlsx"], cwd=temp, env=env, check=True,
                            input=json.dumps(request).encode() + b"\n" + source.read_bytes(),
                            stdout=subprocess.PIPE, timeout=90)
    report = json.loads(result.stdout)
    if report.get("scenarios", [{}])[0].get("results", {}).get("Forecast!A4") != 4000:
        raise ValueError(f"Private Calc failed the forecasting check: {report}")

    memo = worker.parents[1] / "test/fixtures/office/memo.docx"
    preview = subprocess.run([*python, dest / "worker.py", "--word-preview"], cwd=temp, env=env, check=True,
                             input=memo.read_bytes(), stdout=subprocess.PIPE, timeout=90)
    if not preview.stdout.startswith(b"%PDF-") or not preview.stdout.rstrip().endswith(b"%%EOF"):
        raise ValueError("Private Writer failed to export the Word preview")
