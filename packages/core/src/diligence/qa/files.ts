export * as WorkbookFiles from "./files.js"

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { isArchiveFolder } from "../archive.js"
import type { Diligence } from "../scope.js"

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const identity = (stat: fs.BigIntStats) => [stat.dev, stat.ino].join("/")
const changed = "The workbook or selection changed. Compare the current files again."
const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined
const maxNameBytes = 255

// The model can't replace a log that is set.
export const advice = (scope: Diligence.Scope, file: string, otherwise: string) =>
  scope.qa?.file === file ? "The banker can change the Q&A log in Project Settings." : otherwise

// Re-check the grant at the final synchronous commit point as well as using
// resolveRead and FileAccess for the initial banker-selected sources.
export function read(scope: Diligence.Scope, file: string, create = false) {
  const parts = file.split("/")
  if (create && (!/\.xlsx$/i.test(file) || /[\\:\x00-\x1f]/.test(file)))
    throw new Error("The name of a new log must end in .xlsx and can't contain : or \\.")
  if (
    !/\.xlsx$/i.test(file) ||
    parts.some((p) => !p || p === "." || p === ".." || /[\\:\x00-\x1f]/.test(p)) ||
    (parts.length > 1 ? !scope.folders.includes(parts[0]!) : create || !scope.files.includes(file))
  )
    throw new Error("Choose an XLSX workbook in the current selection.")
  const absolute = path.join(scope.root, file)
  const dir = path.dirname(absolute)
  const parent = fs.lstatSync(dir, { bigint: true })
  if (!parent.isDirectory() || fs.realpathSync(dir) !== dir) throw new Error(changed)
  const base = { file, absolute, create, parent: identity(parent) }
  if (create) {
    if (exists(absolute))
      throw new Error(`A file with this name already exists. ${advice(scope, file, "Choose a new name.")}`)
    return { pin: { ...base, stamp: "missing" }, bytes: Buffer.alloc(0) }
  }
  const { stamp, bytes } = readFile(absolute)
  return { pin: { ...base, stamp }, bytes }
}

function readFile(absolute: string) {
  const stat = fs.lstatSync(absolute, { bigint: true })
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.size > 20n * 1024n * 1024n ||
    stat.size === 0n ||
    fs.realpathSync(absolute) !== absolute
  )
    throw new Error("Use a local XLSX file up to 20 MiB. Linked files are excluded.")
  const fd = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const actual = fs.fstatSync(fd, { bigint: true })
    if (!actual.isFile() || identity(actual) !== identity(stat) || actual.size !== stat.size) throw new Error(changed)
    const bytes = fs.readFileSync(fd)
    const stamp = [
      identity(actual),
      actual.mtimeNs,
      actual.ctimeNs,
      actual.size,
      digest(bytes),
      actual.birthtimeNs,
    ].join("/")
    const latest = fs.lstatSync(absolute, { bigint: true })
    if (
      identity(latest) !== identity(actual) ||
      latest.nlink !== 1n ||
      latest.ctimeNs !== actual.ctimeNs ||
      latest.mtimeNs !== actual.mtimeNs
    )
      throw new Error(changed)
    return { stamp, bytes, mode: Number(actual.mode & 0o777n), uid: Number(actual.uid) }
  } finally {
    fs.closeSync(fd)
  }
}
export type Pin = ReturnType<typeof read>["pin"]

class Locked extends Error {}

export function verifyInputs(scope: Diligence.Scope, pins: readonly Pin[]) {
  const target = pins[0]!
  const readPin = (pin: Pin) => {
    const current = read(scope, pin.file, pin.create)
    if (!isDeepStrictEqual(current.pin, pin)) throw new Error(changed)
    return current.bytes
  }
  const original = readPin(target)
  for (const source of pins.slice(1)) readPin(source)
  return original
}

export function checkWritable(target: Pin) {
  const folder = path.dirname(target.absolute)
  const name = path.basename(target.absolute)
  for (const lock of [`~$${name}`, `.~lock.${name}#`]) {
    try {
      if (!exists(path.join(folder, lock))) continue
    } catch (error) {
      // The workbook can fit even when the filesystem rejects a longer lock filename.
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG" && Buffer.byteLength(lock) > maxNameBytes) continue
      throw error
    }
    throw new Locked("Close the open workbook and compare again.")
  }
  fs.accessSync(target.create ? folder : target.absolute, fs.constants.W_OK)
}

