"""Desktop regression for #376. Run with python3 script/owner-test/first_message.py.

To check the visible result with the local service running:
1. In Project Settings, enable just one text file. Leave a folder called Private
   in the project unselected.
2. Open a new chat, drag the Private folder into the composer and send "Review".
3. Check that the draft returns with "Review" and one failure toast quoting
   "Choose a file enabled in Project Settings." The toast must not say
   "OpenCode isn't running".
"""
from pathlib import Path


# The typed toast distinguishes an HTTP refusal from a refused connection.
# Passing its finished sentence through plain() loses that distinction.
desktop = Path(__file__).resolve().parents[2] / "packages/desktop/apps/desktop/src"
source = (desktop / "workspace/lifecycle/new_session/mod.rs").read_text(encoding="utf-8")
start = source.split("fn start_failed(", 1)[1].split("\n    }", 1)[0]
if "status_toast::failed_wire(" not in start or "errors::said(" in start:
    raise SystemExit("The first-message toast must use the typed service error")
