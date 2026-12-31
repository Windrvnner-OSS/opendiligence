import { AI, ai, Media, Message } from "@opencode/ai/effect"
import { model } from "@opencode/core/plugin/provider/cohere-north-chat"
import { expect } from "bun:test"
import path from "node:path"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { advance, drain } from "../lib/clock"
import { FetchHttpClient } from "effect/http"
import { NorthFiles } from "@opencode/core/diligence/north-files"
import { Diligence } from "@opencode/core/diligence/scope"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { pdfOf } from "../fixture/pdf"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(KV.node))
const base = "https://north.example/api"

const fixture = Effect.gen(function* () {
  const kv = yield* KV.Service
  const tmp = yield* tmpdirScoped()
  const account = crypto.randomUUID()
  const root = tmp.path
  const atlas = {
    projectId: "Atlas",
    root,
    files: ["memo.docx", "scan.pdf", "data.csv", "data.XLSX"],
    folders: [],
    logs: [],
    revision: "1",
  }
  const state = {
    granted: true,
    status: "processed",
    readyAt: Infinity,
    stall: false,
    checkedId: "",
    error: 0,
    quota: Infinity,
    reject: "",
    revoke: false,
    blockDelete: false,
  }
  const copies = new Map<string, File>()
  const removed: string[] = []
  const blocked: string[] = []
  const uploaded: File[] = []
  const checks: string[] = []
  const chats: unknown[] = []
  const fetchFile = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(String(url), init)
      if (request.url === base + "/v1/chat") {
        chats.push(await request.json())
        return Response.json({ conversation_id: "reply", finish_reason: "COMPLETE", messages: [{ content: "done" }] })
      }
      if (request.method === "POST") {
        if (state.reject || copies.size >= state.quota)
          return Response.json(
            { error_code: state.reject || "FILE_COUNT_LIMIT_EXCEEDED" },
            { status: state.reject === "RATE_LIMIT" ? 429 : state.reject === "OUTAGE" ? 503 : 400 },
          )
        const file = (await request.formData()).get("file")
        if (!(file instanceof File)) throw new Error("No file")
        uploaded.push(file)
        const id = "upload-" + uploaded.length
        copies.set(id, file)
        if (state.revoke) state.granted = false
        return Response.json({ id, status: state.status })
      }
      const id = request.url.split("/").at(-1)!
      if (!copies.has(id)) return new Response(null, { status: 404 })
      if (request.method === "DELETE") {
        if (state.blockDelete) {
          blocked.push(id)
          return new Response(null, { status: 503 })
        }
        removed.push(id)
        return Response.json({ id, deleted: copies.delete(id) })
      }
      checks.push(id)
      if (state.stall)
        return new Promise<Response>((_, reject) =>
          request.signal.addEventListener("abort", () => reject(request.signal.reason)),
        )
      if (state.revoke) state.granted = false
      if (state.error) return new Response(null, { status: state.error })
      return Response.json({
        id: state.checkedId || id,
        status: checks.length >= state.readyAt ? "processed" : state.status,
        status_details: state.status === "error" ? "Cannot read this document for synthetic" : null,
      })
    },
    { preconnect: fetch.preconnect },
  )
  const write = (file: string, bytes: string | Uint8Array) =>
    Effect.promise(() => Bun.write(path.join(root, file), bytes))
  const read = (file: string, options: { account?: string; base?: string; token?: string; project?: string } = {}) =>
    NorthFiles.prepare(options.base ?? base, options.token ?? "synthetic", {
      kv,
      account: options.account ?? account,
      scope: Effect.sync(() => ({
        ...atlas,
        projectId: options.project ?? atlas.projectId,
        files: state.granted || options.project === "Beacon" ? atlas.files : [],
      })),
      reads: new Map([["read", file]]),
    }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetchFile))
  const chat = (file: string, result: string) =>
    ai
      .generate({
        model: model("command-r-plus", { baseURL: base, apiKey: "synthetic" }),
        native: { northTools: [{ name: "my_drive" }] },
        messages: [
          Message.user("Review this file"),
          Message.assistant({ type: "tool-call", id: "read", name: "read", input: { path: file } }),
          Message.tool({ id: "read", name: "read", result }),
        ],
      })
      .pipe(
        Effect.provide(AI.layer),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetchFile),
        Effect.provideService(NorthFiles.Current, {
          kv,
          account,
          scope: Effect.sync(() => ({ ...atlas, files: state.granted ? atlas.files : [] })),
          reads: new Map([["read", file]]),
        }),
      )
  return { read, write, state, copies, removed, blocked, uploaded, checks, chat, chats, fetchFile }
})

