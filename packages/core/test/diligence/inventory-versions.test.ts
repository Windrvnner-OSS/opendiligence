import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { InventoryVersions } from "@opencode/core/diligence/inventory-versions"
import { Environment } from "@opencode/core/environment/index"
import type { Diligence } from "@opencode/core/diligence/scope"

test("fresh versions match local file metadata and omit missing files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "deal-versions-"))
  try {
    await fs.mkdir(path.join(root, "selected"))
    await fs.writeFile(path.join(root, "selected", "one.pdf"), "one")
    await fs.writeFile(path.join(root, "selected", "two.pdf"), "two")
    const scope: Diligence.Scope = {
      projectId: "versions",
      root,
      revision: "1",
      folders: ["selected"],
      files: [],
      logs: [],
    }
    const files = ["selected/one.pdf", "selected/two.pdf", "selected/missing.pdf"]
    const actual = await InventoryVersions.read(scope, files, new AbortController().signal)
    for (const file of files.slice(0, 2))
      expect(actual.get(file)).toBe(Environment.stampOf(await fs.lstat(path.join(root, file), { bigint: true })))
    expect(actual.has(files[2]!)).toBe(false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("individually selected files get versions without requiring folder selection", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "deal-file-version-"))
  try {
    await fs.mkdir(path.join(root, "selected"))
    await fs.writeFile(path.join(root, "selected", "one.pdf"), "one")
    const scope: Diligence.Scope = { projectId: "versions-file", root, revision: "1", folders: [], files: ["selected/one.pdf"], logs: [] }
    const actual = await InventoryVersions.read(scope, ["selected/one.pdf"], new AbortController().signal)
    expect(actual.get("selected/one.pdf")).toBe(Environment.stampOf(await fs.lstat(path.join(root, "selected", "one.pdf"), { bigint: true })))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== "win32")("Windows batched stamps match local lstat", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "deal-batch-"))
  try {
    await fs.mkdir(path.join(root, "selected"))
    await fs.writeFile(path.join(root, "selected", "one.pdf"), "one")
    await fs.writeFile(path.join(root, "selected", "two.pdf"), "two")
    const worker = new Worker(new URL("../../src/diligence/windows-versions-worker.js", import.meta.url), {
      workerData: { root, folders: ["selected"] },
    })
    const batch = await new Promise<Record<string, Record<string, string>>>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
    }).finally(() => worker.terminate())
    for (const file of ["one.pdf", "two.pdf"])
      expect(batch.selected?.[file]).toBe(
        Environment.stampOf(await fs.lstat(path.join(root, "selected", file), { bigint: true })),
      )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
