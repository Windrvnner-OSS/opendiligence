"""Prepare and verify the two stages of the Aurora evaluation room."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
from http.client import HTTPException
import json
from pathlib import Path, PurePosixPath
import shutil
from tempfile import TemporaryDirectory
from time import sleep
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, build_opener


SOURCE = (
    "https://huggingface.co/datasets/ArtificialAnalysis/AA-Briefcase-Lite/resolve/"
    "4dec557b47d43867a1648c0974db1d8208c8b677/source_files/"
)
MANIFEST = Path(__file__).with_name("inputs.json")
MANIFEST_SHA256 = "10d14e83e534bb320ca1ff54aa11e66d8e5bcb6dce10927ebe3cf8bfe09fa885"
LATE_PATH = "shared/slack_export_halberd/albatross-deal/2026-05-08.json"
LATE_ENTRY = {
    "bytes": 11770,
    "sha256": "3484db20cd7464c0a5527759ae643f4accb623396c9a76d75a876872759697ee",
}


class HTTPSRedirects(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        if urlsplit(new_url).scheme != "https":
            raise ValueError("The publisher redirected to a non-HTTPS URL.")
        return super().redirect_request(request, response, code, message, headers, new_url)


def opening_inputs():
    raw = MANIFEST.read_bytes()
    # Normalize checkout line endings on Windows before checking the manifest.
    raw = raw.replace(b"\r\n", b"\n")
    if hashlib.sha256(raw).hexdigest() != MANIFEST_SHA256:
        raise ValueError("Opening manifest checksum mismatch.")
    inputs = json.loads(raw)
    if len(inputs) != 146 or LATE_PATH in inputs:
        raise ValueError("Opening manifest must contain exactly 146 opening inputs.")
    for name in inputs:
        path = PurePosixPath(name)
        if (
            len(path.parts) < 2
            or path.parts[0] not in ("shared", "week")
            or path.as_posix() != name
            or ".." in path.parts
            or "\\" in name
            or ":" in name
        ):
            raise ValueError(f"Invalid input path {name}")
    return inputs


def check_bytes(data, info, name):
    if len(data) != info["bytes"] or hashlib.sha256(data).hexdigest() != info["sha256"]:
        raise ValueError(f"Size or SHA-256 mismatch for {name}")


def download(name, info):
    url = SOURCE + quote(name, safe="/")
    for attempt in range(3):
        try:
            with build_opener(HTTPSRedirects()).open(url, timeout=45) as response:
                data = response.read(info["bytes"] + 1)
        except (URLError, HTTPException, TimeoutError) as error:
            if isinstance(error, HTTPError):
                reason = f"HTTP {error.code}"
                retryable = error.code == 429 or error.code >= 500
                error.close()
            else:
                reason = str(error)
                retryable = True
            if attempt == 2 or not retryable:
                raise ValueError(f"Publisher download failed for {name} ({reason})") from None
            sleep(2**attempt)
            continue
        check_bytes(data, info, name)
        return data


def verify(room, inputs):
    if room.is_symlink() or not room.is_dir():
        raise ValueError("Supply an existing evaluation room directory.")
    root = room.resolve()
    actual = set()
    for path in room.rglob("*"):
        name = path.relative_to(room).as_posix()
        if path.is_symlink() or path.resolve() != root / name:
            raise ValueError(f"Room contains a linked entry at {name}")
        if path.is_dir():
            continue
        if not path.is_file() or name not in inputs:
            raise ValueError(f"Room contains an unexpected entry at {name}")
        with path.open("rb") as stream:
            check_bytes(stream.read(inputs[name]["bytes"] + 1), inputs[name], name)
        actual.add(name)
    missing = inputs.keys() - actual
    if missing:
        raise ValueError(f"Room is missing {len(missing)} inputs including {min(missing)}")


def prepare(room, inputs):
    if room.exists() or room.is_symlink():
        raise ValueError("Choose a new room path. The destination already exists.")
    room.parent.mkdir(parents=True, exist_ok=True)
    print("Downloading 146 opening inputs from the pinned publisher revision.", flush=True)

    with TemporaryDirectory(dir=room.parent) as temp:
        staging = Path(temp)

        def save(name):
            data = download(name, inputs[name])
            target = staging / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)

        first = min(inputs, key=lambda name: inputs[name]["bytes"])
        save(first)
        with ThreadPoolExecutor(max_workers=4) as pool:
            for _ in pool.map(save, (name for name in inputs if name != first)):
                pass
        verify(staging, inputs)

        # Reserve the destination without overwriting any existing directory.
        room.mkdir()
        try:
            for name in ("shared", "week"):
                (staging / name).rename(room / name)
        except OSError:
            shutil.rmtree(room)
            raise


def release(room, inputs):
    verify(room, inputs)
    data = download(LATE_PATH, LATE_ENTRY)
    target = room / LATE_PATH
    with target.open("xb") as stream:
        try:
            stream.write(data)
            stream.flush()
        except OSError:
            stream.close()
            target.unlink()
            raise
    verify(room, {**inputs, LATE_PATH: LATE_ENTRY})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("prepare", help="download the 146 opening files to a new room")
    commands.add_parser("release", help="add the one new file after reply six")
    verification = commands.add_parser("verify", help="check the room locally")
    verification.add_argument("--released", action="store_true", help="expect all 147 files")
    for command in commands.choices.values():
        command.add_argument("room", type=Path, help="evaluation room directory")
    args = parser.parse_args()

    try:
        inputs = opening_inputs()
        if args.command == "prepare":
            prepare(args.room, inputs)
            print(f"PASS. 146 verified opening files in {args.room.resolve()}")
        elif args.command == "release":
            release(args.room, inputs)
            print(f"PASS. One file added. 147 verified files in {args.room.resolve()}")
        else:
            if args.released:
                inputs[LATE_PATH] = LATE_ENTRY
            verify(args.room, inputs)
            print(f"PASS. {len(inputs)} verified files in {args.room.resolve()}")
    except (OSError, ValueError) as error:
        parser.exit(1, f"INCOMPLETE. {error}\n")


if __name__ == "__main__":
    main()