it.live("North uploads complete PDF and DOCX bytes once across concurrent reads, projects and renewed tokens", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    const pdf = pdfOf(13)
    const docx = yield* Effect.promise(() => Bun.file(new URL("../fixtures/office/memo.docx", import.meta.url)).bytes())
    yield* north.write("scan.pdf", pdf)
    yield* north.write("memo.docx", docx)
    const reads = yield* Effect.all(
      Array.from({ length: 10 }, (_, i) =>
        north.read("scan.pdf", {
          token: i % 2 ? "renewed" : "first",
          project: i % 2 ? "Beacon" : "Atlas",
        }),
      ),
      { concurrency: "unbounded" },
    )
    expect(reads.map((r) => r.ids)).toEqual(Array(10).fill(["upload-1"]))
    expect((yield* north.read("memo.docx")).ids).toEqual(["upload-2"])
    expect(north.uploaded).toHaveLength(2)
    for (const [index, bytes] of [pdf, docx].entries()) {
      const file = north.uploaded[index]!
      expect(file.name).toEndWith(index ? ".docx" : ".pdf")
      expect(Buffer.from(yield* Effect.promise(() => file.arrayBuffer()))).toEqual(Buffer.from(bytes))
    }
    expect((yield* north.read("scan.pdf", { account: "other" })).ids).toEqual(["upload-3"])
    expect((yield* north.read("scan.pdf", { base: "https://another.example/api" })).ids).toEqual(["upload-4"])
    yield* north.write("scan.pdf", pdfOf(14))
    expect((yield* north.read("scan.pdf")).ids).toEqual(["upload-5"])
    north.copies.delete("upload-5")
    expect((yield* north.read("scan.pdf")).ids).toEqual(["upload-6"])
    expect(north.removed).toEqual([])
  }),
)

it.effect("North attaches the original on the first slow read and reuses the same ID", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    yield* north.write("scan.pdf", pdfOf(12))
    north.state.status = "uploaded"
    for (const readyAt of [2, 4]) {
      north.state.readyAt = readyAt
      const job = yield* north.chat("scan.pdf", "local only").pipe(Effect.forkChild)
      yield* advance(() => !!job.pollUnsafe())
      yield* Fiber.join(job)
      expect(north.chats.at(-1)).toMatchObject({ file_ids: ["upload-1"] })
      expect(JSON.stringify(north.chats.at(-1))).not.toContain("Original unavailable")
      expect(north.checks).toEqual(Array(readyAt).fill("upload-1"))
    }
    expect(north.uploaded).toHaveLength(1)
  }),
)

it.live("North retains tabular evidence beyond the sample when only My Files is available", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    for (const name of ["data.csv", "data.XLSX"]) {
      yield* north.write(name, "example")
      yield* north.chat(name, "row ".repeat(1100) + "last row")
      expect(north.chats.at(-1)).toHaveProperty("file_ids")
      expect(JSON.stringify(north.chats.at(-1))).toContain("last row")
    }
  }),
)

