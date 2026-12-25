export * as WorkbookFiles from "./files.js"

import { spawn, type SpawnOptions } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { comparablePathKey } from "@opencode/util/path"
import { isUnavailable, unavailableMessage } from "../../environment/files.js"
import { isArchiveFolder } from "../archive.js"
import type { Diligence } from "../scope.js"

// Every function here is async so a slow or stalled share never blocks the server's event loop.
// Saves and restores read every pinned workbook and the staged copy again in full, hashes
// included, outside any database transaction (see settle). Inside the final transaction, commit
// only compares each file's current stat with its pin and renames, to cover the short gap since.
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const identity = (stat: fs.BigIntStats) => [stat.dev, stat.ino].join("/")
const sameIdentity = (stamp: string, stat: fs.BigIntStats) => stamp.split("/", 2).join("/") === identity(stat)
const stampOf = (stat: fs.BigIntStats, hash: string) =>
  [identity(stat), stat.mtimeNs, stat.ctimeNs, stat.size, hash, stat.birthtimeNs].join("/")
// Everything but the content hash, for the stat checks inside the final transaction.
const metadata = (stamp: string) =>
  stamp
    .split("/")
    .filter((_, index) => index !== 5)
    .join("/")
const changed = "The workbook or selection changed. Compare the current files again."

/** What the disk or a permission stopped, or undefined for any other fault. */
function refusal(error: unknown): "readonly" | "full" | "missing" | undefined {
  // Staging reports a copy that it could not remove next to what went wrong first.
  if (error instanceof AggregateError) return refusal(error.errors[0])
  if (!(error instanceof Error) || !("code" in error)) return
  if (error.code === "EACCES" || error.code === "EPERM" || error.code === "EROFS") return "readonly"
  if (error.code === "ENOSPC" || error.code === "EDQUOT") return "full"
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return "missing"
}
const refusals = {
  readonly: "The workbook or its folder is read-only, or you don't have permission for it.",
  full: "The disk is full.",
  missing: "The workbook or its folder can't be found. It may have been moved or deleted.",
}

/** What to tell the banker about an error from the file system, or undefined for any other error. */
export function explain(error: unknown) {
  const kind = refusal(error)
  if (kind) return refusals[kind]
  if (isUnavailable(error)) return unavailableMessage
  if (error instanceof Error && "code" in error) return `The workbook could not be read or written (${error.code}).`
}
// The cause comes first, since the chat line shows only the first sentence.
const because = (message: string, cause: unknown) =>
  new Error([explain(cause), message].filter(Boolean).join(" "), { cause })

const lstat = (file: string) =>
  fs.promises.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
const exists = async (file: string) => (await lstat(file)) !== undefined
// No link or junction on the way. Windows keeps a folder's typed casing, which
// realpath may not, so compare the way Diligence.resolveRead does.
const canonical = async (file: string) =>
  comparablePathKey(await fs.promises.realpath(file)) === comparablePathKey(file)
const noFollow = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
// Every read, and every last look at a file before one is replaced, opens it here. A share's client
// may answer path lookups from memory, but opening a file makes it ask the server.
const openCurrent = (file: string) => fs.promises.open(file, fs.constants.O_RDONLY | noFollow)

// Except a Mac's NFS client: it repeats an edited file's old times and content for up to a minute,
// however the file is opened for reading. Flushing a handle opened for writing makes it ask the server,
// without changing the file. Where that is refused, listing the folder refreshes the content, but not
// always the times, so only a full read notices an edit then. The checks that follow report any problem.
export async function refresh(file: string) {
  await fs.promises
    .open(file, fs.constants.O_RDWR | noFollow)
    .then((handle) => handle.sync().finally(() => handle.close()))
    .catch(() => fs.promises.readdir(path.dirname(file), { withFileTypes: true }))
    .catch(() => undefined)
}
const maxNameBytes = 255

// The model can't replace a log that is set.
export const advice = (scope: Diligence.Scope, file: string, otherwise: string) =>
  scope.qa?.file === file ? "The banker can change the Q&A log in Project Settings." : otherwise

