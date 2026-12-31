# Publishing desktop installers

Pushes to `dev` run the usual checks without building desktop installers.

1. Run **OpenDiligence owner tests** once on `dev`. Enter the package version without a leading `v`, for example `0.1.4-rc.1` for a release candidate or `0.1.4` for a beta. A preflight check rejects versions that are already public before any installer job starts. Each platform builds once, then downloads and tests its uploaded installer. Copy the same run ID from its URL for all three platforms. The installer and verification artifacts last seven days.
2. On `dev`, open **Publish OpenDiligence for Windows**, **Linux** or **macOS**. The workflow reads the version from the installation report. Use the run ID and leave the mode at `check`. Review the checksums, download links and any tag warning in the summary. A repository admin must run `check` and `publish`.
3. Select `publish` with the same ID. The first platform creates the release tag at the tested commit, verifies the draft downloads and publishes the release. The other platforms can follow in any order from the same commit. Each updates the download table and `SHA256SUMS`. Every publish checks the public downloads. Use `verify` to repeat that check while the owner artifacts are available.

Windows and Linux verify on fresh runners. The Mac job removes local build outputs and verifies the downloaded ZIP in a temporary directory using disposable Keychains.

The selected build, its installed checks, both unit suites, Linux egress, client checks and desktop guardrails must pass. A failed or cancelled build for a different platform does not block publication. Only the selected installer, the comparison PDF and the shared checksum file are downloaded for release verification.

If workflow files have changed since the build, the workflow token cannot create the tag automatically. An authorized owner must create the tag at the exact tested commit before publishing. The read-only check can run without it.

Retry the same platform and run ID after an interruption. Existing installers are never overwritten. If GitHub leaves an empty asset in the `starter` state after an HTTP 502, an owner must inspect and remove that incomplete upload before retrying. An immutable release cannot accept another platform. Use a new package version and a fresh owner run in that case.
