import { expect, spyOn, test } from "bun:test"
import path from "node:path"
import fs from "node:fs"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import { Diligence } from "@opencode/core/diligence/scope"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { installWorkbook, restoreWorkbook } from "./qa-file-steps"
import { tmpdir } from "../fixture/tmpdir"

test("changed input, byte-identical replacement, competing save and lock leave the current workbook intact", async () => {
  await using temp = await tmpdir()
  const dir = path.join(temp.path, "room")
  fs.mkdirSync(dir)
  const working = path.join(dir, "Working.xlsx")
  const returned = path.join(dir, "Response.xlsx")
  const qa = { file: "room/Working.xlsx", sheet: "Questions", create: false, revision: "2" }
  const scope = { projectId: "Sample", revision: "1", root: temp.path, folders: ["room"], files: [], logs: [qa] }
  fs.writeFileSync(working, "old")
  fs.writeFileSync(returned, "first")
  const pins = [
    (await WorkbookFiles.read(scope, "room/Working.xlsx")).pin,
    (await WorkbookFiles.read(scope, "room/Response.xlsx")).pin,
  ]
  const apply = () => installWorkbook(scope, pins, Buffer.from("approved"))
  fs.writeFileSync(returned, "second")
  await expect(apply()).rejects.toThrow()
  fs.writeFileSync(returned, "first")
  fs.writeFileSync(returned + ".copy", "first")
  fs.renameSync(returned + ".copy", returned)
  await expect(apply()).rejects.toThrow()
  pins[1] = (await WorkbookFiles.read(scope, "room/Response.xlsx")).pin
  const excel = await openInExcel(working)
  await expect(apply()).rejects.toThrow()
  expect(fs.readFileSync(working, "utf8")).toBe("old")
  await excel.close()
  const saved = await apply()
  expect(fs.readFileSync(path.join(dir, "Archive", saved!.archive!), "utf8")).toBe("old")
  expect(fs.readFileSync(working, "utf8")).toBe("approved")
  fs.writeFileSync(working, "newer")
  await expect(apply()).rejects.toThrow()
  expect(fs.readFileSync(working, "utf8")).toBe("newer")
})

// A share can report the same size and times after a colleague's edit. Only the content tells:
// this is a pin taken before such an edit, of a file that now holds other bytes.
function readBeforeEdit<T extends { stamp: string }>(pin: T) {
  const parts = pin.stamp.split("/")
  parts[5] = createHash("sha256").update("before the edit").digest("hex")
  return { ...pin, stamp: parts.join("/") }
}
const changed = "The workbook or selection changed"

test("a save refuses a workbook, source or staged copy whose content changed but its size and times did not", async () => {
  await using temp = await tmpdir()
  const dir = path.join(temp.path, "room")
  fs.mkdirSync(dir)
  const working = path.join(dir, "Working.xlsx")
  const returned = path.join(dir, "Response.xlsx")
  const qa = { file: "room/Working.xlsx", sheet: "Questions", create: false, revision: "2" }
  const scope = { projectId: "Sample", revision: "1", root: temp.path, folders: ["room"], files: [], logs: [qa] }
  fs.writeFileSync(working, "old")
  fs.writeFileSync(returned, "first")
  const target = (await WorkbookFiles.read(scope, "room/Working.xlsx")).pin
  const source = (await WorkbookFiles.read(scope, "room/Response.xlsx")).pin
  const approved = Buffer.from("approved")
  await expect(installWorkbook(scope, [readBeforeEdit(target), source], approved)).rejects.toThrow(changed)
  await expect(installWorkbook(scope, [target, readBeforeEdit(source)], approved)).rejects.toThrow(changed)
  const prepared = await WorkbookFiles.prepare(scope, [target, source], approved)
  await expect(WorkbookFiles.settle(scope, [target, source], readBeforeEdit(prepared))).rejects.toThrow(changed)
  await WorkbookFiles.unstage(working, prepared)
  expect(fs.readFileSync(working, "utf8")).toBe("old")
  expect(fs.readdirSync(dir).sort()).toEqual(["Archive", "Response.xlsx", "Working.xlsx"])
  expect(fs.readdirSync(path.join(dir, "Archive"))).toEqual([])
})

// A network share's client answers path lookups from memory for a while. A freshly opened file does not.
function rememberStats(files: string[]) {
  const lstat = fs.promises.lstat
  const seen = new Map(files.map((file) => [file, fs.lstatSync(file, { bigint: true })]))
  const remembered = async (file: fs.PathLike, options?: fs.StatOptions) =>
    seen.get(String(file)) ?? (await lstat(file, options))
  return spyOn(fs.promises, "lstat").mockImplementation(remembered as typeof lstat)
}