async function checkNew(scope: Diligence.Scope, pin: { file: string; absolute: string }) {
  if (await exists(pin.absolute))
    throw new Error(`A file with this name already exists. ${advice(scope, pin.file, "Choose a new name.")}`)
}

export async function read(scope: Diligence.Scope, file: string, create = false, held?: fs.promises.FileHandle) {
  const base = await locate(scope, file, create)
  if (create) {
    await checkNew(scope, base)
    return { pin: { ...base, stamp: "missing" }, bytes: Buffer.alloc(0) }
  }
  const { stamp, bytes } = await readFile(base.absolute, held)
  return { pin: { ...base, stamp }, bytes }
}

/** Whether file access covers this log. A selected root file grants no rights to create a sibling. */
export function inAccess(access: Pick<Diligence.Scope, "folders" | "files">, file: string, create?: boolean) {
  const parts = file.split("/")
  if (!/\.xlsx$/i.test(file) || parts.some((p) => !p || p === "." || p === ".." || /[\\:\x00-\x1f]/.test(p)))
    return false
  return parts.length > 1 ? access.folders.includes(parts[0]!) : !create && access.files.includes(file)
}

// Re-check the grant at the final commit point as well as using
// resolveRead and FileAccess for the initial banker-selected sources.
async function locate(scope: Diligence.Scope, file: string, create: boolean) {
  if (create && (!/\.xlsx$/i.test(file) || /[\\:\x00-\x1f]/.test(file)))
    throw new Error("The name of a new log must end in .xlsx and can't contain : or \\.")
  if (!inAccess(scope, file, create)) throw new Error("Choose an XLSX workbook in the current selection.")
  const absolute = path.join(scope.root, file)
  const dir = path.dirname(absolute)
  const parent = await fs.promises.lstat(dir, { bigint: true })
  if (!parent.isDirectory() || !(await canonical(dir))) throw new Error(changed)
  return { file, absolute, create, parent: identity(parent) }
}

async function regularFile(absolute: string) {
  if (process.platform === "darwin") await refresh(absolute)
  const stat = await fs.promises.lstat(absolute, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || !(await canonical(absolute)))
    throw new Error("The workbook is a link to another file. Choose the original file.")
  if (stat.size > 20n * 1024n * 1024n) throw new Error("The workbook is over 20 MB. Use a smaller workbook.")
  if (stat.size === 0n) throw new Error("The workbook file is empty. Choose another workbook.")
  return stat
}

async function readFile(absolute: string, held?: fs.promises.FileHandle) {
  const stat = await regularFile(absolute)
  const handle = held ?? (await openCurrent(absolute))
  try {
    const actual = await handle.stat({ bigint: true })
    if (!actual.isFile() || identity(actual) !== identity(stat) || actual.size !== stat.size) throw new Error(changed)
    const bytes = await handle.readFile()
    const stamp = stampOf(actual, digest(bytes))
    const latest = await fs.promises.lstat(absolute, { bigint: true })
    if (
      identity(latest) !== identity(actual) ||
      latest.nlink !== 1n ||
      latest.ctimeNs !== actual.ctimeNs ||
      latest.mtimeNs !== actual.mtimeNs
    )
      throw new Error(changed)
    return { stamp, bytes, mode: Number(actual.mode & 0o777n), uid: Number(actual.uid) }
  } finally {
    if (!held) await handle.close()
  }
}
export type Pin = Awaited<ReturnType<typeof read>>["pin"]

class Locked extends Error {}
const closeFirst = "Close the open workbook and compare again."

// Reads a pin again in full, through `held` when its file is already open, and returns its bytes.
async function verifyPin(scope: Diligence.Scope, pin: Pin, held?: fs.promises.FileHandle) {
  const current = await read(scope, pin.file, pin.create, held)
  if (!isDeepStrictEqual(current.pin, pin)) throw new Error(changed)
  return current.bytes
}

// Reads every pin again in full and returns the target's bytes.
export async function verifyInputs(scope: Diligence.Scope, pins: readonly Pin[]) {
  const [original] = await Promise.all(pins.map((pin) => verifyPin(scope, pin)))
  return original!
}