it.effect("North retains pending IDs and uses local results on unavailable indexing and transient failures", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    yield* north.write("scan.pdf", pdfOf(12))
    north.state.status = "uploaded"
    const job = yield* north.read("scan.pdf").pipe(Effect.forkChild)
    yield* advance(() => !!job.pollUnsafe())
    const pending = yield* Fiber.join(job)
    expect(pending.notes.get("scan.pdf")).toContain("still processing")
    expect(pending.ids).toEqual([])
    expect(north.checks.length).toBeGreaterThan(1)
    north.state.checkedId = "wrong-file"
    north.state.status = "processed"
    expect((yield* north.read("scan.pdf")).ids).toEqual([])
    north.state.checkedId = ""
    north.state.status = "error"
    expect((yield* north.read("scan.pdf")).notes.get("scan.pdf")).toContain("Check My Files")
    north.state.status = "processed"
    for (const status of [403, 429, 503]) {
      north.state.error = status
      expect((yield* north.read("scan.pdf")).notes.get("scan.pdf")).toContain(`HTTP ${status}`)
    }
    north.state.error = 0
    expect((yield* north.read("scan.pdf")).ids).toEqual(["upload-1"])
    expect(north.uploaded).toHaveLength(1)
    expect(north.removed).toEqual([])
  }),
)

it.effect("the first cached North status check shares the readiness deadline and retains the ID on timeout", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    yield* north.write("scan.pdf", pdfOf(12))
    expect((yield* north.read("scan.pdf")).ids).toEqual(["upload-1"])
    north.state.stall = true
    const job = yield* north.read("scan.pdf").pipe(Effect.forkChild)
    yield* advance(() => north.checks.length === 1)
    yield* TestClock.adjust("2 minutes")
    yield* drain
    expect(job.pollUnsafe()).toBeDefined()
    const pending = yield* Fiber.join(job)
    expect(pending.ids).toEqual([])
    expect(pending.notes.get("scan.pdf")).toContain("timed out")
    north.state.stall = false
    expect((yield* north.read("scan.pdf")).ids).toEqual(["upload-1"])
    expect(north.uploaded).toHaveLength(1)
    expect(north.checks).toEqual(["upload-1", "upload-1"])
  }),
)

it.live("North omits local evidence when the final failed status check outlives access", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    yield* north.write("scan.pdf", pdfOf(12))
    expect((yield* north.read("scan.pdf")).ids).toEqual(["upload-1"])
    north.state.status = "error"
    north.state.revoke = true
    yield* north.chat("scan.pdf", "confidential local result")
    expect(north.checks).toEqual(["upload-1"])
    expect(north.chats[0]).not.toHaveProperty("file_ids")
    expect(JSON.stringify(north.chats[0])).toContain(Diligence.removed)
    expect(JSON.stringify(north.chats[0])).not.toContain("confidential local result")
  }),
)

it.effect("North stops polling if access is withdrawn and keeps the ID for another authorized read", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    yield* north.write("scan.pdf", pdfOf(12))
    north.state.status = "uploaded"
    const job = yield* north.read("scan.pdf").pipe(Effect.forkChild)
    yield* advance(() => north.checks.length > 0)
    north.state.granted = false
    yield* advance(() => !!job.pollUnsafe())
    expect((yield* Fiber.join(job)).notes.get("scan.pdf")).toBe(Diligence.removed)
    expect(north.checks).toEqual(["upload-1"])
    north.state.status = "processed"
    expect((yield* north.read("scan.pdf", { project: "Beacon" })).ids).toEqual(["upload-1"])
    expect(north.uploaded).toHaveLength(1)
  }),
)

it.live("North withholds a file revoked during processing, retains the upload for another project", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    yield* north.write("scan.pdf", pdfOf(12))
    north.state.revoke = true
    expect((yield* north.read("scan.pdf")).ids).toEqual([])
    expect((yield* north.read("scan.pdf")).notes.get("scan.pdf")).toBe(Diligence.removed)
    expect(north.checks).toEqual([])
    expect((yield* north.read("scan.pdf", { project: "Beacon" })).ids).toEqual(["upload-1"])
    expect(north.uploaded).toHaveLength(1)
    expect(north.removed).toEqual([])
  }),
)

