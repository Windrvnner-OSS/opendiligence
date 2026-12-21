import { expect, test } from "bun:test"
import path from "node:path"
import fs from "node:fs"
import { Diligence } from "@opencode/core/diligence/scope"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { tmpdir } from "../fixture/tmpdir"

test("changed input, byte-identical replacement, competing save and lock leave the current workbook intact", async () => {
  await using temp = await tmpdir()
  const dir = path.join(temp.path, "room")
  fs.mkdirSync(dir)
  const working = path.join(dir, "Working.xlsx")
  const returned = path.join(dir, "Response.xlsx")
  const scope = { projectId: "Sample", revision: "1", root: temp.path, folders: ["room"], files: [] }
  fs.writeFileSync(working, "old")
  fs.writeFileSync(returned, "first")
  const pins = [WorkbookFiles.read(scope, "room/Working.xlsx").pin, WorkbookFiles.read(scope, "room/Response.xlsx").pin]
  const apply = () => WorkbookFiles.install(scope, pins, Buffer.from("approved"), temp.path)
  fs.writeFileSync(returned, "second")
  expect(apply).toThrow()
  fs.writeFileSync(returned, "first")
  fs.writeFileSync(returned + ".copy", "first")
  fs.renameSync(returned + ".copy", returned)
  expect(apply).toThrow()
  pins[1] = WorkbookFiles.read(scope, "room/Response.xlsx").pin
  const lock = path.join(dir, "~$Working.xlsx")
  fs.writeFileSync(lock, "busy")
  expect(apply).toThrow()
  expect(fs.readFileSync(working, "utf8")).toBe("old")
  fs.unlinkSync(lock)
  const backup = apply()
  expect(fs.readFileSync(path.join(temp.path, "qa-backups", backup!.backup), "utf8")).toBe("old")
  expect(fs.readFileSync(working, "utf8")).toBe("approved")
  fs.writeFileSync(working, "newer")
  expect(apply).toThrow()
  expect(fs.readFileSync(working, "utf8")).toBe("newer")
})

test("Save As is exclusive inside a selected folder", async () => {
  await using temp = await tmpdir()
  const scope = { projectId: "Sample", revision: "1", root: temp.path, folders: ["room"], files: ["Working.xlsx"] }
  fs.mkdirSync(path.join(temp.path, "room"))
  expect(() => WorkbookFiles.read(scope, "New.xlsx", true)).toThrow()
  expect(() => WorkbookFiles.read(scope, "room/../New.xlsx", true)).toThrow()
  const pin = WorkbookFiles.read(scope, "room/New.xlsx", true).pin
  const create = () => WorkbookFiles.install(scope, [pin], Buffer.from("new"), temp.path)
  expect(create()).toBeUndefined()
  expect(create).toThrow()
  expect(fs.readdirSync(path.join(temp.path, "room"))).toEqual(["New.xlsx"])
  expect(fs.readFileSync(path.join(temp.path, "room", "New.xlsx"), "utf8")).toBe("new")
})

function workbook(root: string, file = "Working.xlsx") {
  const scope = {
    projectId: "Sample",
    root,
    files: [file],
    folders: [],
    revision: "1",
    qa: { file, sheet: "Questions", create: false, revision: "2" },
  }
  const dest = path.join(root, file)
  const original = Buffer.from([0, 1, 2, 255, 252, 0])
  fs.writeFileSync(dest, original)
  const save = (text: string) =>
    WorkbookFiles.install(scope, [WorkbookFiles.read(scope, file).pin], Buffer.from(text), root)!
  return { scope, dest, original, save }
}