// The checks for inside the final transaction, after settle or verifyInputs has read everything in full.
async function sameFile(absolute: string, stamp: string) {
  await regularFile(absolute)
  const handle = await openCurrent(absolute)
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || metadata(stampOf(stat, "")) !== metadata(stamp)) throw new Error(changed)
  } finally {
    await handle.close()
  }
}

export async function samePin(scope: Diligence.Scope, pin: Pin) {
  const base = await locate(scope, pin.file, pin.create)
  if (base.absolute !== pin.absolute || base.parent !== pin.parent) throw new Error(changed)
  if (!pin.create) return sameFile(pin.absolute, pin.stamp)
  await checkNew(scope, pin)
}

export async function checkWritable(target: Pin) {
  const folder = path.dirname(target.absolute)
  const name = path.basename(target.absolute)
  // On every platform: a colleague in LibreOffice or on a Mac may leave only this file. One can also
  // outlive a crashed app, so say which file to delete.
  for (const lock of [`~$${name}`, `.~lock.${name}#`]) {
    const found = await exists(path.join(folder, lock)).catch((error: NodeJS.ErrnoException) => {
      // The workbook can fit even when the filesystem rejects a longer lock filename.
      if (error.code === "ENAMETOOLONG" && Buffer.byteLength(lock) > maxNameBytes) return false
      throw error
    })
    if (found)
      throw new Locked(`${closeFirst} If nobody has it open, delete the lock file "${lock}" in the same folder.`)
  }
  await fs.promises.access(target.create ? folder : target.absolute, fs.constants.W_OK)
  if (target.create || (process.platform !== "win32" && process.platform !== "darwin")) return
  // Office apps on Windows hold an open workbook without write sharing, locally and on a share,
  // so opening it for writing notices one whose lock file is missing. On a Mac, the last checks can
  // rely on the workbook's times only if it opens for writing (see refresh).
  const handle = await fs.promises.open(target.absolute, "r+").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EBUSY") throw new Locked(closeFirst, { cause: error })
    throw error
  })
  await handle.close()
}

export async function verify(scope: Diligence.Scope, pins: readonly Pin[]) {
  const original = await verifyInputs(scope, pins)
  await checkWritable(pins[0]!)
  return original
}

// Writes a new file and returns its stamp.
async function exclusive(file: string, bytes: Buffer, original?: string) {
  const handle = await fs.promises.open(file, "wx+", 0o600)
  try {
    const written = await write(handle, file, bytes, original).finally(() => handle.close())
    // Apply Windows security after closing the data handle.
    if (original && process.platform === "win32") await preserveAccess(original, file)
    // While a file is open for writing, a share's client may report times it made up. Take the stamp
    // that later checks compare from the closed file, and confirm it still is the one written here.
    const current = await readFile(file)
    if (!sameIdentity(current.stamp, written) || !current.bytes.equals(bytes)) throw new Error(changed)
    return current.stamp
  } catch (error) {
    await fs.promises.unlink(file).catch((cleanup) => {
      throw new AggregateError([error, cleanup], "Could not stage the workbook or remove its temporary file.")
    })
    throw error
  }
}