export function verify(scope: Diligence.Scope, pins: readonly Pin[]) {
  const original = verifyInputs(scope, pins)
  checkWritable(pins[0]!)
  return original
}

function exclusive(file: string, bytes: Buffer, original?: string) {
  const fd = fs.openSync(file, "wx+", 0o600)
  try {
    let staged: fs.BigIntStats
    try {
      if (original && process.platform === "darwin") preserveAccess(original, file)
      fs.ftruncateSync(fd, 0)
      fs.writeFileSync(fd, bytes)
      const copy = Buffer.alloc(bytes.length)
      let offset = 0
      while (offset < copy.length) {
        const count = fs.readSync(fd, copy, offset, copy.length - offset, offset)
        if (count === 0) break
        offset += count
      }
      if (offset !== bytes.length || !copy.equals(bytes)) throw new Error("Failed to verify saved bytes.")
      if (original && process.platform !== "darwin" && process.platform !== "win32") preserveAccess(original, file)
      fs.fsyncSync(fd)
      staged = fs.fstatSync(fd, { bigint: true })
    } finally {
      fs.closeSync(fd)
    }
    if (!original || process.platform !== "win32") return staged
    // Apply Windows security after closing the data handle, then confirm the staged file still owns the bytes.
    preserveAccess(original, file)
    const secured = fs.lstatSync(file, { bigint: true })
    if (
      identity(secured) !== identity(staged) ||
      secured.size !== staged.size ||
      secured.mtimeNs !== staged.mtimeNs ||
      !readFile(file).bytes.equals(bytes)
    )
      throw new Error(changed)
    return secured
  } catch (error) {
    try {
      fs.unlinkSync(file)
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Could not stage the workbook or remove its temporary file.")
    }
    throw error
  }
}

function preserveAccess(original: string, file: string) {
  const result =
    process.platform === "win32"
      ? spawnSync(
          path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
          [
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(
              `
$ErrorActionPreference = 'Stop'
$phase = 2
try {
  $sections = [System.Security.AccessControl.AccessControlSections]
  $required = $sections::Access -bor $sections::Owner -bor $sections::Group
  $from = [System.IO.File]::GetAccessControl($env:OPENCODE_QA_ORIGINAL, $required)
  $to = [System.IO.File]::GetAccessControl($env:OPENCODE_QA_TEMP, $required)
  $expected = $from.GetSecurityDescriptorSddlForm($required)
  if ($to.GetSecurityDescriptorSddlForm($required) -ceq $expected) { exit 0 }

  # Only mark changed sections for writing. Rewriting an unchanged owner or group can need extra privileges.
  $phase = 3
  foreach ($section in @($sections::Access, $sections::Owner, $sections::Group)) {
    $value = $from.GetSecurityDescriptorSddlForm($section)
    if ($to.GetSecurityDescriptorSddlForm($section) -cne $value) {
      $to.SetSecurityDescriptorSddlForm($value, $section)
    }
  }
  [System.IO.File]::SetAccessControl($env:OPENCODE_QA_TEMP, $to)

  $phase = 4
  $actual = [System.IO.File]::GetAccessControl($env:OPENCODE_QA_TEMP, $required)
  if ($actual.GetSecurityDescriptorSddlForm($required) -cne $expected) { exit $phase }
  exit 0
} catch { exit $phase }
`,
              "utf16le",
            ).toString("base64"),
          ],
          { env: { ...process.env, OPENCODE_QA_ORIGINAL: original, OPENCODE_QA_TEMP: file }, windowsHide: true },
        )
      : spawnSync("/bin/cp", [
          ...(process.platform === "darwin" ? ["-p"] : ["--attributes-only", "--preserve=mode,ownership"]),
          original,
          file,
        ])
  if (result.status === 0) return
  const reason =
    process.platform === "win32"
      ? ({ 2: "Could not read permissions.", 3: "Could not apply permissions.", 4: "Permissions did not verify." }[
          result.status as 2 | 3 | 4
        ] ?? "Windows permission check did not complete.")
      : undefined
  throw new Error(["Could not preserve workbook permissions.", reason].filter(Boolean).join(" "))
}