async function settled(root: string) {
  const dir = path.join(root, "room")
  fs.mkdirSync(dir)
  const working = path.join(dir, "Working.xlsx")
  const returned = path.join(dir, "Response.xlsx")
  const scope = { projectId: "Sample", revision: "1", root, folders: ["room"], files: [], logs: [] }
  fs.writeFileSync(working, "old")
  fs.writeFileSync(returned, "first")
  const pins = [
    (await WorkbookFiles.read(scope, "room/Working.xlsx")).pin,
    (await WorkbookFiles.read(scope, "room/Response.xlsx")).pin,
  ]
  const prepared = await WorkbookFiles.prepare(scope, pins, Buffer.from("approved"))
  const staged = path.join(dir, ".qa-" + prepared.backup.replace(".xlsx", ".tmp"))
  return { scope, pins, prepared, working, returned, staged }
}

test.each(["working", "returned", "staged"] as const)(
  "the last check notices a %s file edited after its content was read, even while the share repeats old times",
  async (edited) => {
    await using temp = await tmpdir()
    const { scope, pins, prepared, ...files } = await settled(temp.path)
    const lock = await WorkbookFiles.settle(scope, pins, prepared)
    const stale = rememberStats(Object.values(files))
    try {
      const size = fs.statSync(files[edited]).size
      fs.writeFileSync(files[edited], "x".repeat(size))
      await expect(WorkbookFiles.commit(scope, pins, prepared)).rejects.toThrow(changed)
    } finally {
      stale.mockRestore()
      await lock?.close()
    }
    if (edited !== "working") expect(fs.readFileSync(files.working, "utf8")).toBe("old")
  },
)

// A Mac's NFS client keeps returning what it knew of a file before a colleague's edit, times and content,
// however the file is opened for reading. Flushing a handle opened for writing makes it ask the server.
// Without write access, listing the folder refreshes the content alone.
function rememberOnMac(file: string, writable: boolean) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" })
  const real = { lstat: fs.promises.lstat, open: fs.promises.open, readdir: fs.promises.readdir }
  const known: { stat?: fs.BigIntStats; bytes?: Buffer } = {
    stat: fs.lstatSync(file, { bigint: true }),
    bytes: fs.readFileSync(file),
  }
  const lstat = async (target: fs.PathLike, options?: fs.StatOptions) =>
    (String(target) === file && known.stat) || real.lstat(target, options)
  const open = async (target: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
    if (String(target) !== file) return real.open(target, flags, mode)
    const write = flags === "r+" || (typeof flags === "number" && (flags & fs.constants.O_RDWR) !== 0)
    if (write && !writable) throw Object.assign(new Error("EACCES"), { code: "EACCES" })
    const handle = await real.open(target, flags, mode)
    const { stat, readFile, sync } = handle
    return Object.assign(handle, {
      stat: async (options: { bigint: true }) => known.stat ?? stat.call(handle, options),
      readFile: async () => known.bytes ?? readFile.call(handle),
      sync: async () => {
        await sync.call(handle)
        if (write) Object.assign(known, { stat: undefined, bytes: undefined })
      },
    })
  }
  const readdir = async (target: fs.PathLike, options: { withFileTypes: true }) => {
    if (String(target) === path.dirname(file)) known.bytes = undefined
    return real.readdir(target, options)
  }
  const spies = [
    spyOn(fs.promises, "lstat").mockImplementation(lstat as typeof real.lstat),
    spyOn(fs.promises, "open").mockImplementation(open as typeof real.open),
    spyOn(fs.promises, "readdir").mockImplementation(readdir as typeof real.readdir),
  ]
  return () => {
    spies.forEach((spy) => spy.mockRestore())
    Object.defineProperty(process, "platform", platform)
  }
}
// The Mac code path takes its workbook lock with Perl.
const likeMac = test.skipIf(process.platform === "win32" || !fs.existsSync("/usr/bin/perl"))

likeMac("a Mac's NFS share that repeats an edited file's old content does not hide the edit from a save", async () => {
  await using temp = await tmpdir()
  const { scope, pins, prepared, working } = await settled(temp.path)
  const edit = async (check: () => Promise<unknown>) => {
    const restore = rememberOnMac(working, true)
    try {
      fs.writeFileSync(working, "new")
      await expect(check()).rejects.toThrow(changed)
    } finally {
      restore()
    }
  }
  await edit(() => WorkbookFiles.settle(scope, pins, prepared))
  expect(fs.readFileSync(working, "utf8")).toBe("new")

  const current = [(await WorkbookFiles.read(scope, "room/Working.xlsx")).pin, pins[1]!]
  const next = await WorkbookFiles.prepare(scope, current, Buffer.from("approved"))
  const lock = await WorkbookFiles.settle(scope, current, next)
  await edit(() => WorkbookFiles.commit(scope, current, next)).finally(() => lock?.close())
  expect(fs.readFileSync(working, "utf8")).toBe("new")
})

