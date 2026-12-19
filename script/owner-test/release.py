"""Stage verified owner-test assets on the existing beta draft, or verify the public downloads."""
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
from zipfile import ZipFile

from package_metadata import PACKAGE_VERSIONS, SERVICE_VERSION, package_name

REPO = "Windrvnner-OSS/opendiligence"
TAG = "v0.1.0-beta"
TITLE = "OpenDiligence v0.1.0 Beta"
PREFIX = f"repos/{REPO}"
F_BRANCH = "owner-test-f"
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


def tag_commit():
    tag = api(f"git/ref/tags/{TAG}")["object"]
    if tag["type"] == "tag":
        tag = api(f"git/tags/{tag['sha']}")["object"]
    require(tag["type"] == "commit", "The beta tag must identify a commit")
    return tag["sha"]


def authorized_source(run_id, dispatch_sha):
    require(re.fullmatch(r"[1-9][0-9]*", run_id), "Expected a numeric owner test run ID")
    require(re.fullmatch(r"[0-9a-f]{40}", dispatch_sha), "Invalid dispatch commit")
    tagged = api(f"git/commits/{tag_commit()}")
    comparisons = api(f"compare/{tagged['sha']}...{dispatch_sha}?per_page=1")
    require(comparisons["status"] in {"ahead", "identical"}
            and comparisons["merge_base_commit"]["sha"] == tagged["sha"],
            "The beta tag must be an ancestor of the dispatched dev commit")
    run = api(f"actions/runs/{run_id}")
    require(run["status"] == "completed" and run["conclusion"] == "success"
            and run["event"] == "push" and run["path"] == ".github/workflows/owner-test.yml"
            and run["head_branch"] == F_BRANCH and run["head_repository"]["full_name"] == REPO,
            "Run must be a successful push to this repository's owner-test-f workflow")
    source = run["head_sha"]
    require(len(tagged["parents"]) == 2 and tagged["parents"][1]["sha"] == source,
            "Owner-test commit must be the tagged merge's second parent")
    require(api(f"git/commits/{source}")["tree"]["sha"] == tagged["tree"]["sha"],
            "Owner-test tree differs from the tagged tree")
    print(f"Matched run {run_id} at {source} to tagged dev tree {tagged['sha']}", flush=True)
    return source, tagged["sha"]


def inspect_windows(package):
    with package.open("rb") as stream:
        dos = stream.read(64)
        require(len(dos) == 64 and dos[:2] == b"MZ", "Setup has no DOS header")
        stream.seek(struct.unpack_from("<I", dos, 0x3c)[0])
        require(stream.read(6) == b"PE\0\0\x64\x86", "Setup is not a Windows x64 PE")
    # The installed verification report separately binds the executed setup and installed x64 binaries.


def inspect_linux(package):
    for field, expected in (("Package", "opendiligence"), ("Architecture", "amd64"), ("Version", "0.1.0~beta")):
        value = call("dpkg-deb", "--field", str(package), field, stdout=subprocess.PIPE).stdout.decode().strip()
        require(value == expected, f"Unexpected Debian {field}")
    root = "usr/share/opendiligence"
    executables = {
        "usr/bin/opendiligence", f"{root}/opencode-cli",
        f"{root}/engines/office/OpenCode Office Engine/opencode-office-engine",
        f"{root}/engines/browser/OpenCode Browser Engine/opencode-browser-engine",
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
                and info.get("CFBundleShortVersionString") == "0.1.0", "Unexpected macOS app identity")
        root = f"{contents}/Resources"
        for path in (
            f"{contents}/MacOS/OpenDiligence", f"{root}/opencode-cli",
            f"{root}/engines/office/OpenCode Office Engine.app/Contents/MacOS/opencode-office-engine",
            f"{root}/engines/browser/OpenCode Browser Engine.app/Contents/MacOS/opencode-browser-engine",
        ):
            with archive.open(path) as stream:
                require(stream.read(8) == b"\xcf\xfa\xed\xfe\x0c\x00\x00\x01",
                        f"Expected arm64 executable: {path}")


