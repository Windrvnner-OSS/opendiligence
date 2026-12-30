import { expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Schema } from "effect"
import { DealChanges } from "@opencode/core/diligence/changes"
import { Diligence } from "@opencode/core/diligence/scope"
import { tmpdir } from "../fixture/tmpdir"

test("filters local dates before limiting results and breaks equal timestamps by path", () => {
  const start = +new Date(2026, 2, 8)
  const end = +new Date(2026, 2, 9)
  const entries = Array.from({ length: 220 }, (_, index) => ({
    path: String(index).padStart(3, "0"),
    created: start - index,
    modified: index < 110 ? end : start,
    size: index,
  })).reverse()
  entries.push({ path: "late", created: start - 1, modified: end - 1, size: 4 })
  const range = { date: "modified", since: "2026-03-08", before: "2026-03-09" } as const
  const first = DealChanges.recent(entries, range)
  expect(first.total).toBe(111)
  expect(first.files[0]).toMatchObject({ path: "late", bytes: 4 })
  expect(first.files[1]?.path).toBe("110")
  expect(first.files).toHaveLength(100)
  expect(first.files.at(-1)?.path).toBe("208")
  expect(first.truncated).toBe(true)
  expect(first.notes.join()).toContain("Showing 100 of 111")
  expect(first).not.toHaveProperty("next")
  expect(DealChanges.Input.fields).not.toHaveProperty("offset")
  expect(DealChanges.recent(entries.slice(0, 100), {}).truncated).toBe(false)
  expect(DealChanges.recent(entries, {}).files[0]?.path).toBe("000")
  expect(Schema.is(DealChanges.Input)({ since: "2026-02-30" })).toBe(false)
})

test("unknown creation dates are never inferred from modification time", () => {
  const files = [{ path: "old", created: null, modified: 12345, size: 0 }]
  expect(DealChanges.recent(files, {}).files[0]?.created).toBe("unknown")
  const filtered = DealChanges.recent(files, { since: "1970-01-01" })
  expect(filtered.files).toEqual([])
  expect(filtered.notes.join()).toContain("old")
})

test("a cancelled metadata scan submits only three file checks before stopping", async () => {
  await using dir = await tmpdir()
  const files = ["one", "two", "three", "four"]
  const scope = { root: dir.path, projectId: "atlas", files, folders: [], logs: [], revision: "1" }
  const controller = new AbortController()
  const checks = spyOn(fs, "lstat")
  try {
    const scan = Diligence.metadata(scope, controller.signal, files)
    controller.abort()
    expect(await scan.catch((error) => error)).toBe(controller.signal.reason)
    expect(checks).toHaveBeenCalledTimes(3)
  } finally {
    checks.mockRestore()
  }
})

test("each request sees current permitted paths once, including copies with old modification times", async () => {
  await using dir = await tmpdir()
  const root = await fs.realpath(dir.path)
  const scope = {
    root,
    projectId: "atlas",
    folders: ["VDR", "VDR", "Offline", "99_ARCHIVE"],
    files: ["Gone.txt"],
    logs: [],
    revision: "1",
  }
  const at = (name: string) => path.join(root, name)
  for (const file of [
    "VDR/Model.xlsx",
    "VDR/Archive/Old.txt",
    "99_ARCHIVE/old.txt",
    "VDR/~$Model.xlsx",
    "VDR/.DS_Store",
    "VDR/.~lock.X#",
    "VDR/~WRL0001.tmp",
    "Private.txt",
  ])
    await Bun.write(at(file), "x")
  await fs.symlink(at("99_ARCHIVE"), at("VDR/link"), "junction")
  const scan = () => Effect.runPromise(DealChanges.scan(scope))
  const first = await scan()
  expect(first.entries.map((e) => e.path)).toEqual(["VDR/Model.xlsx"])
  expect(first.links).toEqual(["VDR/link"])
  expect(first.archives).toEqual(["99_ARCHIVE", "VDR/Archive"])
  expect(first.missing.sort()).toEqual(["Gone.txt", "Offline"])
  await fs.rename(at("VDR/Model.xlsx"), at("VDR/New.xlsx"))
  await fs.utimes(at("VDR/New.xlsx"), 1000, 1000)
  const next = await scan()
  expect(next.entries).toMatchObject([{ path: "VDR/New.xlsx", modified: 1_000_000, size: 1 }])
  await fs.cp(at("VDR/New.xlsx"), at("VDR/Copy.xlsx"), { preserveTimestamps: true })
  const latest = await scan()
  expect(latest.entries).toHaveLength(2)
  for (const entry of latest.entries) {
    const stat = await fs.stat(at(entry.path), { bigint: true })
    expect(entry.created).toBe(stat.birthtimeMs > 0n ? Number(stat.birthtimeMs) : null)
    expect(entry.modified).toBe(Number(stat.mtimeMs))
  }
  await fs.unlink(at("VDR/New.xlsx"))
  await Bun.write(at("VDR/Copy.xlsx"), "replacement")
  expect((await scan()).entries).toMatchObject([{ path: "VDR/Copy.xlsx", size: 11 }])
  expect((await Effect.runPromise(DealChanges.scan({ ...scope, folders: [] }))).entries).toEqual([])
  const signal = AbortSignal.abort()
  expect(await Diligence.list(scope, signal).catch((error) => error)).toBe(signal.reason)
})
