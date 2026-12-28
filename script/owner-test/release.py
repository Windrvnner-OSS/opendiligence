"""Check a green owner-test run, publish it as the beta release, or verify the public downloads."""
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
TAG = f"v{PACKAGE_VERSION}-beta"
NOTES = Path(__file__).resolve().parents[2] / "docs/release-notes.md"
PDF = "docs/evaluations/aurora/Aurora-Comparison.pdf"
TARGETS = {
    "linux-x64": ("linux", "amd64 Debian package installed via apt"),
    "macos-arm64": ("darwin", "App ZIP extracted with ditto"),
    "windows-x64": ("win32", "x64 setup executed with --silent --dir"),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def call(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def api(endpoint):
    return json.loads(call("gh", "api", f"{PREFIX}/{endpoint}", stdout=subprocess.PIPE).stdout)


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


def authorized_source(mode, run_id, dispatch_sha):
    require(re.fullmatch(r"[1-9][0-9]*", run_id), "Expected a numeric owner test run ID")
    require(re.fullmatch(r"[0-9a-f]{40}", dispatch_sha), "Invalid dispatch commit")
    run = api(f"actions/runs/{run_id}")
    # A manual run tests everything. A push tests only what changed.
    require(run["status"] == "completed" and run["conclusion"] == "success"
            and run["event"] == "workflow_dispatch" and run["path"] == ".github/workflows/owner-test.yml"
            and (run["head_repository"] or {}).get("full_name") == REPO,
            "Run must be a successful manual run of this repository's owner-test workflow")
    source = run["head_sha"]
    require(re.fullmatch(r"[0-9a-f]{40}", source), "Invalid owner test commit")
    existing = tag_commit(TAG)
    require(existing or mode != "verify", f"{TAG} does not exist")
    # Publishing creates the tag at the tested commit.
    tagged_sha = existing or source
    comparisons = api(f"compare/{tagged_sha}...{dispatch_sha}?per_page=1")
    require(comparisons["status"] in {"ahead", "identical"}
            and comparisons["merge_base_commit"]["sha"] == tagged_sha,
            "The release tag must identify the dispatched dev commit or one of its ancestors")
    require(run["head_branch"] == "dev" and source == tagged_sha,
            "Run must be on dev at the exact tagged commit")
    # GitHub lets a workflow tag a commit only if its workflow files are the ones on dev.
    require(existing or workflow_files(source) == workflow_files(dispatch_sha),
            f"Workflow files changed on dev after this build. Use a newer build, or create the tag {TAG} at {source} first")
    print(f"Matched run {run_id} at {source} to {TAG} at {tagged_sha}", flush=True)
    return source, tagged_sha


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
    for field, expected in (("Package", "opendiligence"), ("Architecture", "amd64"), ("Version", PACKAGE_VERSION)):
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


def collect_packages(run_id, source, workspace):
    names = {
        target: (f"OpenDiligence-{target}-{source}", f"verification-{target}-{source}")
        for target in TARGETS
    }
    downloads = workspace / "actions"
    assets = []
    call("gh", "run", "download", run_id, "--repo", REPO, "--dir", str(downloads),
         *(arg for pair in names.values() for name in pair for arg in ("--name", name)))
    for target, (platform, installed) in TARGETS.items():
        package_artifact, report_artifact = (downloads / name for name in names[target])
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
        assets.append(package)
    return assets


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


def releases():
    pages = json.loads(call("gh", "api", "--paginate", "--slurp", f"{PREFIX}/releases?per_page=100",
                            stdout=subprocess.PIPE).stdout)
    return [item for page in pages for item in page]


def refuse_public_version():
    # Compares package names, so a second tag cannot reuse a version either.
    names = {package_name(*target.split("-", 1)) for target in TARGETS}
    for item in releases():
        require(item["draft"] or item["tag_name"] != TAG and names.isdisjoint(asset["name"] for asset in item["assets"]),
                f"Version {PACKAGE_VERSION} is already public as {item['tag_name']}. "
                "Raise PACKAGE_VERSION in script/owner-test/package_metadata.py and publish a new build")


def release_notes(source, run_id):
    text = NOTES.read_text()
    require(text.startswith(f"OpenDiligence {PACKAGE_VERSION} "), f"docs/release-notes.md is not written for {PACKAGE_VERSION}")
    for key, value in dict(version=PACKAGE_VERSION, tag=TAG, sha=source, run=run_id).items():
        text = text.replace(f"{{{key}}}", value)
    return text


def release(mode):
    matches = [item for item in releases() if item["tag_name"] == TAG]
    require(len(matches) == 1, "Expected exactly one existing release for the tag")
    selected = matches[0]
    require(selected["prerelease"] is True and selected["draft"] == (mode == "publish"),
            f"Expected an existing {'draft' if mode == 'publish' else 'published'} prerelease for {TAG}")
    return selected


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


def reconcile(mode, expected, workspace, tagged_sha):
    require(tag_commit(TAG) == tagged_sha, "The release tag moved during validation")
    initial = release(mode)
    existing = {item["name"]: item for item in initial["assets"]}
    require(existing.keys() <= expected.keys(), "Unexpected assets on the beta release")
    if mode == "verify":
        require(existing.keys() == expected.keys(), "The published beta assets are incomplete")
    for name, item in existing.items():
        verify_download(mode, item, expected[name], workspace)
    if mode == "publish":
        for name in expected:
            if name not in existing:
                require(tag_commit(TAG) == tagged_sha and release(mode)["id"] == initial["id"],
                        "Tag or draft release changed while uploading files")
                call("gh", "release", "upload", "--repo", REPO, "--", TAG, str(expected[name]))
    final = release(mode)
    require(tag_commit(TAG) == tagged_sha and final["id"] == initial["id"],
            "Tag or release changed during verification")
    final_assets = {item["name"]: item for item in final["assets"]}
    require(final_assets.keys() == expected.keys(), "The beta assets are incomplete")
    if mode == "publish":
        for name, item in final_assets.items():
            verify_download(mode, item, expected[name], workspace)


def publish(source, expected, workspace, notes):
    # Every step can be repeated, so running Publish again finishes one that stopped halfway.
    if tag_commit(TAG) is None:
        call("gh", "api", f"{PREFIX}/git/refs", "-f", f"ref=refs/tags/{TAG}", "-f", f"sha={source}", "--silent")
    body = workspace / "notes.md"
    body.write_text(notes)
    exists = any(item["tag_name"] == TAG for item in releases())
    call("gh", "release", "edit" if exists else "create", TAG, "--repo", REPO, "--draft", "--prerelease",
         "--title", f"OpenDiligence v{PACKAGE_VERSION} Beta", "--notes-file", str(body), "--verify-tag")
    reconcile("publish", expected, workspace, source)
    call("gh", "release", "edit", TAG, "--repo", REPO, "--draft=false")
    reconcile("verify", expected, workspace, source)


def main(mode):
    require(mode in {"check", "publish", "verify"} and os.environ["GITHUB_REPOSITORY"] == REPO
            and os.environ["GITHUB_REF"] == "refs/heads/dev", "Dispatch on dev in the OpenDiligence repository")
    if mode != "verify":
        actor = os.environ["GITHUB_TRIGGERING_ACTOR"]
        require(api(f"collaborators/{quote(actor, safe='')}/permission")["permission"] == "admin",
                "Only an owner of the repository can publish")
        refuse_public_version()
    run_id = os.environ["OD_RELEASE_RUN"]
    source, tagged_sha = authorized_source(mode, run_id, os.environ["GITHUB_SHA"])
    notes = None if mode == "verify" else release_notes(source, run_id)
    with tempfile.TemporaryDirectory(prefix="od-beta-assets-") as directory:
        workspace = Path(directory)
        assets = collect_packages(run_id, source, workspace)
        assets.append(collect_pdf(tagged_sha, workspace))
        checksums = workspace / "SHA256SUMS"
        checksums.write_text("".join(f"{sha256(path)}  {path.name}\n" for path in sorted(assets, key=lambda path: path.name)))
        expected = {path.name: path for path in (*assets, checksums)}
        if mode == "verify":
            reconcile(mode, expected, workspace, tagged_sha)
            return
        if mode == "publish":
            publish(source, expected, workspace, notes)
        title = (f"Published https://github.com/{REPO}/releases/tag/{TAG}" if mode == "publish"
                 else f"{TAG} is ready to publish. Nothing was changed")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(f"# {title}\n\n```\n{checksums.read_text()}```\n\n---\n\n{notes}\n")
        print(title)


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (KeyError, ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