likeMac("on a Mac's NFS share the content of a source without write access is still current", async () => {
  await using temp = await tmpdir()
  const { scope, pins, prepared, working, returned } = await settled(temp.path)
  const restore = rememberOnMac(returned, false)
  try {
    fs.writeFileSync(returned, "other")
    await expect(WorkbookFiles.settle(scope, pins, prepared)).rejects.toThrow(changed)
  } finally {
    restore()
  }
  expect(fs.readFileSync(working, "utf8")).toBe("old")
})

test("making a share report a file's current state changes neither the file nor its times", async () => {
  await using temp = await tmpdir()
  const { dest, original } = workbook(temp.path)
  fs.utimesSync(dest, 100, 100)
  const before = fs.lstatSync(dest, { bigint: true })
  await Bun.sleep(20)
  await WorkbookFiles.refresh(dest)
  const after = fs.lstatSync(dest, { bigint: true })
  expect([after.mtimeNs, after.ctimeNs, after.ino, after.size]).toEqual([
    before.mtimeNs,
    before.ctimeNs,
    before.ino,
    before.size,
  ])
  expect(fs.readFileSync(dest)).toEqual(original)
  // A missing file is for the caller's own checks to report.
  await WorkbookFiles.refresh(dest + ".missing")
  expect(fs.readdirSync(temp.path)).toEqual(["Working.xlsx"])
})

test("the workbook is read last, after its sources and the staged copy", async () => {
  await using temp = await tmpdir()
  const { scope, pins, prepared, working, staged } = await settled(temp.path)
  const open = fs.promises.open
  // A colleague saves while the staged copy is still being read back.
  const reading = spyOn(fs.promises, "open").mockImplementation((file, ...rest) => {
    if (file === staged) fs.writeFileSync(working, "new")
    return open(file, ...rest)
  })
  try {
    await expect(WorkbookFiles.settle(scope, pins, prepared)).rejects.toThrow(changed)
  } finally {
    reading.mockRestore()
  }
  expect(fs.readFileSync(working, "utf8")).toBe("new")
})

test.skipIf(process.platform !== "linux")(
  "the workbook stays locked from its last read until it is replaced",
  async () => {
    await using temp = await tmpdir()
    const { scope, pins, prepared, working } = await settled(temp.path)
    const free = () => Bun.spawnSync(["/usr/bin/flock", "-n", working, "true"]).exitCode === 0
    expect(free()).toBe(true)
    const lock = await WorkbookFiles.settle(scope, pins, prepared)
    expect(free()).toBe(false)
    await lock?.close()
    expect(free()).toBe(true)
  },
)

test("a restore refuses a workbook edited while its earlier version is staged, even if its size and times repeat", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = await save("approved")
  const staged = await WorkbookFiles.stageRestore(scope, saved, temp.path)
  if (staged.status !== "staged") throw new Error(staged.status)
  const stale = rememberStats([dest])
  try {
    fs.writeFileSync(dest, "COLLEAGU")
    expect(await WorkbookFiles.finishRestore(scope, staged)).toBe("changed")
  } finally {
    stale.mockRestore()
    await WorkbookFiles.releaseRestore(staged)
  }
  expect(fs.readFileSync(dest, "utf8")).toBe("COLLEAGU")
  expect(fs.readdirSync(temp.path).sort()).toEqual(["Archive", "Working.xlsx"])
})

test("a restore works after a network share comes back with another device number, but not over another file", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const before = fs.readFileSync(dest, "utf8")
  const reconnected = <T extends { parent: string; stamp: string }>(saved: T) => ({
    ...saved,
    parent: saved.parent.replace(/^\d+/, "7"),
    stamp: saved.stamp.replace(/^\d+/, "7"),
  })
  const saved = reconnected(await save("approved"))
  const folder = { ...saved, parent: "7/1" }
  expect(await restoreWorkbook(scope, folder, temp.path)).toBe("changed")
  const file = { ...saved, stamp: saved.stamp.replace(/^7\/\d+/, "7/1") }
  expect(await restoreWorkbook(scope, file, temp.path)).toBe("changed")
  fs.writeFileSync(dest, "COLLEAGU")
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("COLLEAGU")
  fs.writeFileSync(dest, "approved")
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest, "utf8")).toBe(before)
})

test("Save As is exclusive inside a selected folder", async () => {
  await using temp = await tmpdir()
  const scope = {
    projectId: "Sample",
    revision: "1",
    root: temp.path,
    folders: ["room"],
    files: ["Working.xlsx"],
    logs: [],
  }
  fs.mkdirSync(path.join(temp.path, "room"))
  await expect(WorkbookFiles.read(scope, "New.xlsx", true)).rejects.toThrow()
  await expect(WorkbookFiles.read(scope, "room/../New.xlsx", true)).rejects.toThrow()
  const pin = (await WorkbookFiles.read(scope, "room/New.xlsx", true)).pin
  const create = () => installWorkbook(scope, [pin], Buffer.from("new"))
  expect(await create()).toBeUndefined()
  await expect(create()).rejects.toThrow()
  expect(fs.readdirSync(path.join(temp.path, "room"))).toEqual(["New.xlsx"])
  expect(fs.readFileSync(path.join(temp.path, "room", "New.xlsx"), "utf8")).toBe("new")
})

