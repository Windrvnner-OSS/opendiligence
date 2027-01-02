import fs from "node:fs/promises"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { Environment } from "../packages/core/src/environment/index"
import { InventoryVersions } from "../packages/core/src/diligence/inventory-versions"
import type { Diligence } from "../packages/core/src/diligence/scope"

const root = process.env.SHARE_ROOT!
const folders = Array.from({ length: 100 }, (_, n) => `batch${n}`)
const files = Array.from({ length: 10000 }, (_, n) => `batch${Math.floor(n / 100)}/${n}.pdf`)
const workerUrl = process.env.PACKAGED
  ? new URL("./windows-versions-worker.js", import.meta.url)
  : new URL("../packages/core/src/diligence/windows-versions-worker.ts", import.meta.url)
const worker = new Worker(workerUrl, { workerData: { root, folders: [...folders, "missing"] } })
const batch = await new Promise<Record<string, Record<string, string>>>((resolve, reject) => {
  worker.once("message", resolve)
  worker.once("error", reject)
  worker.once("exit", (code) => { if (code) reject(new Error(`worker exited ${code}`)) })
}).finally(() => worker.terminate())
const scope: Diligence.Scope = { projectId: "diagnostic", root, folders, files: [], revision: "1", logs: [] }
const versions = await InventoryVersions.read(scope, [...files, "missing/no.pdf"], new AbortController().signal)
for (const file of files) {
  const expected = Environment.stampOf(await fs.lstat(path.join(root, file), { bigint: true }))
  const [folder, name] = file.split("/") as [string, string]
  if (batch[folder]?.[name] !== expected) throw new Error(`batch stamp mismatch: ${file}`)
  if (versions.get(file) !== expected) throw new Error(`inventory stamp mismatch: ${file}`)
}
if (batch.missing || versions.has("missing/no.pdf")) throw new Error("missing-folder fallback failed")
console.log(JSON.stringify({ packaged: !!process.env.PACKAGED, files: files.length, verified: versions.size, missingFallback: true }))