test("a workbook-only grant archives pre-save bytes without granting access to the copies", async () => {
  await using temp = await tmpdir()
  const { scope, original, save } = workbook(temp.path)
  const dir = path.join(temp.path, "Archive")
  fs.mkdirSync(path.join(temp.path, "Archive Policy"))
  const draft = WorkbookFiles.prepare(scope, [WorkbookFiles.read(scope, scope.qa.file).pin], Buffer.from("draft"))
  WorkbookFiles.unstage(path.join(temp.path, scope.qa.file), draft)
  expect(fs.existsSync(dir)).toBe(false)
  save("first")
  const [file] = fs.readdirSync(dir)
  expect(file).toMatch(/^Working \d{4}-\d\d-\d\dT\d\d-\d\d-\d\d.*\.xlsx$/)
  const copy = path.join(dir, file!)
  expect(fs.readFileSync(copy)).toEqual(original)
  await expect(Diligence.resolveRead(scope, copy, "file")).rejects.toThrow("Outside selection")
  const saved = save("second")
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(copy)).toEqual(original)
  const later = fs.readdirSync(dir).filter((name) => name !== file)
  expect(later).toHaveLength(1)
  expect(fs.readFileSync(path.join(dir, later[0]!), "utf8")).toBe("first")
  expect(fs.readdirSync(path.join(temp.path, "Archive Policy"))).toEqual([])
})

test.each([
  ["ASCII", "Q".repeat(220), "Q".repeat(216)],
  ["Unicode", "Q" + "📊".repeat(62), "Q" + "📊".repeat(53)],
])("long %s workbook names keep the archive timestamp and ID on save", async (_, stem, prefix) => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path, stem + ".xlsx")
  const saved = save("approved")
  const dir = path.join(temp.path, "Archive")
  const [name] = fs.readdirSync(dir)
  expect(Buffer.byteLength(name!)).toBeLessThanOrEqual(255)
  expect(name!.slice(0, prefix.length)).toBe(prefix)
  expect(name!.slice(prefix.length)).toMatch(/^ \d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z [a-f0-9]{8}\.xlsx$/)
  expect(name!.endsWith(" " + saved.backup.slice(0, 8) + ".xlsx")).toBe(true)
  expect(fs.readFileSync(path.join(dir, name!))).toEqual(original)
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

test("an existing numbered Archive beside a nested log keeps its name and earlier copies", async () => {
  await using temp = await tmpdir()
  const folder = path.join(temp.path, "room", "work")
  const dir = path.join(folder, "00 - ArChIvEs")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "old.xlsx"), "existing")
  const { original, scope } = workbook(folder)
  const qa = { ...scope.qa, file: "room/work/Working.xlsx" }
  const nested = { ...scope, qa, root: temp.path, folders: ["room"], files: [] }
  WorkbookFiles.install(nested, [WorkbookFiles.read(nested, qa.file).pin], Buffer.from("approved"), temp.path)
  expect(fs.readdirSync(folder).sort()).toEqual(["00 - ArChIvEs", "Working.xlsx"])
  expect(fs.readFileSync(path.join(dir, "old.xlsx"), "utf8")).toBe("existing")
  const copies = fs.readdirSync(dir).filter((name) => name !== "old.xlsx")
  expect(copies).toHaveLength(1)
  expect(fs.readFileSync(path.join(dir, copies[0]!))).toEqual(original)
})

test("an unavailable Archive prevents replacement and retains the previous Restore", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const dir = path.join(temp.path, "Archive")
  const saved = save("first")
  fs.renameSync(dir, path.join(temp.path, "moved"))
  fs.writeFileSync(dir, "occupied")
  expect(() => save("second")).toThrow("Archive")
  expect(fs.readFileSync(dest, "utf8")).toBe("first")
  expect(fs.readFileSync(dir, "utf8")).toBe("occupied")
  expect(fs.readdirSync(path.join(temp.path, "qa-backups"))).toEqual([saved.backup])
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

test("a redirected archive cannot send a workbook outside the deal", async () => {
  await using temp = await tmpdir()
  await using other = await tmpdir()
  const { dest, original, save } = workbook(temp.path)
  fs.symlinkSync(other.path, path.join(temp.path, "99_ARCHIVE"), "junction")
  expect(() => save("approved")).toThrow("Archive")
  expect(fs.readFileSync(dest)).toEqual(original)
  expect(fs.readdirSync(other.path)).toEqual([])
})

test("restore returns the exact original bytes once, without creating an undo of the undo", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const saved = save("approved")
  const restore = () => WorkbookFiles.restore(scope, saved, temp.path)
  expect(restore()).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
  expect(WorkbookFiles.discard(temp.path, saved)).toBe(true)
  expect(restore()).toBe("unavailable")
  expect(fs.readdirSync(path.join(temp.path, "qa-backups"))).toHaveLength(0)
})