test("Save As works on a Mac's SMB share, which has no hard links, and still never replaces a file", async () => {
  await using temp = await tmpdir()
  const room = path.join(temp.path, "room")
  const file = path.join(room, "New.xlsx")
  const scope = { projectId: "Sample", revision: "1", root: temp.path, folders: ["room"], files: [], logs: [] }
  fs.mkdirSync(room)
  const { pin } = await WorkbookFiles.read(scope, "room/New.xlsx", true)
  const create = () => installWorkbook(scope, [pin], Buffer.from("new"))
  const unsupported = () => Promise.reject(Object.assign(new Error("not supported"), { code: "ENOTSUP" }))
  const linking = spyOn(fs.promises, "link").mockImplementation(unsupported)
  const renaming = spyOn(fs.promises, "rename")
  try {
    // A colleague's file that appears after the last check is kept.
    linking.mockImplementationOnce(() => {
      fs.writeFileSync(file, "colleague")
      return unsupported()
    })
    await expect(create()).rejects.toThrow()
    expect(fs.readFileSync(file, "utf8")).toBe("colleague")
    fs.unlinkSync(file)
    // A failure on the way leaves nothing behind.
    renaming.mockImplementationOnce(() => Promise.reject(new Error("share disconnected")))
    await expect(create()).rejects.toThrow("share disconnected")
    expect(fs.readdirSync(room)).toEqual([])
    expect(await create()).toBeUndefined()
    expect(fs.readFileSync(file, "utf8")).toBe("new")
    expect(fs.readdirSync(room)).toEqual(["New.xlsx"])
  } finally {
    linking.mockRestore()
    renaming.mockRestore()
  }
})

// What an office app leaves while a workbook is open: its lock file and, on Windows, a handle
// that refuses write sharing, locally and on a network share alike.
async function openInExcel(file: string, lock = "~$" + path.basename(file)) {
  const marker = path.join(path.dirname(file), lock)
  fs.writeFileSync(marker, "busy")
  const holder = process.platform === "win32" ? await holdOpen(file) : undefined
  return {
    close: async () => {
      await holder?.close()
      fs.rmSync(marker, { force: true })
    },
  }
}

async function holdOpen(file: string) {
  const holder = Bun.spawn(
    [
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$f = [System.IO.File]::Open($env:QA_TEST_WORKBOOK, 'Open', 'Read', 'Read'); 'open'; [Console]::In.ReadLine() | Out-Null",
    ],
    { env: { ...process.env, QA_TEST_WORKBOOK: file }, stdin: "pipe", stdout: "pipe" },
  )
  await holder.stdout.getReader().read()
  return {
    close: async () => {
      holder.kill()
      await holder.exited
    },
  }
}

function workbook(root: string, file = "Working.xlsx") {
  const scope = {
    projectId: "Sample",
    root,
    files: [file],
    folders: [],
    revision: "1",
    logs: [{ file, sheet: "Questions", create: false, revision: "2" }],
  }
  const dest = path.join(root, file)
  const original = Buffer.from([0, 1, 2, 255, 252, 0])
  fs.writeFileSync(dest, original)
  const save = async (text: string) =>
    (await installWorkbook(scope, [(await WorkbookFiles.read(scope, file)).pin], Buffer.from(text)))!
  return { scope, dest, original, save }
}

// On a Mac's SMB share, a file still open for writing reports times the client made up. Opened again after
// it was closed, it reports the server's.
test("a save and its Restore go through when a file's times settle only after it is closed", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const open = fs.promises.open
  const guessing = spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode)
    if (flags !== "wx") return handle
    const stat = handle.stat.bind(handle) as (options: { bigint: true }) => Promise<fs.BigIntStats>
    const guess = async () => {
      const actual = await stat({ bigint: true })
      actual.mtimeNs += 1_600_000n
      actual.ctimeNs += 1_600_000n
      return actual
    }
    return Object.assign(handle, { stat: guess })
  })
  try {
    const saved = await save("approved")
    expect(fs.readFileSync(dest, "utf8")).toBe("approved")
    expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
    expect(fs.readFileSync(dest)).toEqual(original)
  } finally {
    guessing.mockRestore()
  }
})

test("another fiber keeps running while a large workbook saves", async () => {
  await using temp = await tmpdir()
  const { scope, dest } = workbook(temp.path)
  fs.writeFileSync(dest, Buffer.alloc(18 * 1024 * 1024, 7))
  const pin = (await WorkbookFiles.read(scope, scope.logs[0]!.file)).pin
  let ticks = 0
  const during = await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forkChild(Effect.forever(Effect.sleep("1 millis").pipe(Effect.andThen(Effect.sync(() => ticks++)))))
      return yield* Effect.promise(async () => {
        const start = ticks
        await installWorkbook(scope, [pin], Buffer.alloc(18 * 1024 * 1024, 9))
        return ticks - start
      })
    }),
  )
  expect(during).toBeGreaterThan(0)
  expect(fs.readFileSync(dest)).toEqual(Buffer.alloc(18 * 1024 * 1024, 9))
})