def collect_packages(run_id, source, workspace):
    names = {
        target: (f"OpenDiligence-F-{target}-{source}", f"verification-{target}-{source}")
        for target in TARGETS
    }
    downloads = workspace / "actions"
    assets = []
    call("gh", "run", "download", run_id, "--repo", REPO, "--dir", str(downloads),
         *(arg for pair in names.values() for name in pair for arg in ("--name", name)))
    for target, (platform, installed) in TARGETS.items():
        package_artifact, report_artifact = (downloads / name for name in names[target])
        system, arch = target.split("-", 1)
        filename = package_name("F", system, arch)
        package = package_artifact / filename
        result = json.loads((package_artifact / "result.json").read_text())
        report = json.loads((report_artifact / "verification.json").read_text())
        require({p.name for p in package_artifact.iterdir()} == {filename, "result.json", "SHA256SUMS"}
                and {p.name for p in report_artifact.iterdir()} == {"verification.json"},
                f"Unexpected artifact contents for {target}")
        require(package.is_file() and not package.is_symlink(), f"Missing regular package for {target}")
        digest = sha256(package)
        common = dict(candidate="F", sha=source, version=PACKAGE_VERSIONS["F"], service_version=SERVICE_VERSION,
                      arch=arch, package=filename, size=package.stat().st_size, sha256=digest)
        require(all(document.get(key) == value for document in (result, report) for key, value in common.items()),
                f"Manifest/report mismatch for {target}")
        require(result["size"] > 0 and result.get("publisher_signed") is False and result.get("notarized") is False
                and report.get("status") == "passed" and report.get("platform") == platform
                and report.get("verification_sha") == source,
                f"Artifact was not verified by its own native run: {target}")
        require({
            installed,
            "Native executable architectures, versions and embedded SHA-256 pins matched",
            "Installed desktop completed Office handshake",
            "Installed service passed fresh receipt and loopback lifecycle smoke",
        } <= set(report["checks"]), f"Incomplete installed verification for {target}")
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


def release(mode):
    result = json.loads(call("gh", "api", "--paginate", "--slurp", f"{PREFIX}/releases?per_page=100",
                             stdout=subprocess.PIPE).stdout)
    matches = [item for page in result for item in page if item["tag_name"] == TAG]
    require(len(matches) == 1, "Expected exactly one existing release for the beta tag")
    selected = matches[0]
    require(selected["name"] == TITLE and selected["prerelease"] is True and selected["draft"] == (mode == "stage"),
            f"Expected {TITLE} as an existing {'draft' if mode == 'stage' else 'published'} prerelease")
    return selected


def verify_download(mode, item, expected, workspace):
    require(item["state"] == "uploaded" and item["size"] == expected.stat().st_size,
            f"Release asset metadata mismatch: {expected.name}")
    path = workspace / "download"
    try:
        if mode == "stage":
            call("gh", "release", "download", TAG, "--repo", REPO,
                 "--pattern", expected.name, "--output", str(path))
        else:
            call("curl", "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
                 "--proto-redir", "=https", "--output", str(path),
                 f"https://github.com/{REPO}/releases/download/{TAG}/{expected.name}")
        require(sha256(path) == sha256(expected), f"Release asset bytes differ: {expected.name}")
        print(f"Verified downloaded {expected.name}", flush=True)
    finally:
        path.unlink(missing_ok=True)


def reconcile(mode, expected, workspace, tagged_sha):
    require(tag_commit() == tagged_sha, "The beta tag moved during validation")
    initial = release(mode)
    existing = {item["name"]: item for item in initial["assets"]}
    require(existing.keys() <= expected.keys(), "Unexpected assets on the beta release")
    if mode == "verify":
        require(existing.keys() == expected.keys(), "The published beta assets are incomplete")
    for name, item in existing.items():
        verify_download(mode, item, expected[name], workspace)
    if mode == "stage":
        for name in expected:
            if name not in existing:
                require(tag_commit() == tagged_sha and release(mode)["id"] == initial["id"],
                        "Beta tag or draft release changed while staging assets")
                call("gh", "release", "upload", TAG, str(expected[name]), "--repo", REPO)
    final = release(mode)
    require(tag_commit() == tagged_sha and final["id"] == initial["id"],
            "Beta tag or release changed during verification")
    final_assets = {item["name"]: item for item in final["assets"]}
    require(final_assets.keys() == expected.keys(), "The beta assets are incomplete")
    if mode == "stage":
        for name, item in final_assets.items():
            verify_download(mode, item, expected[name], workspace)


def main(mode):
    require(mode in {"stage", "verify"} and os.environ["GITHUB_REPOSITORY"] == REPO
            and os.environ["GITHUB_REF"] == "refs/heads/dev", "Dispatch on dev in the OpenDiligence repository")
    run_id = os.environ["OD_RELEASE_RUN"]
    source, tagged_sha = authorized_source(run_id, os.environ["GITHUB_SHA"])
    with tempfile.TemporaryDirectory(prefix="od-beta-assets-") as directory:
        workspace = Path(directory)
        assets = collect_packages(run_id, source, workspace)
        assets.append(collect_pdf(tagged_sha, workspace))
        checksums = workspace / "SHA256SUMS"
        checksums.write_text("".join(f"{sha256(path)}  {path.name}\n" for path in sorted(assets, key=lambda path: path.name)))
        reconcile(mode, {path.name: path for path in (*assets, checksums)}, workspace, tagged_sha)


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (KeyError, ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