for (const limit of [100, 3]) {
  it.live(`North evicts only its least recently used upload at ${limit} files`, () =>
    Effect.gen(function* () {
      const north = yield* fixture
      north.state.quota = limit === 100 ? Infinity : limit
      const read = Effect.fnUntraced(function* (n: number) {
        yield* north.write("data.csv", `value\n${n}`)
        return (yield* north.read("data.csv")).ids
      })
      for (let i = 1; i <= limit; i++) expect(yield* read(i)).toEqual(["upload-" + i])
      expect(yield* read(1)).toEqual(["upload-1"])
      for (const code of ["FILE_SIZE_LIMIT_EXCEEDED", "RATE_LIMIT", "OUTAGE"]) {
        north.state.reject = code
        expect(yield* read(limit + 1)).toEqual([])
        expect(north.removed).toEqual([])
        north.state.reject = ""
      }
      expect(yield* read(limit + 1)).toEqual(["upload-" + (limit + 1)])
      expect(north.removed).toEqual(["upload-2"])
      expect(north.copies.size).toBe(limit)
    }),
  )
}

it.live("North keeps files usable when deletion fails and catches up in LRU order during new uploads", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    const read = Effect.fnUntraced(function* (n: number) {
      yield* north.write("data.csv", String(n))
      return (yield* north.read("data.csv")).ids
    })
    for (let n = 1; n <= 100; n++) yield* read(n)
    north.state.blockDelete = true
    expect(yield* read(101)).toEqual(["upload-101"])
    expect(yield* read(102)).toEqual(["upload-102"])
    expect(yield* read(1)).toEqual(["upload-1"])
    expect(north.blocked).toEqual(["upload-1", "upload-1", "upload-2"])
    expect(north.copies.size).toBe(102)

    north.state.blockDelete = false
    expect(yield* read(103)).toEqual(["upload-103"])
    expect(north.copies.size).toBe(101)
    expect(yield* read(104)).toEqual(["upload-104"])
    expect(north.copies.size).toBe(100)
    expect(north.removed).toEqual(["upload-2", "upload-3", "upload-4", "upload-5"])
    expect(north.uploaded).toHaveLength(104)
  }),
)

it.live(
  "North ordinary chat names the original with local citation labels and keeps local results if indexing fails",
  () =>
    Effect.gen(function* () {
      const north = yield* fixture
      const docx = yield* Effect.promise(() =>
        Bun.file(new URL("../fixtures/office/memo.docx", import.meta.url)).bytes(),
      )
      yield* north.write("memo.docx", docx)
      const result =
        "Tracked changes unresolved.\nRead file memo.docx\n1: Paragraph 1: " + "Detail ".repeat(1000) + "Last clause"
      yield* north.chat("memo.docx", result)
      expect(north.chats[0]).toMatchObject({
        file_ids: ["upload-1"],
        tools: [{ type: "north_tool", north_tool: { name: "my_drive" } }],
      })
      const body = JSON.stringify(north.chats[0])
      expect(body).toContain("My Files ID upload-1")
      expect(body).toContain("Paragraph 1")
      expect(body).toContain("Tracked changes unresolved")
      expect(body).not.toContain("Last clause")
      north.state.status = "error"
      yield* north.chat("memo.docx", result)
      expect(north.chats[1]).not.toHaveProperty("file_ids")
      expect(JSON.stringify(north.chats[1])).toContain("Last clause")
      expect(JSON.stringify(north.chats[1])).toContain("Check My Files")
      expect(JSON.stringify(north.chats[1])).toContain("Cannot read this document for [redacted]")
      expect(JSON.stringify(north.chats[1])).not.toContain("synthetic")
      expect(north.chats).toHaveLength(2)
      expect(north.uploaded).toHaveLength(1)
    }),
)

it.live("North rechecks access to a scan before referencing its temporary upload", () =>
  Effect.gen(function* () {
    const north = yield* fixture
    north.state.revoke = true
    const error = yield* ai
      .generate({
        model: model("command-r-plus", { baseURL: base, apiKey: "synthetic" }),
        messages: [Message.user([{ type: "media", media: Media.bytes(pdfOf(1), "application/pdf") }])],
      })
      .pipe(
        Effect.provide(AI.layer),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, north.fetchFile),
        Effect.provideService(
          NorthFiles.ScanAccess,
          Effect.sync(() => north.state.granted),
        ),
        Effect.flip,
      )
    expect(error.message).toContain(Diligence.removed)
    expect(north.chats).toEqual([])
    expect(north.removed).toEqual(["upload-1"])
  }),
)
