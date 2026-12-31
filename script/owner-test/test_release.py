"""Run from this directory with python3 -B -m unittest test_release."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import release

SHA = "a" * 40
WINDOWS = "windows-x64"
LINUX = "linux-x64"
MAC = "macos-arm64"


class OwnerChecks(TestCase):
    def setUp(self):
        names = ["Build windows-x64", "Verify installed windows-x64", "Build linux-x64", "Verify installed linux-x64",
                 "tests / unit (linux)", "tests / unit (windows)", "tests / egress (linux)", "client / check",
                 "desktop / guardrails"]
        self.jobs = [dict(name=name, conclusion="success", head_sha=SHA) for name in names]
        self.jobs.extend([dict(name="Build macos-arm64", conclusion="cancelled", head_sha=SHA),
                          dict(name="Verify installed macos-arm64", conclusion="failure", head_sha=SHA)])
        self.enterContext(patch.object(release, "pages", return_value=self.jobs))

    def test_only_target_and_shared_jobs_must_pass(self):
        release.require_jobs("1", WINDOWS, SHA)
        release.require_jobs("1", LINUX, SHA)
        with self.assertRaisesRegex(ValueError, "Build macos-arm64"):
            release.require_jobs("1", MAC, SHA)
        self.jobs[1]["conclusion"] = "failure"
        with self.assertRaisesRegex(ValueError, "Verify installed windows"):
            release.require_jobs("1", WINDOWS, SHA)
        del self.jobs[4]
        with self.assertRaisesRegex(ValueError, "unit"):
            release.require_jobs("1", LINUX, SHA)

    def test_mac_release_accepts_the_previous_pair_of_successful_jobs(self):
        self.jobs[-1]["conclusion"] = "success"
        with self.assertRaisesRegex(ValueError, "Build macos-arm64"):
            release.require_jobs("1", MAC, SHA)
        self.jobs[-2]["conclusion"] = "success"
        release.require_jobs("1", MAC, SHA)

    def test_combined_mac_job_still_requires_the_exact_commit_and_shared_checks(self):
        mac = dict(name="Build and verify macos-arm64", conclusion="success", head_sha=SHA)
        self.jobs[-2:] = [mac]
        release.require_jobs("1", MAC, SHA)
        mac["conclusion"] = "failure"
        with self.assertRaisesRegex(ValueError, "Build and verify macos-arm64"):
            release.require_jobs("1", MAC, SHA)
        release.require_jobs("1", WINDOWS, SHA)
        mac.update(conclusion="success", head_sha="b" * 40)
        with self.assertRaisesRegex(ValueError, "Build and verify macos-arm64"):
            release.require_jobs("1", MAC, SHA)
        mac["head_sha"] = SHA
        self.jobs[:] = [job for job in self.jobs if job["name"] != "tests / egress (linux)"]
        with self.assertRaisesRegex(ValueError, "egress"):
            release.require_jobs("1", MAC, SHA)

    def test_old_build_can_be_checked_but_requires_exact_tag_before_publish(self):
        run = dict(head_sha=SHA, head_branch="dev", head_repository=dict(full_name=release.REPO),
                   status="completed", conclusion="failure", event="workflow_dispatch", path=".github/workflows/owner-test.yml")
        compare = dict(status="ahead", merge_base_commit=dict(sha=SHA))
        self.enterContext(patch.object(release, "api", side_effect=lambda path: compare if path.startswith("compare/") else run))
        self.enterContext(patch.object(release, "workflow_files", side_effect=lambda sha: sha))
        tag = self.enterContext(patch.object(release, "tag_commit", return_value=None))
        args = ("1", "b" * 40, WINDOWS)
        self.assertIn(SHA, release.authorized_source("check", *args)[2])
        with self.assertRaisesRegex(ValueError, "Workflow files changed"):
            release.authorized_source("publish", *args)
        tag.return_value = "b" * 40
        with self.assertRaisesRegex(ValueError, "exact tagged commit"):
            release.authorized_source("publish", *args)
        tag.return_value = SHA
        self.assertEqual(release.authorized_source("publish", *args), (SHA, SHA, ""))
        run["event"] = "push"
        with self.assertRaisesRegex(ValueError, "manual"):
            release.authorized_source("publish", *args)


class PlatformRelease(TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.packages = {}
        for name, target in release.INSTALLERS.items():
            self.packages[target] = self.root / name
            self.packages[target].write_text(target)

    def prepare(self, target, run_id, item=None):
        return release.prepare(item, SHA, run_id, self.packages[target], self.root)

    def first_release(self):
        _, digests, notes = self.prepare(WINDOWS, "1")
        assets = [dict(name=name, state="uploaded", digest=f"sha256:{digest}") for name, digest in digests.items()]
        return dict(id=1, draft=False, body=notes, assets=assets)

    def test_first_platform_creates_the_tag_and_checks_draft_and_public_bytes(self):
        checksums, digests, notes = self.prepare(MAC, "3")
        self.assertNotIn("Mac download will follow", notes)
        self.assertNotIn("Aurora-Comparison.pdf", notes)
        self.assertEqual(set(digests), {self.packages[MAC].name, "SHA256SUMS"})
        files = (self.packages[MAC], checksums)
        item = dict(id=42, draft=True, body=notes, assets=[])
        downloads = []
        self.enterContext(patch.object(release, "tag_commit", return_value=SHA))
        self.enterContext(patch.object(release, "current_release", return_value=item))

        def command(*args):
            if args[:2] == ("gh", "api"):
                self.assertIn(f"sha={SHA}", args)
            elif args[2] == "create":
                self.assertIn("--draft", args)
                self.assertIn("--verify-tag", args)
            elif args[2] == "upload":
                path = Path(args[-1])
                self.assertNotIn("--clobber", args)
                item["assets"].append(dict(name=path.name, state="uploaded", size=path.stat().st_size,
                                           digest=f"sha256:{release.sha256(path)}"))
            elif args[2] == "edit":
                self.assertEqual(downloads, [path.name for path in files])
                item["draft"] = False
            else:
                name = args[args.index("--pattern") + 1] if item["draft"] else Path(args[-1]).name
                downloads.append(name)
                Path(args[args.index("--output") + 1]).write_bytes((self.root / name).read_bytes())

        commands = self.enterContext(patch.object(release, "call", side_effect=command))
        release.publish(None, SHA, None, files, digests, notes, self.root)
        self.assertIn(f"ref=refs/tags/{release.TAG}", commands.call_args_list[0].args)
        self.assertFalse(item["draft"])
        release.verify_files("verify", item, files, digests, self.root)
        self.assertEqual(downloads, [path.name for path in files] * 2)

    def test_second_platform_preserves_first_and_only_replaces_checksums(self):
        item = self.first_release()
        self.assertNotIn(self.packages[LINUX].name, item["body"])
        checksums, digests, notes = self.prepare(LINUX, "2", item)
        for target, run in ((WINDOWS, "1"), (LINUX, "2")):
            package = self.packages[target]
            self.assertIn(package.name, notes)
            self.assertIn(f"[{target}]: {release.RUN_URL}{run}", notes)
            self.assertIn(f"{release.sha256(package)}  {package.name}\n", checksums.read_text())
        self.assertNotIn(self.packages[MAC].name, notes)
        self.assertIn("Mac download will follow", notes)
        self.assertEqual(len(checksums.read_text().splitlines()), 2)
        self.assertEqual(digests["SHA256SUMS"], release.sha256(checksums))

        # Simulate an interruption just after uploading the new installer.
        linux = self.packages[LINUX]
        item["assets"].append(dict(name=linux.name, state="uploaded", digest=f"sha256:{release.sha256(linux)}"))
        self.assertEqual(self.prepare(LINUX, "2", item), (checksums, digests, notes))
        self.enterContext(patch.object(release, "tag_commit", return_value=SHA))
        self.enterContext(patch.object(release, "current_release", return_value=item))
        self.enterContext(patch.object(release, "verify_files"))
        command = self.enterContext(patch.object(release, "call"))
        release.publish(item, SHA, SHA, (linux, checksums), digests, notes, self.root)
        upload, edit = command.call_args_list
        self.assertIn("--clobber", upload.args)
        self.assertEqual(upload.args[-1], str(checksums))
        self.assertIn("--draft=false", edit.args)

    def test_matching_immutable_release_is_a_noop_and_cannot_be_extended(self):
        item = self.first_release()
        item["immutable"] = True
        checksums, digests, notes = self.prepare(WINDOWS, "1", item)
        self.enterContext(patch.object(release, "tag_commit", return_value=SHA))
        command = self.enterContext(patch.object(release, "call"))
        release.publish(item, SHA, SHA, (self.packages[WINDOWS], checksums), digests, notes, self.root)
        command.assert_not_called()
        with self.assertRaisesRegex(ValueError, "immutable"):
            self.prepare(MAC, "2", item)

    def test_reject_conflicting_package_and_inconsistent_existing_checksums(self):
        item = self.first_release()
        self.packages[WINDOWS].write_bytes(b"different installer")
        with self.assertRaisesRegex(ValueError, "Refusing to replace"):
            self.prepare(WINDOWS, "1", item)
        item["assets"][0]["digest"] = "sha256:" + "0" * 64
        with self.assertRaisesRegex(ValueError, "Existing SHA256SUMS"):
            self.prepare(LINUX, "2", item)
