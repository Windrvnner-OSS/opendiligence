import { dlopen } from "bun:ffi"
import path from "node:path"
import { parentPort, workerData } from "node:worker_threads"

const DACL_SECURITY_INFORMATION = 0x4
const SE_DACL_AUTO_INHERIT_REQ = 0x100
const SE_DACL_AUTO_INHERITED = 0x400

// advapi32 is a KnownDLL, so it always loads from System32.
const { GetFileSecurityW, SetFileSecurityW } = dlopen("advapi32.dll", {
  GetFileSecurityW: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
  SetFileSecurityW: { args: ["ptr", "u32", "ptr"], returns: "i32" },
}).symbols

const wide = (file: string) => Buffer.from(path.toNamespacedPath(file) + "\0", "utf16le")

function read(file: string) {
  const size = new Uint32Array(1)
  GetFileSecurityW(wide(file), DACL_SECURITY_INFORMATION, null, 0, size)
  const rules = Buffer.alloc(size[0]!)
  return GetFileSecurityW(wide(file), DACL_SECURITY_INFORMATION, rules, rules.length, size) ? rules : undefined
}

// Copies the access rules exactly as they are, so a workbook moved out of a stricter folder keeps that folder's rules.
// SetFileSecurityW is the call that doesn't replace them with the current folder's. The owner isn't copied: only an
// administrator may make a colleague the owner. Returns what went wrong, or nothing.
function copy(original: string, file: string) {
  const expected = read(original)
  const current = read(file)
  if (!expected || !current) return "Could not read permissions."
  if (current.equals(expected)) return ""
  const rules = Buffer.from(expected)
  // Windows keeps the mark that rules were inherited only when the request bit comes with it.
  const control = rules.readUInt16LE(2)
  if (control & SE_DACL_AUTO_INHERITED) rules.writeUInt16LE(control | SE_DACL_AUTO_INHERIT_REQ, 2)
  if (!SetFileSecurityW(wide(file), DACL_SECURITY_INFORMATION, rules)) return "Could not apply permissions."
  return read(file)?.equals(expected) ? "" : "Permissions did not verify."
}

parentPort?.postMessage(copy(workerData.original, workerData.file))
