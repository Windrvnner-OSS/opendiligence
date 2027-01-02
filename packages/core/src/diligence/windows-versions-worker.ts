import { dlopen } from "bun:ffi"
import path from "node:path"
import { parentPort, workerData } from "node:worker_threads"

// kernel32 is a Windows KnownDLL. The worker keeps a stalled share off the server's event loop.
const kernel = dlopen("kernel32.dll", {
  CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "ptr" },
  GetFileInformationByHandleEx: { args: ["ptr", "i32", "ptr", "u32"], returns: "i32" },
  GetLastError: { args: [], returns: "u32" },
  CloseHandle: { args: ["ptr"], returns: "i32" },
})

const epoch = 116444736000000000n
const data = workerData as { root: string; folders: string[] }
const results: Record<string, Record<string, string> | undefined> = Object.create(null)
for (const folder of data.folders) {
  const name = Buffer.from(path.toNamespacedPath(path.join(data.root, folder)) + "\0", "utf16le")
  const handle = kernel.symbols.CreateFileW(name, 1, 7, null, 3, 0x02000000, null)
  if (!handle || Number(handle) === -1 || Number(handle) === 18446744073709551615) continue
  const entries: Record<string, string> = Object.create(null)
  const buffer = Buffer.alloc(65536)
  let complete = false
  try {
    while (kernel.symbols.GetFileInformationByHandleEx(handle, 10, buffer, buffer.length)) {
      let at = 0
      while (true) {
        const next = buffer.readUInt32LE(at)
        const length = buffer.readUInt32LE(at + 60)
        const attr = buffer.readUInt32LE(at + 56)
        if (at + 104 + length > buffer.length || length % 2) throw new Error("Invalid directory response")
        const file = buffer.toString("utf16le", at + 104, at + 104 + length)
        if (file !== "." && file !== ".." && !(attr & (0x10 | 0x400))) {
          const modified = (buffer.readBigInt64LE(at + 24) - epoch) * 100n
          const changed = (buffer.readBigInt64LE(at + 32) - epoch) * 100n
          entries[file] = `${buffer.readBigInt64LE(at + 40)}:${modified}:${changed}:${buffer.readBigUInt64LE(at + 96)}`
        }
        if (!next) break
        if (next < 104 || at + next >= buffer.length) throw new Error("Invalid directory response")
        at += next
      }
    }
    complete = kernel.symbols.GetLastError() === 18
  } catch {
    // Unsupported responses fall back to the ordinary per-file metadata checks.
  } finally {
    kernel.symbols.CloseHandle(handle)
  }
  if (complete) results[folder] = entries
}
kernel.close()
parentPort?.postMessage(results)