// A colleague in LibreOffice or on a Mac may only leave a lock file, so it blocks saving on Windows too.
// One also outlives a crashed app, so the refusal says which file to delete.
test.each(["~$Working.xlsx", ".~lock.Working.xlsx#"])(
  "the lock file %s blocks saving until it is gone",
  async (lock) => {
    await using temp = await tmpdir()
    const { scope, dest, original, save } = workbook(temp.path)
    fs.writeFileSync(path.join(temp.path, lock), "Colleague")
    await expect(save("blocked")).rejects.toThrow(
      `Close the open workbook and compare again. If nobody has it open, delete the lock file "${lock}" in the same folder.`,
    )
    expect(fs.readFileSync(dest)).toEqual(original)
    fs.rmSync(path.join(temp.path, lock))
    const saved = await save("approved")
    fs.writeFileSync(path.join(temp.path, lock), "Colleague")
    expect(await restoreWorkbook(scope, saved, temp.path)).toBe("locked")
    expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  },
)

// Windows itself refuses to write a workbook an app holds open, even when its lock file is missing.
test.skipIf(process.platform !== "win32")("a workbook held open without a lock file blocks saving", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = await save("approved")
  const holder = await holdOpen(dest)
  await expect(save("blocked")).rejects.toThrow("Close the open workbook")
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("locked")
  await holder.close()
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
})

test("a workbook-only grant archives pre-save bytes without granting access to the copies", async () => {
  await using temp = await tmpdir()
  const { scope, original, save } = workbook(temp.path)
  const dir = path.join(temp.path, "Archive")
  fs.mkdirSync(path.join(temp.path, "Archive Policy"))
  const draft = await WorkbookFiles.prepare(
    scope,
    [(await WorkbookFiles.read(scope, scope.logs[0]!.file)).pin],
    Buffer.from("draft"),
  )
  await WorkbookFiles.unstage(path.join(temp.path, scope.logs[0]!.file), draft)
  expect(fs.existsSync(dir)).toBe(false)
  await save("first")
  const [file] = fs.readdirSync(dir)
  expect(file).toMatch(/^Working \d{4}-\d\d-\d\dT\d\d-\d\d-\d\d.*\.xlsx$/)
  const copy = path.join(dir, file!)
  expect(fs.readFileSync(copy)).toEqual(original)
  await expect(Diligence.resolveRead(scope, copy, "file")).rejects.toThrow("Outside selection")
  const saved = await save("second")
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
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
  const saved = await save("approved")
  const dir = path.join(temp.path, "Archive")
  const [name] = fs.readdirSync(dir)
  expect(Buffer.byteLength(name!)).toBeLessThanOrEqual(255)
  expect(name!.slice(0, prefix.length)).toBe(prefix)
  expect(name!.slice(prefix.length)).toMatch(/^ \d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z [a-f0-9]{8}\.xlsx$/)
  expect(name!.endsWith(" " + saved.backup.slice(0, 8) + ".xlsx")).toBe(true)
  expect(fs.readFileSync(path.join(dir, name!))).toEqual(original)
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

test("an existing numbered Archive beside a nested log keeps its name and earlier copies", async () => {
  await using temp = await tmpdir()
  const folder = path.join(temp.path, "room", "work")
  const dir = path.join(folder, "00 - ArChIvEs")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "old.xlsx"), "existing")
  const { original, scope } = workbook(folder)
  const qa = { ...scope.logs[0]!, file: "room/work/Working.xlsx" }
  const nested = { ...scope, logs: [qa], root: temp.path, folders: ["room"], files: [] }
  await installWorkbook(nested, [(await WorkbookFiles.read(nested, qa.file)).pin], Buffer.from("approved"))
  expect(fs.readdirSync(folder).sort()).toEqual(["00 - ArChIvEs", "Working.xlsx"])
  expect(fs.readFileSync(path.join(dir, "old.xlsx"), "utf8")).toBe("existing")
  const copies = fs.readdirSync(dir).filter((name) => name !== "old.xlsx")
  expect(copies).toHaveLength(1)
  expect(fs.readFileSync(path.join(dir, copies[0]!))).toEqual(original)
})

