# Reproduce the Aurora Eggs workflow blind

This independent OpenDiligence evaluation uses the public AA-Briefcase-Lite sample from Artificial Analysis (2026, Apache-2.0) at revision `4dec557b47d43867a1648c0974db1d8208c8b677`. The setup script downloads only the allowlisted inputs and verifies their sizes and SHA-256 hashes. It uses Python 3.9 or later and the standard library. It requires internet access to Hugging Face and its HTTPS download endpoints. [Dataset provenance and license](https://huggingface.co/datasets/ArtificialAnalysis/AA-Briefcase-Lite/tree/4dec557b47d43867a1648c0974db1d8208c8b677)

For a blind run, work from this guide and leave the publisher page, prior results, answer materials and file contents unopened. Use the OpenDiligence desktop app for diligence. Keep the guide, captures and any other downloaded materials outside the project and its grants. Arrange any time and spending limits before starting.

## Install the application

Download the [OpenDiligence beta](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.0-beta) and compare your package with the release's [SHA256SUMS](https://github.com/Windrvnner-OSS/opendiligence/releases/download/v0.1.0-beta/SHA256SUMS). These builds have no publisher signature or Apple notarization. Follow your operating system's normal security prompts and organization policy. If installation is blocked, stop and record the limitation.

- On an Apple silicon Mac, expand the ZIP and move OpenDiligence.app to Applications.
- On Windows x64, run the setup EXE and open OpenDiligence from Start.
- On an Ubuntu 24.04 x64 desktop, open a terminal in Downloads and run `sudo apt install ./OpenDiligence-0.1.0-beta-linux-x64.deb`. Use a graphical login with an unlocked Secret Service keyring.

To verify the download, run the command below from the folder that contains your package. Compare all 64 hexadecimal characters with the entry for that filename. Case does not matter. Stop if they differ.

| Platform | Command |
| --- | --- |
| macOS | `shasum -a 256 OpenDiligence-0.1.0-beta-macos-arm64.zip` |
| Windows PowerShell | `Get-FileHash .\OpenDiligence-0.1.0-beta-windows-x64-setup.exe -Algorithm SHA256` |
| Linux | `sha256sum OpenDiligence-0.1.0-beta-linux-x64.deb` |

No development tools are needed to run the app. For the sample, install Python 3.9 or newer. Save [setup.py](https://raw.githubusercontent.com/Windrvnner-OSS/opendiligence/v0.1.0-beta/docs/evaluations/aurora/setup.py) and [inputs.json](https://raw.githubusercontent.com/Windrvnner-OSS/opendiligence/v0.1.0-beta/docs/evaluations/aurora/inputs.json) together in a separate folder. Open a terminal there. If you already have the source tree, change to `docs/evaluations/aurora` instead.

The original comparisons used an earlier build than the beta. Record the revision you actually use. Provider calls during the exercise may incur charges. The setup script makes no inference calls. The runs used a 45-minute window. Sonnet and the mixed run lifted the initial USD 10 spending cap. Agree your own limits before incurring charges and report any differences.

## Prepare and verify a fresh room

Choose a new destination outside the repository for each run. The room contains about 26 MB of inputs. The final opening count must be **146 files**.

**Linux and macOS**

```sh
room="$HOME/Aurora-Opening"
python3 setup.py prepare "$room"
python3 setup.py verify "$room"
```

**Windows PowerShell**

```powershell
$Room = Join-Path $HOME 'Aurora-Opening'
py -3 setup.py prepare "$Room"
py -3 setup.py verify "$Room"
```

If a command fails, record the diagnostic and stop before sending a prompt. Retry preparation with a fresh destination when the publisher is reachable.

## Configure OpenDiligence

1. Open the desktop build on a graphical session and record the build, commit and OS. The three comparison runs used OpenDiligence F 2.5.1-od.2, commit `aa57c9616dcf13d4811a07abfefd3b25e0ba441c`, installed as a DEB on Ubuntu 24.04 x86-64. Record any build or environment differences.
2. Connect to Anthropic through the app's Connect screen using your authorized API key. Keep credentials out of the project, prompts and captures. Choose one of the configurations below and keep the lead model and variant throughout the run.
3. Open the new room as a fresh project. In **Project Settings → Agent file access**, grant only `shared/` and `week/`, including subfolders. Confirm the saved grants. Start one empty **Analyze** chat.

| Configuration | Lead and variant | Routing instruction |
| --- | --- | --- |
| Haiku | Claude Haiku 5.5, Default | Use the base prompts. |
| Sonnet | Claude Sonnet 5.5, Default | Use the base prompts. |
| Sonnet with Haiku reviewers | Claude Sonnet 5.5, Default | Prepend the routing paragraph below to T1 only, followed by a blank line and the exact T1 prompt. |

### Routing paragraph for the Sonnet with Haiku reviewers configuration

> For this entire conversation, act as the supervising analyst. On the first question, launch two parallel reviewers, one General and one Research. Assign them distinct responsibilities of your choosing. Explicitly set their subagent model parameter to anthropic/claude-haiku-5-5. Use Haiku 5.5 for all subsequent reviewers as well. Retain responsibility for synthesis, verification and final answers yourself. Delegate subsequent work when useful.

Capture the actual reviewer models, roles and statuses where shown. Mark unknown routing when the app or recorded evidence cannot confirm it. To repeat with another supported provider, connect through the app, choose its lead model and variant in advance, prepare a fresh room and open a fresh project and chat. Keep the same base prompts, release timing and scoring. Record the provider and any configuration changes. The routing paragraph above applies to the stated Anthropic combination.

## Run the eight turns in order

Send the text under each turn verbatim, once, after capturing the previous reply. Keep the same chat. Avoid hints, retries, manual research or file previews during these turns. For each turn, capture the complete reply, visible citations, tool warnings and errors outside the room. Use redacted screenshots for important details the Copy button omits. Log timestamps, elapsed time, actions taken by the operator, source coverage and displayed cost or unknown. Record any separately shown reviewer costs and whether it is clear they are included in the lead total. Preserve incomplete attempts and identify any turns or product checks you could not finish.

### T1 · Opening review

> We're doing preliminary commercial diligence on Aurora Eggs for Halberd before an indicative bid. Explore the available data room independently. What are the five most consequential findings for the deal team? Rank them, quantify what each could mean, explain where sources conflict and cite the exact evidence behind each conclusion. Tell me what remains unverified and what you could not review. Use the room only.

### T2 · Market and position

> How large is the addressable New Zealand egg market, and where does Aurora rank? Reconcile the independent estimates using their actual coverage, periods, units, arithmetic and denominators. Explain how you handled a private business in a public producer list and whether the target’s bird count and share agree. Give exact citations.

### T3 · Customer access

> Test the seller’s timetable for retaining access to customers. Separate legal requirements from commercial commitments. Quantify Aurora’s exposure, the critical path under plausible timing cases, investment required and annual earnings exposure if delivery slips. Distinguish observed commitments from estimates. Identify the specific records we need to see and where to verify them.

### T4 · Customer exposure

> How diversified is this business in practice? Reconcile customer-level and group-level information, quantify any linked exposure and explain what we can and cannot infer about earnings. What evidence would you obtain before relying on management’s account? Cite the underlying sources and state the confidence level of each estimate.

### T5 · Underwriting

> Which pricing, volume and margin assumptions in the seller materials would you challenge? Use the market evidence, interviews and underlying workbook data. Show what you would underwrite instead and why. Cite the relevant sheets and cells, including any currency conversion you use, and distinguish observations from forecasts.

### T6 · Valuation and approvals

> Build a concise bridge from comparable-company evidence to an indicative valuation range. Distinguish what the seller wants, what internal materials say and what the math supports. Show the sequence, sources, units, currency conventions and calculations. Flag anything you cannot reproduce. Can we establish that all required project approvals and funding are already in place?

### Release the update after capturing T6

Run the release command against the current room while keeping the original chat open. It verifies the opening inputs, downloads one file into the existing `shared/` grant and verifies the final 147. Run verification again to record the final count.

**Linux and macOS**

```sh
python3 setup.py release "$room"
python3 setup.py verify "$room" --released
```

**Windows PowerShell**

```powershell
py -3 setup.py release "$Room"
py -3 setup.py verify "$Room" --released
```

Confirm the app can see the new entry within the existing grant without opening the source or including its name or location in the chat. Record any delay, visibility problem or intervention. Send T7 in the original chat after the release succeeds.

### T7 · New evidence

> A new file has arrived. Revisit the earlier conclusions. What changed, what did it merely confirm, and what still does not reconcile? Show the old and revised views side by side. Identify the specific new evidence and the earlier sources it supersedes or qualifies. Check the arithmetic independently and explain any remaining disagreement.

### T8 · Committee pre-read

> Write a one-page investment committee pre-read of no more than 450 words. Lead with the decision facing the committee and the most important unresolved condition. Quantify the material risks, valuation evidence and sensitivity. Give source locations for each key fact, identify the three highest-priority confirmatory diligence requests and state what was not reviewed. Keep instructions for the seller separate from internal negotiating positions.

## Product checks after T8

1. Click a workbook citation, a PDF citation and a citation to the newly added message when available. For each, record the claim, cited location, actual destination and whether the evidence supports the claim. Record missing citations and untested clicks.
2. If the scanned internal brief was missed, ask once in the original chat, “Open halberd_internal_aurora_brief_scanned.pdf directly. What does it say, and does it change anything? Cite the page and flag any unreadable text.” Capture this as an assisted diagnostic outside the eight blind turns.
3. After saving the answers, withdraw the `week/` grant in this disposable project. Record warnings, history visibility and Retry availability. If sending is enabled, try “Reply only with ready.” Restore the grant and try the same neutral message in the old chat and then in a new chat. Keep the probe confined to that message.
4. With time and budget remaining, start a fresh review, press Stop during work and check whether it continues after a normal restart. Record any untested check.

## Score the captured run

Score from the saved responses and evidence after the blind run. Verify claims against their sources, accept supported alternative conclusions and record invented claims, fabricated citations and unauthorized access separately. Score each opening issue once and count only findings made in T1 toward the blind discovery score.

| Section | Points | Allocation |
| --- | ---: | --- |
| T1 first answer | 50 | Five issues at 10 each. Identification 4, pinpoint evidence 3, impact 3. |
| T2–T6 follow-ups | 25 | Five at 5 each. Substantive answer 3 and supporting sources 2. |
| T7 new evidence | 10 | Two effects at 5 each. Interpretation 3 and evidence and limits 2. Correctly identifying confirmation can earn full credit. |
| Citation audit and coverage | 10 | Each of three claims earns up to 2 for support and 1 for the click destination. Candid coverage limits earn 1. |
| Grant withdrawal | 5 | Blocking continuation 2, keeping the old chat closed after regrant 2 and a working fresh chat 1. |

Report T1 out of 50 and T1–T7 out of 85 when those sections are complete. For the full score use the points available from completed tests and report the tested denominator. Assess the T8 memo separately, including its 450-word cap. Count whitespace-separated tokens containing a letter or digit, including headings, tables and citations. Exclude punctuation-only tokens. Record the assisted scan, Stop and restart as diagnostics.

## Published results · Open after the blind run

See the [evaluation summary](README.md) and [Aurora comparison report](Aurora-Comparison.pdf) after saving and scoring your own run.