async function write(handle: fs.promises.FileHandle, file: string, bytes: Buffer, original?: string) {
  if (original && process.platform === "darwin") await preserveAccess(original, file)
  await handle.truncate(0)
  await handle.writeFile(bytes)
  const copy = Buffer.alloc(bytes.length)
  let offset = 0
  while (offset < copy.length) {
    const { bytesRead } = await handle.read(copy, offset, copy.length - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  if (offset !== bytes.length || !copy.equals(bytes)) throw new Error("Failed to verify saved bytes.")
  if (original && process.platform !== "darwin" && process.platform !== "win32") await preserveAccess(original, file)
  await handle.sync()
  return handle.stat({ bigint: true })
}

// Resolves with the exit status, or null when the program could not start.
function run(command: string, args: string[], options: SpawnOptions) {
  return new Promise<number | null>((resolve) => {
    const child = spawn(command, args, options)
    child.once("error", () => resolve(null))
    child.once("close", (code) => resolve(code))
  })
}

async function preserveAccess(original: string, file: string) {
  if (process.platform === "win32") return copyWindowsAccess(original, file)
  const status = await run(
    "/bin/cp",
    [...(process.platform === "darwin" ? ["-p"] : ["--attributes-only", "--preserve=mode,ownership"]), original, file],
    {},
  )
  if (status === 0) return
  // Says so when the original is gone.
  await fs.promises.lstat(original)
  throw new Error("Could not preserve workbook permissions.")
}

// The Windows calls wait for the drive, so they run in a worker: a slow share must not block the server.
async function copyWindowsAccess(original: string, file: string) {
  const { Worker } = await import("node:worker_threads")
  const worker = new Worker(new URL("./windows-access-worker.js", import.meta.url), { workerData: { original, file } })
  const problem = await new Promise<string>((resolve) => {
    worker.once("message", resolve)
    worker.once("error", (error) => resolve(error.message))
    worker.once("exit", () => resolve("Windows permission check did not complete."))
  }).finally(() => worker.terminate())
  if (problem) throw new Error(`Could not preserve workbook permissions. ${problem}`)
}

async function lockTarget(target: Pin) {
  // Windows refuses replacement of a workbook opened without delete sharing.
  if (target.create || process.platform === "win32") return
  await regularFile(target.absolute)
  const handle = await openCurrent(target.absolute)
  // The child locks the same open file description. Closing our handle
  // releases it only after the final verification and replacement.
  const options = { stdio: ["ignore", "ignore", "ignore", handle.fd] } satisfies SpawnOptions
  const status =
    process.platform === "darwin"
      ? await run(
          "/usr/bin/perl",
          ["-MFcntl=:flock", "-e", 'open($f, "<&=3") or exit 1; flock($f, LOCK_EX|LOCK_NB) or exit 75;'],
          options,
        )
      : await run("/usr/bin/flock", ["-n", "-E", "75", "3"], options)
  if (status === 0 && sameIdentity(target.stamp, await handle.stat({ bigint: true }))) return handle
  await handle.close()
  if (status === 0) throw new Error(changed)
  if (status === 75) throw new Locked(closeFirst)
  throw new Error("Could not obtain a workbook lock.")
}

const backupName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.xlsx$/

async function backupFile(data: string, name: string, create = false) {
  if (!backupName.test(name)) throw new Error("Invalid backup name.")
  const dir = path.join(data, "qa-backups")
  if (create) await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await fs.promises.lstat(dir)
  if (
    !stat.isDirectory() ||
    !(await canonical(dir)) ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  )
    throw new Error("Private backup location unavailable.")
  return path.join(dir, name)
}

/** A copy of the original that one save wrote, so only that same file is ever removed again. */
export type Copy = { file: string; stamp: string }

// The private copy that Restore uses. The caller has just checked that access still stands.
export async function backup(data: string, saved: Prepared, original: Buffer) {
  try {
    await exclusive(await backupFile(data, saved.backup, true), original)
  } catch (cause) {
    const full = refusal(cause) === "full" ? "The disk is full. " : ""
    throw new Error(`${full}Could not keep the copy that Restore needs on this computer. The Q&A log is unchanged.`, {
      cause,
    })
  }
}

const noArchive = "Could not create and verify the Archive copy. The Q&A log is unchanged."

/** The Archive folder beside the log, and whether this call created it. */
export async function archiveFolder(target: Pin) {
  try {
    const parent = path.dirname(target.absolute)
    const matches = (await fs.promises.readdir(parent, { withFileTypes: true })).filter((entry) =>
      isArchiveFolder(entry.name),
    )
    const folder = matches
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()[0]
    const dir = path.join(parent, folder ?? "Archive")
    if (!folder) {
      if (matches.some((entry) => entry.isSymbolicLink())) throw new Error(changed)
      await fs.promises.mkdir(dir, { mode: 0o700 })
    }
    if (!(await fs.promises.lstat(dir)).isDirectory() || !(await canonical(dir))) throw new Error(changed)
    return { dir, created: !folder }
  } catch (cause) {
    throw because(noArchive, cause)
  }
}

// Confirming the log authorizes this one sibling backup.
// Derive both the directory and filename here, without accepting a destination from the model.
export async function archive(
  scope: Diligence.Scope,
  target: Pin,
  saved: Prepared,
  original: Buffer,
): Promise<Copy | undefined> {
  if (scope.qa?.file !== target.file || scope.qa.create) return
  const { dir } = await archiveFolder(target)
  try {
    const timestamp = new Date().toISOString().replaceAll(":", "-")
    const suffix = ` ${timestamp} ${saved.backup.slice(0, 8)}.xlsx`
    const stem = path.parse(target.absolute).name
    // encodeInto stops at a complete code point and reports how many UTF-16 units fit.
    const { read } = new TextEncoder().encodeInto(stem, new Uint8Array(maxNameBytes - Buffer.byteLength(suffix)))
    const file = path.join(dir, stem.slice(0, read) + suffix)
    return { file, stamp: await exclusive(file, original, target.absolute) }
  } catch (cause) {
    throw because(noArchive, cause)
  }
}

async function readBackup(data: string, saved: { backup: string; hash: string }) {
  const file = await backupFile(data, saved.backup)
  const copy = await readFile(file)
  if (
    (process.getuid && (copy.uid !== process.getuid() || (copy.mode & 0o077) !== 0)) ||
    digest(copy.bytes) !== saved.hash
  )
    throw new Error("Private backup copy could not be verified.")
  return { file, bytes: copy.bytes }
}

export const backupKey = (scope: Pick<Diligence.Scope, "projectId" | "root">) =>
  JSON.stringify(["qa.lastSave", scope.projectId, scope.root])

export async function discard(data: string, saved: unknown): Promise<boolean> {
  if (
    !saved ||
    typeof saved !== "object" ||
    !("backup" in saved) ||
    typeof saved.backup !== "string" ||
    !("hash" in saved) ||
    typeof saved.hash !== "string"
  )
    return false
  const prior = !("previous" in saved) || (await discard(data, saved.previous))
  if ("created" in saved && saved.created === true) return prior
  const backup = { backup: saved.backup, hash: saved.hash }
  return readBackup(data, backup)
    .then((copy) => fs.promises.unlink(copy.file))
    .then(
      () => prior,
      (error: NodeJS.ErrnoException) => prior && error.code === "ENOENT",
    )
}

// Removes the copies of a save that did not happen. False means one could not be removed.
export async function forget(data: string, saved: Prepared, archived?: Copy) {
  const discarded = await discard(data, { backup: saved.backup, hash: saved.hash })
  if (!archived) return discarded
  return readFile(archived.file)
    .then(async (current) => {
      if (!sameSavedFile(current.stamp, archived.stamp)) return false
      await fs.promises.unlink(archived.file)
      return discarded
    })
    .catch((error: NodeJS.ErrnoException) => discarded && error.code === "ENOENT")
}

/** Every private copy, by name. */
export async function backups(data: string) {
  const names = await fs.promises.readdir(path.join(data, "qa-backups")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  return names.filter((name) => backupName.test(name))
}

export async function removeBackup(data: string, name: string) {
  await fs.promises.unlink(await backupFile(data, name))
}

type Saved = { backup: string; hash: string; parent: string; stamp: string }
export type Prepared = Saved & { file: string; before: string }

function temporary(absolute: string, backup: string) {
  if (!backupName.test(backup)) throw new Error(changed)
  return path.join(path.dirname(absolute), ".qa-" + backup.slice(0, -5) + ".tmp")
}

// Stage next to the destination so the identity recorded before the rename
// is the one Restore must find afterwards, even if another writer races us.
export async function prepare(scope: Diligence.Scope, pins: readonly Pin[], bytes: Buffer): Promise<Prepared> {
  await verify(scope, pins)
  const target = pins[0]!
  const backup = randomUUID() + ".xlsx"
  const stamp = await exclusive(temporary(target.absolute, backup), bytes, target.create ? undefined : target.absolute)
  return {
    file: target.file,
    backup,
    hash: target.create ? digest(Buffer.alloc(0)) : target.stamp.split("/")[5]!,
    parent: target.parent,
    before: target.stamp,
    stamp,
  }
}

export async function unstage(absolute: string, saved: Saved) {
  const dir = path.dirname(absolute)
  const temp = temporary(absolute, saved.backup)
  if (!(await canonical(dir)) || identity(await fs.promises.lstat(dir, { bigint: true })) !== saved.parent) return
  const stat = await lstat(temp)
  if (stat?.isFile() && sameIdentity(saved.stamp, stat)) await fs.promises.unlink(temp)
}

// The last slow step, right before the final transaction and outside it: every pin and the staged
// copy read again in full and compared on their whole stamp, hash included. A share can keep a
// file's size and times through an edit, so only the content proves nobody changed it since it was
// pinned. The workbook itself comes last, read under the lock this returns. Hold it until after
// replace.
export async function settle(scope: Diligence.Scope, pins: readonly Pin[], saved: Prepared) {
  const target = pins[0]!
  if (target.stamp !== saved.before || target.parent !== saved.parent) throw new Error(changed)
  await Promise.all(pins.slice(1).map((pin) => verifyPin(scope, pin)))
  if ((await readFile(temporary(target.absolute, saved.backup))).stamp !== saved.stamp) throw new Error(changed)
  const lock = await lockTarget(target)
  try {
    await verifyPin(scope, target, lock)
    await checkWritable(target)
    return lock
  } catch (error) {
    await lock?.close()
    throw error
  }
}

// Only current stats, so the caller can run this and replace inside its database transaction
// without holding the database across a long read or copy on a share.
export async function confirm(scope: Diligence.Scope, pins: readonly Pin[], saved: Prepared) {
  const target = pins[0]!
  if (target.stamp !== saved.before || target.parent !== saved.parent) throw new Error(changed)
  await Promise.all([
    sameFile(temporary(target.absolute, saved.backup), saved.stamp),
    ...pins.slice(1).map((pin) => samePin(scope, pin)),
  ])
  await checkWritable(target)
  await samePin(scope, target)
}

// Until this starts, the workbook is certainly unchanged. If it fails, only looking at the
// workbook tells (see outcome): a share can lose the reply to a rename it carried out.
export async function replace(target: Pin, saved: Prepared) {
  const temp = temporary(target.absolute, saved.backup)
  if (target.create) {
    // Linking fails when the name is taken, so it never replaces a colleague's file.
    const linked = await fs.promises.link(temp, target.absolute).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOTSUP") return false
        throw error
      },
    )
    if (linked) return fs.promises.unlink(temp)
    return claim(temp, target.absolute)
  }
  await fs.promises.rename(temp, target.absolute).catch((error: NodeJS.ErrnoException) => {
    if (process.platform === "win32" && error.code === "EBUSY") throw new Locked(closeFirst, { cause: error })
    throw error
  })
}

// A Mac's SMB client has no hard links. Creating an empty file fails when the name is taken too,
// and the staged copy then replaces only that empty file.
async function claim(temp: string, file: string) {
  const handle = await fs.promises.open(file, "wx", 0o600)
  const empty = identity(await handle.stat({ bigint: true }).finally(() => handle.close()))
  await fs.promises.rename(temp, file).catch(async (error) => {
    const left = await fs.promises.lstat(file, { bigint: true }).catch(() => undefined)
    if (left?.size === 0n && identity(left) === empty) await fs.promises.unlink(file)
    throw error
  })
}

export async function commit(scope: Diligence.Scope, pins: readonly Pin[], saved: Prepared) {
  await confirm(scope, pins, saved)
  await replace(pins[0]!, saved)
}

export async function outcome(
  scope: Diligence.Scope,
  saved: Prepared,
  // Where the private copy of the original must be. A Restore makes none.
  data?: string,
): Promise<"original" | "created" | "saved" | "uncertain"> {
  try {
    const absolute = path.join(scope.root, saved.file)
    await unstage(absolute, saved)
    if (saved.before === "missing" && !(await exists(absolute))) return "original"
    const { pin } = await read(scope, saved.file)
    if (pin.parent !== saved.parent) return "uncertain"
    if (sameSavedFile(pin.stamp, saved.stamp)) {
      if (saved.before === "missing") return "created"
      if (data) await readBackup(data, saved)
      return "saved"
    }
    if (sameSavedFile(pin.stamp, saved.before)) return "original"
  } catch {
    // Missing or unreadable is not proof that the original survived.
  }
  return "uncertain"
}

// Whether the file is the version from before the save.
export async function undone(scope: Diligence.Scope, saved: Saved & { file: string }) {
  try {
    return (await read(scope, saved.file)).pin.stamp.split("/")[5] === saved.hash
  } catch {
    return false
  }
}

function sameSavedFile(current: string, saved: string) {
  const [dev, ino, mtime, ctime, size, hash, birth] = saved.split("/")
  const actual = current.split("/")
  if (!birth) return [dev, ino, mtime, ctime, size, hash].join("/") === actual.slice(0, 6).join("/")
  if (dev !== actual[0] || ino !== actual[1] || size !== actual[4] || hash !== actual[5]) return false
  // Linux can give a new file the inode of one just removed, and only the creation time tells them apart.
  // macOS may move that time back when mtime is set earlier, and Windows can give a replaced workbook the
  // creation time of the file that had its name before.
  return process.platform !== "linux" || birth === actual[6]
}

const failure = (error: unknown) => {
  if (error instanceof Locked) return "locked" as const
  const kind = refusal(error)
  if (kind) return kind
  return error instanceof Error && error.message === changed ? ("changed" as const) : ("unavailable" as const)
}

// Reads the backup and the current workbook, stages the copy and settles it, outside any
// database transaction. finishRestore then runs only the stat checks and the rename.
export async function stageRestore(scope: Diligence.Scope, saved: Saved, data: string) {
  const log = scope.qa
  if (!log || log.create) return { status: "unavailable" as const }
  try {
    const original = await readBackup(data, saved).catch(() => undefined)
    if (!original) return { status: "backup" as const }
    const current = (await read(scope, log.file)).pin
    // A network share that was reconnected, or opened at another address, can have another device number. The numbers of
    // the folder and the file, its size and its content still tell whether this is the saved workbook.
    const device = current.parent.split("/", 1)[0]!
    const here = (saved: string) => saved.replace(/^\d+/, device)
    if (current.parent !== here(saved.parent) || !sameSavedFile(current.stamp, here(saved.stamp)))
      return { status: "changed" as const }
    // Strictly recheck the newly read pin, including metadata, before rename.
    const prepared = await prepare(scope, [current], original.bytes)
    const lock = await settle(scope, [current], prepared).catch(async (error) => {
      await unstage(current.absolute, prepared).catch(() => undefined)
      throw error
    })
    return { status: "staged" as const, pins: [current], prepared, lock }
  } catch (error) {
    return { status: failure(error) }
  }
}

type StagedRestore = Extract<Awaited<ReturnType<typeof stageRestore>>, { status: "staged" }>

// Uncertain means that the rename failed. Only looking at the workbook then tells (see outcome).
export async function finishRestore(scope: Diligence.Scope, staged: StagedRestore) {
  try {
    await confirm(scope, staged.pins, staged.prepared)
  } catch (error) {
    return failure(error)
  }
  return replace(staged.pins[0]!, staged.prepared).then(
    () => "restored" as const,
    (error) => (error instanceof Locked ? ("locked" as const) : ("uncertain" as const)),
  )
}

// Whatever happened to a staged restore, let go of the workbook and leave no copy behind.
export async function releaseRestore(staged: StagedRestore) {
  await staged.lock?.close().catch(() => undefined)
  await unstage(staged.pins[0]!.absolute, staged.prepared).catch(() => undefined)
}