test("a save that did not happen removes its Archive copy, and only while that still holds the original", async () => {
  await using temp = await tmpdir()
  const { scope, original, save } = workbook(temp.path)
  await save("first")
  const dir = path.join(temp.path, "Archive")
  const [earlier] = fs.readdirSync(dir)
  const attempt = async () => {
    const pins = [(await WorkbookFiles.read(scope, scope.logs[0]!.file)).pin]
    const prepared = await WorkbookFiles.prepare(scope, pins, Buffer.from("second"))
    await WorkbookFiles.unstage(pins[0]!.absolute, prepared)
    await WorkbookFiles.archive(scope, pins[0]!, prepared, await WorkbookFiles.verifyPin(scope, pins[0]!))
    return prepared
  }
  const abandoned = await attempt()
  expect(fs.readdirSync(dir)).toHaveLength(2)
  expect(await WorkbookFiles.forget(scope, abandoned)).toBe(true)
  expect(fs.readdirSync(dir)).toEqual([earlier!])
  expect(fs.readFileSync(path.join(dir, earlier!))).toEqual(original)
  expect(await WorkbookFiles.forget(scope, abandoned)).toBe(true)

  // What someone else wrote under the same name stays.
  const edited = await attempt()
  fs.writeFileSync(path.join(dir, edited.archive!), "COLLE")
  expect(await WorkbookFiles.forget(scope, edited)).toBe(false)
  expect(fs.readFileSync(path.join(dir, edited.archive!), "utf8")).toBe("COLLE")
  // A name that leads out of the Archive is never followed.
  expect(await WorkbookFiles.forget(scope, { ...edited, archive: "../Working.xlsx" })).toBe(false)
  expect(fs.readFileSync(path.join(temp.path, "Working.xlsx"), "utf8")).toBe("first")
})

