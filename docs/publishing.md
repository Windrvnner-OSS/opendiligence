# Publishing desktop installers

Pushes to `dev` run the usual checks without building desktop installers.

1. Run **OpenDiligence owner tests** once on `dev`. Each platform builds once, then downloads and tests its uploaded installer. Copy the same run ID from its URL for all three platforms. The installer and verification artifacts last seven days.
2. On `dev`, open **Publish OpenDiligence for Windows**, **Linux** or **macOS**. Use the run ID and leave the mode at `check`. Review the checksums, download links and any tag warning in the summary. A repository admin must run `check` and `publish`.
3. Select `publish` with the same ID. The first platform creates the beta tag at the tested commit, verifies the draft downloads and publishes the release. The other platforms can follow in any order from the same commit. Each updates the download table and `SHA256SUMS`. Every publish checks the public downloads. Use `verify` to repeat that check while the owner artifacts are available.

Windows and Linux verify on fresh runners. The Mac job removes local build outputs and verifies the downloaded ZIP in a temporary directory using disposable Keychains.

The selected build, its installed checks, both unit suites, Linux egress, client checks and desktop guardrails must pass. A failed or cancelled build for a different platform does not block publication. Only the selected installer, the comparison PDF and the shared checksum file are downloaded for release verification.

If workflow files have changed since the build, the workflow token cannot create the tag automatically. For the [0.1.3 owner run](https://github.com/Windrvnner-OSS/opendiligence/actions/runs/52857169138), an authorized owner should create `v0.1.3-beta` at `4463974170237ba10d912fa5af02709ed874fccd` before merging the publishing workflows. The tag must point to that exact commit. The read-only check can run without it.

Retry the same platform and run ID after an interruption. Existing installers are never overwritten. If GitHub leaves an empty asset in the `starter` state after an HTTP 502, an owner must inspect and remove that incomplete upload before retrying. An immutable release cannot accept another platform. Use a new package version and a fresh owner run in that case.
