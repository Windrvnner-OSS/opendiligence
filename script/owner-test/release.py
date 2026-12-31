"""Check, publish or verify one platform of the shared beta release."""
import base64
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import struct
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import quote
from zipfile import ZipFile

from package_metadata import ARCHIVE_CHECK, CALC_CHECK, PACKAGE_VERSION, package_name, service_version

REPO = "Windrvnner-OSS/opendiligence"
PREFIX = f"repos/{REPO}"
NUMBER, _, RC = PACKAGE_VERSION.partition("-rc.")
TAG = f"v{PACKAGE_VERSION}" if RC else f"v{PACKAGE_VERSION}-beta"
TITLE = f"OpenDiligence v{NUMBER} RC{RC}" if RC else f"OpenDiligence v{NUMBER} Beta"
NOTES = Path(__file__).resolve().parents[2] / "docs/release-notes.md"
PDF = "docs/evaluations/aurora/Aurora-Comparison.pdf"
TARGETS = {
    "linux-x64": ("linux", "amd64 Debian package installed via apt"),
    "macos-arm64": ("darwin", "App ZIP extracted with ditto"),
    "windows-x64": ("win32", "x64 setup executed with --silent --dir"),
}


INSTALLERS = {package_name(*target.split("-", 1)): target for target in TARGETS}
RUN_URL = f"https://github.com/{REPO}/actions/runs/"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def call(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def api(endpoint):
    return json.loads(call("gh", "api", f"{PREFIX}/{endpoint}", stdout=subprocess.PIPE).stdout)


def pages(endpoint, selector):
    rows = call("gh", "api", "--paginate", "--jq", selector, f"{PREFIX}/{endpoint}?per_page=100", stdout=subprocess.PIPE)
    return [json.loads(row) for row in rows.stdout.splitlines()]


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def tag_commit(name):
    refs = api(f"git/matching-refs/tags/{quote(name, safe='')}")
    tag = next((item["object"] for item in refs if item["ref"] == f"refs/tags/{name}"), None)
    if tag is None:
        return None
    if tag["type"] == "tag":
        tag = api(f"git/tags/{tag['sha']}")["object"]
    require(tag["type"] == "commit" and re.fullmatch(r"[0-9a-f]{40}", tag["sha"]),
            "The release tag must identify a commit")
    return tag["sha"]


def require_jobs(run_id, target, source):
    # A verification report can be uploaded even when later checks in its job fail.
    required = {
        "client / check", "desktop / guardrails",
        "tests / unit (linux)", "tests / unit (windows)", "tests / egress (linux)",
    }
    jobs = pages(f"actions/runs/{run_id}/jobs", ".jobs[]")
    # Earlier manual runs used a second Mac for installation checks.
    if target == "macos-arm64" and any(job["name"] == "Build and verify macos-arm64" for job in jobs):
        required.add("Build and verify macos-arm64")
    else:
        required.update((f"Build {target}", f"Verify installed {target}"))
    passed = {job["name"] for job in jobs if job["head_sha"] == source and job["conclusion"] == "success"}
    require(required <= passed, f"Missing or unsuccessful checks: {', '.join(sorted(required - passed))}")


def authorized_source(mode, run_id, dispatch_sha, target):
    require(re.fullmatch(r"[1-9][0-9]*", run_id), "Expected a numeric owner test run ID")
    require(re.fullmatch(r"[0-9a-f]{40}", dispatch_sha), "Invalid dispatch commit")
    run = api(f"actions/runs/{run_id}")
    require(run["status"] == "completed" and run["head_branch"] == "dev"
            and run["event"] == "workflow_dispatch" and run["path"] == ".github/workflows/owner-test.yml"
            and (run["head_repository"] or {}).get("full_name") == REPO,
            "Expected a completed manual owner-test run on dev in this repository")
    source = run["head_sha"]
    require(re.fullmatch(r"[0-9a-f]{40}", source), "Invalid owner test commit")
    require_jobs(run_id, target, source)
    existing = tag_commit(TAG)
    require(existing or mode != "verify", f"{TAG} does not exist")
    require(not existing or existing == source, "Run must be on dev at the exact tagged commit")
    comparisons = api(f"compare/{source}...{dispatch_sha}?per_page=1")
    require(comparisons["status"] in {"ahead", "identical"}
            and comparisons["merge_base_commit"]["sha"] == source,
            "The release tag must identify the dispatched dev commit or one of its ancestors")
    # The workflow token cannot tag an old revision with different workflow files.
    warning = ""
    if not existing and source != dispatch_sha and workflow_files(source) != workflow_files(dispatch_sha):
        warning = f"Workflow files changed after this build. An owner must tag {source} as {TAG} before publishing."
        require(mode == "check", warning)
    print(f"Validated {target} jobs in run {run_id} at {source} for {TAG}", flush=True)
    return source, existing, warning


def workflow_files(sha):
    return api(f"git/trees/{sha}:.github/workflows")["sha"]


def inspect_windows(package):
    with package.open("rb") as stream:
        dos = stream.read(64)
        require(len(dos) == 64 and dos[:2] == b"MZ", "Setup has no DOS header")
        stream.seek(struct.unpack_from("<I", dos, 0x3c)[0])
        require(stream.read(6) == b"PE\0\0\x64\x86", "Setup is not a Windows x64 PE")
    # The installed verification report separately binds the executed setup and installed x64 binaries.


def inspect_linux(package):
    deb_version = PACKAGE_VERSION.replace("-", "~", 1).replace("-", ".")
    for field, expected in (("Package", "opendiligence"), ("Architecture", "amd64"), ("Version", deb_version)):
        value = call("dpkg-deb", "--field", str(package), field, stdout=subprocess.PIPE).stdout.decode().strip()
        require(value == expected, f"Unexpected Debian {field}")
    root = "usr/share/opendiligence"
    executables = {
        "usr/bin/opendiligence", f"{root}/opencode-cli",
        f"{root}/engines/office/OpenCode Office Engine/opencode-office-engine",
        f"{root}/engines/office/OpenCode Office Engine/opencode-workbook",
        f"{root}/engines/browser/OpenCode Browser Engine/opencode-browser-engine",
        f"{root}/engines/calc/program/python.bin",
        f"{root}/engines/calc/program/soffice.bin",
    }
    with subprocess.Popen(["dpkg-deb", "--fsys-tarfile", str(package)], stdout=subprocess.PIPE) as child:
        with tarfile.open(fileobj=child.stdout, mode="r|") as archive:
            found = set()
            for member in archive:
                name = member.name.removeprefix("./")
                if name not in executables:
                    continue
                require(name not in found and member.isfile() and member.mode & 0o111,
                        f"Invalid Debian executable: {name}")
                with archive.extractfile(member) as stream:
                    header = stream.read(20)
                require(header[:6] == b"\x7fELF\x02\x01" and header[18:20] == b"\x3e\x00",
                        f"Debian executable does not target amd64: {name}")
                found.add(name)
        # Drain tar padding before waiting on the producer.
        while child.stdout.read(1024 * 1024):
            pass
        require(child.wait() == 0 and found == executables, "Incomplete Debian archive")


def inspect_macos(package):
    contents = "OpenDiligence.app/Contents"
    with ZipFile(package) as archive:
        names = archive.namelist()
        require(len(names) == len(set(names)), "Duplicate paths in the macOS ZIP")
        plist = f"{contents}/Info.plist"
        with archive.open(plist) as stream:
            info = plistlib.load(stream)
        require(info.get("CFBundleIdentifier") == "app.opendiligence.desktop"
                and info.get("CFBundleExecutable") == "OpenDiligence"
                and info.get("CFBundleShortVersionString") == PACKAGE_VERSION, "Unexpected macOS app identity")
        root = f"{contents}/Resources"
        executables = [
            f"{contents}/MacOS/OpenDiligence", f"{root}/opencode-cli",
            f"{root}/engines/office/OpenCode Office Engine.app/Contents/MacOS/opencode-office-engine",
            f"{root}/engines/office/OpenCode Office Engine.app/Contents/MacOS/opencode-workbook",
            f"{root}/engines/browser/OpenCode Browser Engine.app/Contents/MacOS/opencode-browser-engine",
            f"{root}/engines/calc/LibreOffice.app/Contents/MacOS/soffice",
            f"{root}/engines/calc/LibreOffice.app/Contents/Frameworks/LibreOfficePython.framework/Versions/3.13/bin/python3.13",
        ]
        for path in executables:
            with archive.open(path) as stream:
                require(stream.read(8) == b"\xcf\xfa\xed\xfe\x0c\x00\x00\x01",
                        f"Expected arm64 executable: {path}")


def collect_package(run_id, source, workspace, target):
    package = f"OpenDiligence-{target}-{source}"
    report = f"verification-{target}-{source}"
    call("gh", "run", "download", run_id, "--repo", REPO, "--dir", str(workspace),
         "--name", package, "--name", report)
    return validate_package(workspace / package, workspace / report, source, target)


def validate_package(package_artifact, report_artifact, source, target):
    platform, installed = TARGETS[target]
    system, arch = target.split("-", 1)
    filename = package_name(system, arch)
    package = package_artifact / filename
    result = json.loads((package_artifact / "result.json").read_text())
    report = json.loads((report_artifact / "verification.json").read_text())
    require({p.name for p in package_artifact.iterdir()} == {filename, "result.json", "SHA256SUMS"}
            and {p.name for p in report_artifact.iterdir()} == {"verification.json"},
            f"Unexpected artifact contents for {target}, expected {filename}")
    require(package.is_file() and not package.is_symlink(), f"Missing regular package for {target}")
    digest = sha256(package)
    common = dict(sha=source, version=PACKAGE_VERSION, service_version=service_version(source),
                  arch=arch, package=filename, size=package.stat().st_size, sha256=digest)
    require(all(document.get(key) == value for document in (result, report) for key, value in common.items()),
            f"Manifest/report mismatch for {target}")
    require(result["size"] > 0 and result.get("publisher_signed") is False and result.get("notarized") is False
            and report.get("status") == "passed" and report.get("platform") == platform
            and report.get("verification_sha") == source,
            f"Artifact was not verified by its own native run: {target}")
    checks = {
        installed,
        "Native executable architectures, versions and embedded SHA-256 pins matched",
        "Installed desktop completed Office handshake",
        "Installed service passed fresh receipt and loopback lifecycle smoke",
        "Workbook helper corrected a cell, Office reopened the result, and a formula edit was refused",
        ARCHIVE_CHECK,
        CALC_CHECK,
    }
    require(checks <= set(report["checks"]), f"Incomplete installed verification for {target}")
    require((package_artifact / "SHA256SUMS").read_text() == f"{digest}  {filename}\n",
            f"Build checksum mismatch for {target}")
    {"linux": inspect_linux, "macos": inspect_macos, "windows": inspect_windows}[system](package)
    print(f"Validated {filename} ({result['size']} bytes, {digest})", flush=True)
    return package


def collect_pdf(tagged_sha, workspace):
    path = workspace / Path(PDF).name
    # gh api can try to transform binary output for the raw+json media type.
    # Decode the Contents API's base64 envelope for the exact tagged revision.
    item = api(f"contents/{PDF}?ref={tagged_sha}")
    require(item["type"] == "file" and item["encoding"] == "base64", "Unexpected PDF metadata")
    data = base64.b64decode("".join(item["content"].splitlines()), validate=True)
    require(len(data) == item["size"] and data.startswith(b"%PDF-"), "Invalid tagged PDF")
    path.write_bytes(data)
    return path


def current_release():
    selected = None
    for item in pages("releases", ".[]"):
        if item["tag_name"] == TAG:
            require(selected is None and item["prerelease"], f"Expected one beta prerelease for {TAG}")
            selected = item
        elif not item["draft"]:
            require(INSTALLERS.keys().isdisjoint(asset["name"] for asset in item["assets"]),
                    f"Version {PACKAGE_VERSION} is already public as {item['tag_name']}")
    return selected


def release_notes(source, runs):
    text = NOTES.read_text().replace("{version}", PACKAGE_VERSION)
    require(text.startswith(f"OpenDiligence {PACKAGE_VERSION} "), f"docs/release-notes.md is not written for {PACKAGE_VERSION}")
    for key, value in dict(tag=TAG, sha=source).items():
        text = text.replace(f"{{{key}}}", value)
    pending = "" if "macos-arm64" in runs else "The Apple silicon Mac download will follow after its installation checks pass.\n\n"
    text = text.replace("{availability}", pending)
    # Only show available installers. Retain the original test run for each platform.
    lines = [line for line in text.splitlines()
             if not any(f"][{target}]" in line and target not in runs for target in TARGETS)]
    links = [f"[{target}]: {RUN_URL}{runs[target]}" for target in sorted(runs)]
    return "\n".join([*lines, "", *links]) + "\n"


def asset_digests(item):
    digests = {}
    for asset in item["assets"]:
        name = asset["name"]
        require(name in INSTALLERS or name in {Path(PDF).name, "SHA256SUMS"}, f"Unexpected release asset: {name}")
        require(asset["state"] == "uploaded" and re.fullmatch("sha256:[0-9a-f]{64}", asset.get("digest") or ""),
                f"Missing uploaded asset digest: {name}")
        digests[name] = asset["digest"].removeprefix("sha256:")
    return digests


def sums(digests):
    return "".join(f"{digest}  {name}\n" for name, digest in sorted(digests.items()))


def prepare(item, source, run_id, package, pdf, workspace):
    digests = asset_digests(item) if item else {}
    previous = digests.pop("SHA256SUMS", None)
    if previous:
        # A retry may find its installer uploaded before the aggregate checksum was updated.
        before = {name: value for name, value in digests.items() if name != package.name}
        require(previous in {hashlib.sha256(sums(files).encode()).hexdigest() for files in (digests, before)},
                "Existing SHA256SUMS does not match the published assets")
    for path in (package, pdf):
        digest = sha256(path)
        require(digests.get(path.name, digest) == digest, f"Refusing to replace {path.name} with different bytes")
        digests[path.name] = digest
    checksums = workspace / "SHA256SUMS"
    checksums.write_text(sums(digests))
    digests[checksums.name] = sha256(checksums)

    body = (item or {}).get("body") or ""
    require(not item or f"/commit/{source}" in body, "The release notes do not identify the tested commit")
    runs = dict(re.findall(rf"^\[([a-z0-9-]+)\]: {re.escape(RUN_URL)}([1-9][0-9]*)\r?$", body, re.MULTILINE))
    runs.setdefault(INSTALLERS[package.name], run_id)
    platforms = {INSTALLERS[name] for name in digests if name in INSTALLERS}
    require(runs.keys() == platforms, "Missing or unexpected platform checks in existing release notes")
    notes = release_notes(source, runs)
    if item and item.get("immutable"):
        require(asset_digests(item) == digests and body.strip() == notes.strip(), f"{TAG} is immutable")
    return checksums, digests, notes


def verify_download(mode, item, expected, workspace):
    require(item["state"] == "uploaded" and item["size"] == expected.stat().st_size,
            f"Release asset metadata mismatch: {expected.name}")
    path = workspace / "download"
    try:
        if mode == "publish":
            call("gh", "release", "download", "--repo", REPO,
                 "--pattern", expected.name, "--output", str(path), "--", TAG)
        else:
            call("curl", "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
                 "--proto-redir", "=https", "--output", str(path),
                 f"https://github.com/{REPO}/releases/download/{TAG}/{expected.name}")
        require(sha256(path) == sha256(expected), f"Release asset bytes differ: {expected.name}")
        print(f"Verified downloaded {expected.name}", flush=True)
    finally:
        path.unlink(missing_ok=True)


def same_release(source, release_id):
    item = current_release()
    require(item and item["id"] == release_id and tag_commit(TAG) == source,
            "Tag or release changed during publication")
    return item


def verify_files(mode, item, files, digests, workspace):
    require(asset_digests(item) == digests, "Release assets are incomplete or changed")
    assets = {asset["name"]: asset for asset in item["assets"]}
    for path in files:
        verify_download(mode, assets[path.name], path, workspace)


def publish(item, source, tagged, files, digests, notes, workspace):
    if not tagged:
        call("gh", "api", f"{PREFIX}/git/refs", "-f", f"ref=refs/tags/{TAG}", "-f", f"sha={source}", "--silent")
    require(tag_commit(TAG) == source, "The release tag moved during validation")
    body = workspace / "notes.md"
    body.write_text(notes)
    if not item:
        call("gh", "release", "create", TAG, "--repo", REPO, "--draft", "--prerelease", "--verify-tag",
             "--title", TITLE, "--notes-file", str(body))
        item = current_release()
        require(item and item["draft"], "Expected the new draft release")
    existing = asset_digests(item)
    for path in files:
        if existing.get(path.name) == digests[path.name]:
            continue
        current = same_release(source, item["id"])
        require(asset_digests(current) == existing, "Assets changed during publication")
        # Never replace an installer or the shared PDF. Only the aggregate checksum changes.
        replace = ["--clobber"] if path.name == "SHA256SUMS" and path.name in existing else []
        call("gh", "release", "upload", "--repo", REPO, *replace, "--", TAG, str(path))
        existing[path.name] = digests[path.name]
    if item["draft"] or (item["body"] or "").strip() != notes.strip():
        verify_files("publish", same_release(source, item["id"]), files, digests, workspace)
        same_release(source, item["id"])
        call("gh", "release", "edit", TAG, "--repo", REPO, "--draft=false", "--notes-file", str(body), "--verify-tag")
    return item


def main(mode):
    if mode == "preflight":
        require(os.environ.get("OD_PACKAGE_VERSION"), "Enter a package version")
        for item in pages("releases", ".[]"):
            if item["draft"]:
                continue
            require(item["tag_name"] not in {TAG, f"v{PACKAGE_VERSION}"}
                    and INSTALLERS.keys().isdisjoint(asset["name"] for asset in item["assets"]),
                    f"Version {PACKAGE_VERSION} is already public as {item['tag_name']}")
        print(f"Building {TAG}")
        return
    target = os.environ["OD_TARGET"]
    require(mode in {"check", "publish", "verify"} and target in TARGETS and os.environ["GITHUB_REPOSITORY"] == REPO
            and os.environ["GITHUB_REF"] == "refs/heads/dev", "Dispatch on dev in the OpenDiligence repository")
    if mode != "verify":
        actor = os.environ["GITHUB_TRIGGERING_ACTOR"]
        require(api(f"collaborators/{quote(actor, safe='')}/permission")["permission"] == "admin",
                "Only an owner of the repository can publish")
    run_id = os.environ["OD_RELEASE_RUN"]
    source, tagged, warning = authorized_source(mode, run_id, os.environ["GITHUB_SHA"], target)
    item = current_release()
    require(not item or tagged, "The existing release has no matching tag")
    if mode == "verify":
        require(item and not item["draft"], "Expected a public beta release")
    with tempfile.TemporaryDirectory(prefix="od-beta-assets-") as directory:
        workspace = Path(directory)
        package = collect_package(run_id, source, workspace, target)
        pdf = collect_pdf(source, workspace)
        checksums, digests, notes = prepare(item, source, run_id, package, pdf, workspace)
        files = (package, pdf, checksums)
        if mode == "publish":
            item = publish(item, source, tagged, files, digests, notes, workspace)
        if mode != "check":
            public = same_release(source, item["id"])
            require(not public["draft"] and public["body"].strip() == notes.strip(), "Unexpected public release notes")
            verify_files("verify", public, files, digests, workspace)
            same_release(source, item["id"])
        title = (f"{target} checked for {TAG}. Nothing was changed. {warning}" if mode == "check"
                 else f"Verified {target} at https://github.com/{REPO}/releases/tag/{TAG}")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(f"# {title}\n\n```\n{checksums.read_text()}```\n\n---\n\n{notes}\n")
        print(title)


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (KeyError, ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