test("an unavailable Archive prevents replacement and retains the previous Restore", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const dir = path.join(temp.path, "Archive")
  const saved = await save("first")
  fs.renameSync(dir, path.join(temp.path, "moved"))
  fs.writeFileSync(dir, "occupied")
  await expect(save("second")).rejects.toThrow('A file named "Archive" is in the way.')
  expect(fs.readFileSync(dest, "utf8")).toBe("first")
  expect(fs.readFileSync(dir, "utf8")).toBe("occupied")
  fs.unlinkSync(dir)
  fs.renameSync(path.join(temp.path, "moved"), dir)
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

test("a redirected archive cannot send a workbook outside the deal", async () => {
  await using temp = await tmpdir()
  await using other = await tmpdir()
  const { dest, original, save } = workbook(temp.path)
  fs.symlinkSync(other.path, path.join(temp.path, "99_ARCHIVE"), "junction")
  await expect(save("approved")).rejects.toThrow("Archive")
  expect(fs.readFileSync(dest)).toEqual(original)
  expect(fs.readdirSync(other.path)).toEqual([])
})

test("restore puts the Archive copy back once, keeps that copy and never needs a private one", async () => {
  await using temp = await tmpdir()
  await using data = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const saved = await save("approved")
  const copy = path.join(temp.path, "Archive", saved.archive!)
  expect(await restoreWorkbook(scope, saved, data.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
  expect(fs.readFileSync(copy)).toEqual(original)
  expect(await restoreWorkbook(scope, saved, data.path)).toBe("changed")
  expect(fs.readdirSync(data.path)).toEqual([])
  expect(fs.readdirSync(temp.path).sort()).toEqual(["Archive", "Working.xlsx"])
})

test("restore says that the Archive copy is gone or was edited, and works once it is back", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const saved = await save("approved")
  const dir = path.join(temp.path, "Archive")
  const copy = path.join(dir, saved.archive!)
  const restore = () => restoreWorkbook(scope, saved, temp.path)
  fs.renameSync(copy, copy + ".moved")
  expect(await restore()).toBe("archive-missing")
  fs.renameSync(copy + ".moved", copy)
  fs.renameSync(dir, path.join(temp.path, "moved"))
  expect(await restore()).toBe("archive-missing")
  fs.renameSync(path.join(temp.path, "moved"), dir)
  for (const text of ["COLLEA", ""]) {
    fs.writeFileSync(copy, text)
    expect(await restore()).toBe("archive-changed")
  }
  fs.writeFileSync(copy, original)
  fs.linkSync(copy, copy + ".linked")
  expect(await restore()).toBe("archive-changed")
  fs.unlinkSync(copy + ".linked")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  // Newer edits matter more than what happened to the copy.
  fs.writeFileSync(dest, "COLLEAGU")
  expect(await restore()).toBe("changed")
  fs.writeFileSync(dest, "approved")
  // The Archive folder can get another name that still says what it is.
  fs.writeFileSync(copy, original)
  fs.renameSync(dir, path.join(temp.path, "99 - Archive"))
  fs.mkdirSync(path.join(temp.path, "00 - Archive"))
  expect(await restore()).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

// Saves made before Restore used the Archive copy recorded only a private one.
async function savedPrivately(data: string, { archive: _, ...saved }: WorkbookFiles.Prepared, original: Buffer) {
  fs.mkdirSync(path.join(data, "qa-backups"), { mode: 0o700 })
  await fs.promises.writeFile(path.join(data, "qa-backups", saved.backup), original, { mode: 0o600 })
  return saved
}

test("restore still reads the private copy of a save made before the update, which is then discarded", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const saved = await savedPrivately(temp.path, await save("approved"), original)
  fs.rmSync(path.join(temp.path, "Archive"), { recursive: true })
  const file = path.join(temp.path, "qa-backups", saved.backup)
  // A matching copy outside the private directory is refused.
  fs.writeFileSync(path.join(temp.path, saved.backup), original)
  expect(await restoreWorkbook(scope, { ...saved, backup: "../" + saved.backup }, temp.path)).toBe("backup")
  fs.writeFileSync(file, "tampered")
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("backup")
  fs.writeFileSync(file, original)
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
  expect(await WorkbookFiles.discard(temp.path, saved)).toBe(true)
  expect(fs.readdirSync(path.join(temp.path, "qa-backups"))).toEqual([])
})

test("restore refuses a newer save, an Excel lock, and a changed file with the same length and mtime", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const first = await save("first")
  const second = await save("second")
  expect(await restoreWorkbook(scope, first, temp.path)).toBe("changed")
  const excel = await openInExcel(dest)
  expect(await restoreWorkbook(scope, second, temp.path)).toBe("locked")
  expect(fs.readFileSync(dest, "utf8")).toBe("second")
  await excel.close()
  const time = fs.statSync(dest).mtime
  fs.writeFileSync(dest, "edited")
  fs.utimesSync(dest, time, time)
  expect(await restoreWorkbook(scope, second, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("edited")
})

test("restore checks file identity and current access", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = await save("approved")
  expect(await restoreWorkbook({ ...scope, files: [] }, saved, temp.path)).not.toBe("restored")
  fs.writeFileSync(dest + ".other", "approved")
  fs.renameSync(dest + ".other", dest)
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
})

test("an old restore cannot undo a second approved save, even after restoring that save", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const first = await save("approved once")
  const second = await save("approved twice")
  expect(await restoreWorkbook(scope, first, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved twice")
  expect(await restoreWorkbook(scope, second, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved once")
  expect(await restoreWorkbook(scope, first, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved once")
})

test("a linked workbook or a locked workbook cannot be restored", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = await save("approved")
  const restore = () => restoreWorkbook(scope, saved, temp.path)
  const libreOffice = await openInExcel(dest, ".~lock.Working.xlsx#")
  expect(await restore()).toBe("locked")
  await libreOffice.close()
  fs.linkSync(dest, dest + ".other")
  expect(await restore()).not.toBe("restored")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  expect(fs.readFileSync(dest + ".other", "utf8")).toBe("approved")
})

test("restore can be retried after a lock clears", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const saved = await save("approved")
  const excel = await openInExcel(dest)
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("locked")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  await excel.close()
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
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
    logs: [{ file: "room/Working.xlsx", sheet: "Questions", create: false, revision: "2" }],
  }
  const original = (await WorkbookFiles.read(scope, scope.logs[0]!.file)).pin
  const saved = (await installWorkbook(scope, [original], Buffer.from("approved")))!
  const next = (await WorkbookFiles.read(scope, scope.logs[0]!.file)).pin
  const moved = path.join(temp.path, "moved")
  fs.renameSync(room, moved)
  fs.mkdirSync(room)
  fs.copyFileSync(path.join(moved, "Working.xlsx"), dest)

  await expect(installWorkbook(scope, [next], Buffer.from("stale"))).rejects.toThrow("changed")
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
  expect(fs.readFileSync(path.join(moved, "Working.xlsx"), "utf8")).toBe("approved")
})

test("backdating a replacement or changed bytes does not make the saved workbook eligible for restore", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = await save("approved")
  fs.writeFileSync(dest, "modified")
  fs.utimesSync(dest, 100, 100)
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("modified")

  fs.writeFileSync(dest + ".other", "approved")
  fs.renameSync(dest + ".other", dest)
  fs.utimesSync(dest, 100, 100)
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("changed")
  expect(fs.readFileSync(dest, "utf8")).toBe("approved")
})

test("restore allows timestamp changes while approval still requires a fresh comparison", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  const saved = await save("approved")
  const pin = (await WorkbookFiles.read(scope, scope.logs[0]!.file)).pin
  fs.utimesSync(dest, 100, 100)

  await expect(installWorkbook(scope, [pin], Buffer.from("stale"))).rejects.toThrow("changed")
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

test("a save is recognized when Windows gives it the creation time of the workbook it replaced", async () => {
  await using temp = await tmpdir()
  const { scope, dest, original, save } = workbook(temp.path)
  // Windows reuses the creation time of a file that lost its name up to 15 seconds ago, as when Excel saves.
  fs.renameSync(dest, dest + ".old")
  fs.renameSync(dest + ".old", dest)
  const before = (await WorkbookFiles.read(scope, scope.logs[0]!.file)).pin.stamp
  const saved = await save("approved")
  // Not every drive does that, so also record another creation time. Linux keeps it, and still compares it.
  const birth = process.platform === "linux" ? [] : ["1"]
  const other = { ...saved, stamp: [...saved.stamp.split("/").slice(0, 7 - birth.length), ...birth].join("/") }
  for (const record of [saved, other])
    expect(await WorkbookFiles.outcome(scope, { ...record, file: scope.logs[0]!.file, before })).toBe("saved")
  expect(await restoreWorkbook(scope, other, temp.path)).toBe("restored")
  expect(fs.readFileSync(dest)).toEqual(original)
})

// Windows chmod does not expose Unix group or other permission bits.
test.skipIf(process.platform === "win32")("save and restore retain workbook mode", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  fs.chmodSync(dest, 0o664)
  const saved = await save("approved")
  expect(fs.statSync(dest).mode & 0o777).toBe(0o664)
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
  expect(fs.statSync(dest).mode & 0o777).toBe(0o664)
})

test.skipIf(process.platform === "win32")(
  "restore and cleanup refuse a redirected private backup directory",
  async () => {
    await using temp = await tmpdir()
    const { scope, dest, original, save } = workbook(temp.path)
    const saved = await savedPrivately(temp.path, await save("approved"), original)
    const backup = path.join(temp.path, "qa-backups")
    const redirected = path.join(temp.path, "unowned")
    fs.renameSync(backup, redirected)
    fs.symlinkSync(redirected, backup, "dir")
    expect(await restoreWorkbook(scope, saved, temp.path)).toBe("backup")
    expect(await WorkbookFiles.discard(temp.path, saved)).toBe(false)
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
    const saved = await save("approved")
    expect(acl()).toBe(expected)
    expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
    expect(acl()).toBe(expected)
    expect(fs.readFileSync(dest)).toEqual(original)
  },
)

test.skipIf(process.platform !== "linux")("a real OS flock blocks saving and restoring", async () => {
  await using temp = await tmpdir()
  const { scope, dest, save } = workbook(temp.path)
  const saved = await save("approved")
  const fd = fs.openSync(dest, "r")
  try {
    // flock inherits and locks this open file description until finally closes it.
    expect(Bun.spawnSync(["/usr/bin/flock", "-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).exitCode).toBe(0)
    await expect(save("blocked")).rejects.toThrow("Close the open workbook")
    expect(await restoreWorkbook(scope, saved, temp.path)).toBe("locked")
    expect(fs.readFileSync(dest, "utf8")).toBe("approved")
    expect(fs.readdirSync(path.join(temp.path, "Archive"))).toEqual([saved.archive!])
  } finally {
    fs.closeSync(fd)
  }
  expect(await restoreWorkbook(scope, saved, temp.path)).toBe("restored")
})

test.skipIf(process.platform !== "win32")(
  "save and restore keep the access set on a colleague's workbook on Windows",
  async () => {
    await using temp = await tmpdir()
    const root = path.join(temp.path, "a [literal] folder")
    fs.mkdirSync(root)
    const { scope, dest, original, save } = workbook(root)
    const acl = (configure = false) => {
      const script = `
$ErrorActionPreference = 'Stop'
$path = $env:QA_TEST_WORKBOOK
$access = [System.Security.AccessControl.AccessControlSections]::Access
$acl = [System.IO.File]::GetAccessControl($path, $access)
if ($env:QA_TEST_CONFIGURE -eq '1') {
  $sid = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'ReadAttributes', 'Allow')
  $acl.AddAccessRule($rule)
  [System.IO.File]::SetAccessControl($path, $acl)
  $acl = [System.IO.File]::GetAccessControl($path, $access)
  # Only an administrator, as in CI, can make this another account's file. Elsewhere the owner stays the same.
  icacls $path /setowner '*S-1-5-18' | Out-Null
  if ($LASTEXITCODE -ne 0 -and $env:CI) { exit 1 }
}
$acl.GetSecurityDescriptorSddlForm($access)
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

    const saved = await save("approved")
    expect(acl()).toBe(explicit)
    expect(await restoreWorkbook(scope, saved, root)).toBe("restored")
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
    const pins = async () => [(await WorkbookFiles.read(scope, scope.logs[0]!.file)).pin]
    const draft = await WorkbookFiles.prepare(scope, await pins(), Buffer.from("draft"))
    await WorkbookFiles.unstage(path.join(scope.root, scope.logs[0]!.file), draft)
    expect(fs.readdirSync(deal)).toEqual(["Working.xlsx"])
    const saved = (await installWorkbook(scope, await pins(), Buffer.from("approved")))!
    expect(fs.readFileSync(dest, "utf8")).toBe("approved")
    const [copy] = fs.readdirSync(path.join(deal, "Archive"))
    expect(fs.readFileSync(path.join(deal, "Archive", copy!))).toEqual(original)
    expect(await restoreWorkbook(scope, saved, data)).toBe("restored")
    expect(fs.readFileSync(dest)).toEqual(original)
  },
)
