"""Check the tested Linux and Windows packages of 0.1.2 and write the release files to dist-release.

Run from the repository root, on dev: python3 prepare-without-mac.py
"""
import sys
from pathlib import Path
import shutil
import tempfile

sys.path.insert(0, "script/owner-test")
sys.dont_write_bytecode = True
import release

RUN = "51152658632"
SOURCE = "67d1a332ceb102dc4de2d375aaa7dc3b118dccc3"

run = release.api(f"actions/runs/{RUN}")
release.require(run["head_sha"] == SOURCE and run["head_branch"] == "dev" and run["event"] == "push"
                and run["path"] == ".github/workflows/owner-test.yml", "Unexpected owner test run")
del release.TARGETS["macos-arm64"]
output = Path("dist-release")
output.mkdir()
with tempfile.TemporaryDirectory(prefix="od-beta-assets-") as directory:
    workspace = Path(directory)
    assets = [*release.collect_packages(RUN, SOURCE, workspace, False), release.collect_pdf(SOURCE, workspace)]
    sums = "".join(f"{release.sha256(path)}  {path.name}\n" for path in sorted(assets, key=lambda path: path.name))
    for path in assets:
        shutil.copyfile(path, output / path.name)
    (output / "SHA256SUMS").write_text(sums)
print(sums, end="")