test("restore refuses a newer save, an Excel lock, and a changed file with the same length and mtime", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const first = save("first")
  const second = save("second")
  expect(WorkbookFiles.restore(scope, first, temp.path)).toBe("changed")
  const lock = path.join(temp.path, "~$Working.xlsx")
  fs.writeFileSync(lock, "locked")
  expect(WorkbookFiles.restore(scope, second, temp.path)).toBe("locked")
  expect(fs.readFileSync(dest, "utf8")).toBe("second")
  fs.unlinkSync(lock)
  const time = fs.statSync(dest).mtime
  fs.writeFileSync(dest, "edited")
  fs.utimesSync(dest, time, time)
  expect(WorkbookFiles.restore(scope, second, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("edited")
})

test("restore checks file identity, the original backup and current access", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = save("approved")
  expect(WorkbookFiles.restore({ ...scope, files: [] }, saved, temp.path)).not.toBe("restored")
  fs.writeFileSync(dest + ".other", "approved")
  fs.renameSync(dest + ".other", dest)
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("changed")
  const last = save("last")
  fs.writeFileSync(path.join(temp.path, "qa-backups", last.backup), "tampered")
  expect(WorkbookFiles.restore(scope, last, temp.path)).toBe("unavailable")
  expect(fs.readFileSync(dest, "utf8")).toBe("last")
})