function lockTarget(target: Pin) {
  // Windows refuses replacement of a workbook opened without delete sharing.
  if (target.create || process.platform === "win32") return
  const fd = fs.openSync(target.absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  const stdio = ["ignore", "ignore", "ignore", fd] as const
  // The child locks the same open file description. Closing our descriptor
  // releases it only after the final verification and replacement.
  const options = { stdio: [...stdio] }
  const result =
    process.platform === "darwin"
      ? spawnSync(
          "/usr/bin/perl",
          ["-MFcntl=:flock", "-e", 'open($f, "<&=3") or exit 1; flock($f, LOCK_EX|LOCK_NB) or exit 75;'],
          options,
        )
      : spawnSync("/usr/bin/flock", ["-n", "-E", "75", "3"], options)
  if (result.status === 0 && identity(fs.fstatSync(fd, { bigint: true })) === target.stamp.split("/", 2).join("/"))
    return fd
  fs.closeSync(fd)
  if (result.status === 0) throw new Error(changed)
  if (result.status === 75) throw new Locked("Close the open workbook and compare again.")
  throw new Error("Could not obtain a workbook lock.")
}

const backupName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.xlsx$/

function backupFile(data: string, name: string, create = false) {
  if (!backupName.test(name)) throw new Error("Invalid backup name.")
  const dir = path.join(data, "qa-backups")
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (
    !stat.isDirectory() ||
    fs.realpathSync(dir) !== dir ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  )
    throw new Error("Private backup location unavailable.")
  return path.join(dir, name)
}

// Confirming the log authorizes this one sibling backup, never a new agent grant.
// Derive both the directory and filename here, without accepting a destination from the model.
function archive(target: Pin, backup: string, original: Buffer) {
  try {
    const parent = path.dirname(target.absolute)
    const matches = fs.readdirSync(parent, { withFileTypes: true }).filter((entry) => isArchiveFolder(entry.name))
    const folder = matches
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()[0]
    const dir = path.join(parent, folder ?? "Archive")
    if (!folder) {
      if (matches.some((entry) => entry.isSymbolicLink())) throw new Error(changed)
      fs.mkdirSync(dir, { mode: 0o700 })
    }
    if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw new Error(changed)
    const timestamp = new Date().toISOString().replaceAll(":", "-")
    const suffix = ` ${timestamp} ${backup.slice(0, 8)}.xlsx`
    const stem = path.parse(target.absolute).name
    // encodeInto stops at a complete code point and reports how many UTF-16 units fit.
    const { read } = new TextEncoder().encodeInto(stem, new Uint8Array(maxNameBytes - Buffer.byteLength(suffix)))
    exclusive(path.join(dir, stem.slice(0, read) + suffix), original, target.absolute)
  } catch (cause) {
    throw new Error("Could not create and verify the Archive copy. The Q&A log is unchanged.", { cause })
  }
}

function readBackup(data: string, saved: { backup: string; hash: string }) {
  const file = backupFile(data, saved.backup)
  const copy = readFile(file)
  if (
    (process.getuid && (copy.uid !== process.getuid() || (copy.mode & 0o077) !== 0)) ||
    digest(copy.bytes) !== saved.hash
  )
    throw new Error("Private backup copy could not be verified.")
  return { file, bytes: copy.bytes }
}

export const backupKey = (scope: Pick<Diligence.Scope, "projectId" | "root">) =>
  JSON.stringify(["qa.lastSave", scope.projectId, scope.root])

export function discard(data: string, saved: unknown): boolean {
  if (
    !saved ||
    typeof saved !== "object" ||
    !("backup" in saved) ||
    typeof saved.backup !== "string" ||
    !("hash" in saved) ||
    typeof saved.hash !== "string"
  )
    return false
  const prior = !("previous" in saved) || discard(data, saved.previous)
  if ("created" in saved && saved.created === true) return prior
  try {
    fs.unlinkSync(readBackup(data, { backup: saved.backup, hash: saved.hash }).file)
    return prior
  } catch (error) {
    return prior && (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}

type Saved = { backup: string; hash: string; parent: string; stamp: string }
export type Prepared = Saved & { file: string; before: string }

function temporary(absolute: string, backup: string) {
  if (!backupName.test(backup)) throw new Error(changed)
  return path.join(path.dirname(absolute), ".qa-" + backup.slice(0, -5) + ".tmp")
}

// Stage next to the destination so the identity recorded before the rename
// is the one Restore must find afterwards, even if another writer races us.
export function prepare(scope: Diligence.Scope, pins: readonly Pin[], bytes: Buffer): Prepared {
  verify(scope, pins)
  const target = pins[0]!
  const backup = randomUUID() + ".xlsx"
  const temp = temporary(target.absolute, backup)
  const stat = exclusive(temp, bytes, target.create ? undefined : target.absolute)
  return {
    file: target.file,
    backup,
    hash: target.create ? digest(Buffer.alloc(0)) : target.stamp.split("/")[5]!,
    parent: target.parent,
    before: target.stamp,
    stamp: [identity(stat), stat.mtimeNs, stat.ctimeNs, stat.size, digest(bytes), stat.birthtimeNs].join("/"),
  }
}

export function unstage(absolute: string, saved: Saved) {
  const dir = path.dirname(absolute)
  const temp = temporary(absolute, saved.backup)
  if (fs.realpathSync(dir) !== dir || identity(fs.lstatSync(dir, { bigint: true })) !== saved.parent) return
  const stat = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false })
  if (stat?.isFile() && identity(stat) === saved.stamp.split("/", 2).join("/")) fs.unlinkSync(temp)
}

// No await between the last check of the original and all inputs and the
// rename. The caller has committed the recovery record before we get here.
export function commit(scope: Diligence.Scope, pins: readonly Pin[], saved: Prepared, data?: string) {
  const target = pins[0]!
  const temp = temporary(target.absolute, saved.backup)
  const lock = lockTarget(target)
  try {
    const original = verify(scope, pins)
    if (target.stamp !== saved.before || target.parent !== saved.parent) throw new Error(changed)
    if (!target.create && data !== undefined) {
      exclusive(backupFile(data, saved.backup, true), original)
      if (scope.qa?.file === target.file && !scope.qa.create) archive(target, saved.backup, original)
    }
    if (readFile(temp).stamp !== saved.stamp) throw new Error(changed)
    verify(scope, pins)
    if (target.create) {
      fs.linkSync(temp, target.absolute)
      fs.unlinkSync(temp)
      return
    }
    try {
      fs.renameSync(temp, target.absolute)
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EBUSY")
        throw new Locked("Close the open workbook and compare again.", { cause: error })
      throw error
    }
    return saved
  } finally {
    if (lock !== undefined) fs.closeSync(lock)
  }
}

// Standalone replacement, including undo (which must not create an undo of the undo).
export function install(scope: Diligence.Scope, pins: readonly Pin[], staged: Buffer, data?: string) {
  const prepared = prepare(scope, pins, staged)
  try {
    return commit(scope, pins, prepared, data)
  } catch (error) {
    unstage(pins[0]!.absolute, prepared)
    if (data) discard(data, prepared)
    throw error
  }
}

export function outcome(scope: Diligence.Scope, saved: Prepared, data: string) {
  try {
    const absolute = path.join(scope.root, saved.file)
    unstage(absolute, saved)
    if (saved.before === "missing" && !exists(absolute)) return "original"
    const { pin } = read(scope, saved.file)
    if (pin.parent !== saved.parent) return "uncertain"
    if (sameSavedFile(pin.stamp, saved.stamp)) {
      if (saved.before === "missing") return "created"
      readBackup(data, saved)
      return "saved"
    }
    if (sameSavedFile(pin.stamp, saved.before)) return "original"
  } catch {
    // Missing or unreadable is not proof that the original survived.
  }
  return "uncertain"
}

// Whether the file is the version from before the save.
export function undone(scope: Diligence.Scope, saved: Saved & { file: string }) {
  try {
    return read(scope, saved.file).pin.stamp.split("/")[5] === saved.hash
  } catch {
    return false
  }
}

function sameSavedFile(current: string, saved: string) {
  const [dev, ino, mtime, ctime, size, hash, birth] = saved.split("/")
  const actual = current.split("/")
  if (!birth) return [dev, ino, mtime, ctime, size, hash].join("/") === actual.slice(0, 6).join("/")
  if (dev !== actual[0] || ino !== actual[1] || size !== actual[4] || hash !== actual[5]) return false
  // macOS may move the creation date back when mtime is set earlier.
  // Keep the additional inode reuse check where birth time is stable.
  return process.platform === "darwin" || birth === actual[6]
}

export function restore(
  scope: Diligence.Scope,
  saved: Saved,
  data: string,
): "changed" | "locked" | "restored" | "unavailable" {
  const log = scope.qa
  if (!log || log.create) return "unavailable"
  try {
    const original = readBackup(data, saved)
    const current = read(scope, log.file).pin
    if (current.parent !== saved.parent || !sameSavedFile(current.stamp, saved.stamp)) return "changed"
    // Strictly recheck the newly read pin, including metadata, before rename.
    install(scope, [current], original.bytes)
    return "restored"
  } catch (error) {
    if (error instanceof Locked) return "locked"
    return error instanceof Error && error.message === changed ? "changed" : "unavailable"
  }
}
