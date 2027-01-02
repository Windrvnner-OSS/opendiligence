export * as InventoryVersions from "./inventory-versions.js"

import path from "node:path"
import { Environment } from "../environment/index.js"
import { Diligence } from "./scope.js"

/** Fresh versions of previously verified files, with directory batching on compatible Windows shares. */
export async function read(scope: Diligence.Scope, files: string[], signal: AbortSignal) {
  const versions = new Map<string, string>()
  if (process.platform === "win32" && typeof Bun !== "undefined" && files.length) {
    const { Worker } = await import("node:worker_threads")
    const folders = [...new Set(files.map((file) => path.dirname(file)))]
    const worker = new Worker(new URL("./windows-versions-worker.js", import.meta.url), {
      workerData: { root: scope.root, folders },
    })
    const batch = await new Promise<Record<string, Record<string, string> | undefined>>((resolve) => {
      worker.once("message", resolve)
      worker.once("error", () => resolve({}))
      worker.once("exit", () => resolve({}))
    }).finally(() => worker.terminate())
    signal.throwIfAborted()
    for (const file of files) {
      const folder = path.dirname(file)
      const name = path.basename(file)
      const rows = Object.hasOwn(batch, folder) ? batch[folder] : undefined
      const stamp = rows && Object.hasOwn(rows, name) ? rows[name] : undefined
      if (stamp) versions.set(file, stamp)
    }
  }
  const remaining = files.filter((file) => !versions.has(file))
  const entries = await Diligence.metadata(scope, signal, remaining)
  for (const { path, stat } of entries) if (stat?.isFile()) versions.set(path, Environment.stampOf(stat))
  return versions
}