test("an old restore cannot undo a second approved save, even after restoring that save", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const first = save("approved once")
  const second = save("approved twice")
  expect(WorkbookFiles.restore(scope, first, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved twice")
  expect(WorkbookFiles.restore(scope, second, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved once")
  expect(WorkbookFiles.restore(scope, first, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved once")
})

test("a linked workbook, a locked workbook or a missing private copy cannot be restored", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = save("approved")
  const restore = () => WorkbookFiles.restore(scope, saved, temp.path)
  const lock = path.join(temp.path, ".~lock.Working.xlsx#")
  fs.writeFileSync(lock, "locked")
  expect(restore()).toBe("locked")
  fs.unlinkSync(lock)
  fs.linkSync(dest, dest + ".other")
  expect(restore()).not.toBe("restored")
  fs.unlinkSync(path.join(temp.path, "qa-backups", saved.backup))
  expect(restore()).toBe("unavailable")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  expect(fs.readFileSync(dest + ".other", "utf8")).toBe("approved")
})

test("an approved write stops when it cannot create the private backup and can retry after recovery", async () => {
  await using temp = await tmpdir()
  const { dest, original, save } = workbook(temp.path)
  const backups = path.join(temp.path, "qa-backups")
  fs.writeFileSync(backups, "occupied")

  expect(() => save("approved")).toThrow()
  expect(fs.readFileSync(dest)).toEqual(original)
  expect(fs.readFileSync(backups, "utf8")).toBe("occupied")
  expect(fs.readdirSync(temp.path).sort()).toEqual(["Working.xlsx", "qa-backups"])

  fs.unlinkSync(backups)
  const saved = save("approved")
  expect(fs.readFileSync(path.join(backups, saved.backup))).toEqual(original)
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
})

test("restore can be retried after a lock clears and refuses an invalid backup name", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const saved = save("approved")
  // A matching private copy outside the backup directory must still be refused.
  fs.writeFileSync(path.join(temp.path, saved.backup), original)
  expect(WorkbookFiles.restore(scope, { ...saved, backup: "../" + saved.backup }, temp.path)).toBe("unavailable")

  const lock = path.join(temp.path, "~$Working.xlsx")
  fs.writeFileSync(lock, "locked")
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("locked")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  fs.unlinkSync(lock)
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

test("approval and restore refuse a workbook after its containing folder is replaced", async () => {
  await using temp = await tmpdir()
  const room = path.join(temp.path, "room")
  fs.mkdirSync(room)
  const { dest } = workbook(room)
  const scope = {
    projectId: "Sample",
    root: temp.path,
    files: [],
    folders: ["room"],
    revision: "1",
    qa: { file: "room/Working.xlsx", sheet: "Questions", create: false, revision: "2" },
  }
  const original = WorkbookFiles.read(scope, scope.qa.file).pin
  const saved = WorkbookFiles.install(scope, [original], Buffer.from("approved"), temp.path)!
  const next = WorkbookFiles.read(scope, scope.qa.file).pin
  const moved = path.join(temp.path, "moved")
  fs.renameSync(room, moved)
  fs.mkdirSync(room)
  fs.copyFileSync(path.join(moved, "Working.xlsx"), dest)

  expect(() => WorkbookFiles.install(scope, [next], Buffer.from("stale"), temp.path)).toThrow("changed")
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  expect(fs.readFileSync(path.join(moved, "Working.xlsx"), "utf8")).toBe("approved")
  expect(fs.readdirSync(path.join(temp.path, "qa-backups"))).toEqual([saved.backup])
})

test("backdating a replacement or changed bytes does not make the saved workbook eligible for restore", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = save("approved")
  fs.writeFileSync(dest, "modified")
  fs.utimesSync(dest, 100, 100)
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("modified")

  fs.writeFileSync(dest + ".other", "approved")
  fs.renameSync(dest + ".other", dest)
  fs.utimesSync(dest, 100, 100)
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
})

test("restore allows timestamp changes while approval still requires a fresh comparison", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const saved = save("approved")
  const pin = WorkbookFiles.read(scope, scope.qa.file).pin
  fs.utimesSync(dest, 100, 100)

  expect(() => WorkbookFiles.install(scope, [pin], Buffer.from("stale"), temp.path)).toThrow("changed")
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

// Windows chmod does not expose Unix group or other permission bits.
test.skipIf(process.platform === "win32")(
  "save and restore retain workbook mode while the backup stays private",
  async () => {
    await using temp = await tmpdir()
    const { scope, dest, save } = workbook(temp.path)
    fs.chmodSync(dest, 0o664)
    const saved = save("approved")
    const dir = path.join(temp.path, "qa-backups")
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.join(dir, saved.backup)).mode & 0o777).toBe(0o600)
    expect(fs.statSync(dest).mode & 0o777).toBe(0o664)
    expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("restored")
    expect(fs.statSync(dest).mode & 0o777).toBe(0o664)
  },
)

test.skipIf(process.platform === "win32")(
  "restore and cleanup refuse a redirected private backup directory",
  async () => {
    await using temp = await tmpdir()
    const { scope, dest, original, save } = workbook(temp.path)
    const saved = save("approved")
    const backup = path.join(temp.path, "qa-backups")
    const redirected = path.join(temp.path, "unowned")
    fs.renameSync(backup, redirected)
    fs.symlinkSync(redirected, backup, "dir")
    expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("unavailable")
    expect(WorkbookFiles.discard(temp.path, saved)).toBe(false)
    expect(fs.readFileSync(dest, "utf8")).toBe("approved")
    expect(fs.readFileSync(path.join(redirected, saved.backup))).toEqual(original)
  },
)

test.skipIf(process.platform !== "linux" || !Bun.which("setfacl"))(
  "preserves a named file ACL on save and restore",
  async () => {
    await using temp = await tmpdir()
    const { scope, dest, original, save } = workbook(temp.path)
    expect(Bun.spawnSync(["setfacl", "-m", "u:65534:r--", dest]).exitCode).toBe(0)
    const acl = () => {
      const result = Bun.spawnSync(["getfacl", "-cpn", dest])
      expect(result.exitCode).toBe(0)
      return result.stdout.toString()
    }
    const expected = acl()
    expect(expected).toContain("user:65534:r--")
    const saved = save("approved")
    expect(acl()).toBe(expected)
    expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("restored")
    expect(acl()).toBe(expected)
    expect(fs.readFileSync(dest)).toEqual(original)
  },
)

test.skipIf(process.platform !== "linux")("a real OS flock blocks saving and restoring", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = save("approved")
  const fd = fs.openSync(dest, "r")
  try {
    // flock inherits and locks this open file description until finally closes it.
    expect(Bun.spawnSync(["/usr/bin/flock", "-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).exitCode).toBe(0)
    expect(() => save("blocked")).toThrow("Close the open workbook")
    expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("locked")
    expect(fs.readFileSync(dest, "utf8")).toBe("approved")
    expect(fs.readdirSync(path.join(temp.path, "qa-backups"))).toEqual([saved.backup])
  } finally {
    fs.closeSync(fd)
  }
  expect(WorkbookFiles.restore(scope, saved, temp.path)).toBe("restored")
})

test.skipIf(process.platform !== "win32")(
  "save and restore preserve the Windows owner, group and explicit ACL",
  async () => {
    await using temp = await tmpdir()
    const root = path.join(temp.path, "a [literal] folder")
    fs.mkdirSync(root)
    const { scope, dest, original, save } = workbook(root)
    const acl = (configure = false) => {
      const script = `
$ErrorActionPreference = 'Stop'
$path = $env:QA_TEST_WORKBOOK
$sections = [System.Security.AccessControl.AccessControlSections]
$required = $sections::Access -bor $sections::Owner -bor $sections::Group
$acl = [System.IO.File]::GetAccessControl($path, $required)
if ($env:QA_TEST_CONFIGURE -eq '1') {
  $sid = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'ReadAttributes', 'Allow')
  $acl.AddAccessRule($rule)
  [System.IO.File]::SetAccessControl($path, $acl)
  $acl = [System.IO.File]::GetAccessControl($path, $required)
}
$acl.GetSecurityDescriptorSddlForm($required)
`
      const result = Bun.spawnSync(
        [
          path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64"),
        ],
        { env: { ...process.env, QA_TEST_WORKBOOK: dest, QA_TEST_CONFIGURE: configure ? "1" : "0" } },
      )
      expect(result.exitCode).toBe(0)
      return result.stdout.toString().trim()
    }
    const inherited = acl()
    const explicit = acl(true)
    expect(explicit).not.toBe(inherited)
    expect(explicit).toContain("O:")
    expect(explicit).toContain("G:")
    expect(explicit).toContain("D:")

    const saved = save("approved")
    expect(acl()).toBe(explicit)
    expect(WorkbookFiles.restore(scope, saved, root)).toBe("restored")
    expect(acl()).toBe(explicit)
    expect(fs.readFileSync(dest)).toEqual(original)
  },
)
// Windows keeps a project folder's typed casing when it differs from the disk only in case (FSUtil resolve).
// The synchronous realpath these checks use keeps it too. The private data folder is the app's own canonical path.
test.skipIf(process.platform !== "win32")(
  "a project folder opened in another case still saves, archives, discards drafts and restores",
  async () => {
    await using temp = await tmpdir()
    const data = fs.realpathSync.native(temp.path)
    const deal = path.join(data, "Deal")
    fs.mkdirSync(deal)
    const { scope, dest, original } = workbook(path.join(data, "deal"))
    const pins = () => [WorkbookFiles.read(scope, scope.qa.file).pin]
    const draft = WorkbookFiles.prepare(scope, pins(), Buffer.from("draft"))
    WorkbookFiles.unstage(path.join(scope.root, scope.qa.file), draft)
    expect(fs.readdirSync(deal)).toEqual(["Working.xlsx"])
    const saved = WorkbookFiles.install(scope, pins(), Buffer.from("approved"), data)!
    expect(fs.readFileSync(dest, "utf8")).toBe("approved")
    const [copy] = fs.readdirSync(path.join(deal, "Archive"))
    expect(fs.readFileSync(path.join(deal, "Archive", copy!))).toEqual(original)
    expect(WorkbookFiles.restore(scope, saved, data)).toBe("restored")
    expect(fs.readFileSync(dest)).toEqual(original)
  },
)
