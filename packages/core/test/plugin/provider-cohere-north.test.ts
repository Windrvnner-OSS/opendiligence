import { KV } from "@opencode/core/kv"
import { SharedCache } from "@opencode/core/shared-cache"
import { DiligenceSend } from "@opencode/core/diligence/send"
import { Installation } from "@opencode/core/diligence/installation"
import { ModelRetry } from "@opencode/core/model-retry"
import type { NorthOptions } from "@opencode/core/plugin/provider/cohere-north-chat"
import { TestClock } from "effect/testing"
import { advance, drain } from "../lib/clock"
import { it, testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { PluginTestLayer } from "./fixture"
import { AI, ai, type LLMRequestInput, Media, Message, tool } from "@opencode/ai/effect"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { DesktopProviders } from "@opencode/core/plugin/provider"
import { CohereNorthPlugin } from "@opencode/core/plugin/provider/cohere-north"
import {
  agentTools,
  chatTools,
  defaultAgent,
  discover,
  probe,
} from "@opencode/core/plugin/provider/cohere-north-discovery"
import { Provider } from "@opencode/core/provider"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Logger, Result, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"

test("Connect includes Cohere North", () => {
  expect(DesktopProviders.some((plugin) => plugin.id === "opencode.provider.cohere-north")).toBe(true)
})

test("North takes an HTTPS deployment prefix without a version, route, credential or query", () => {
  expect(Installation.base("cohere-north", " https://NORTH.example:443/a/b/// ")).toBe("https://north.example/a/b/api")
  expect(Installation.base("cohere-north", "https://alt.example:8443/")).toBe("https://alt.example:8443/api")
  for (const suffix of ["", "/", "/api", "/api/"])
    expect(Installation.base("cohere-north", "https://other.example/tenant" + suffix)).toBe(
      "https://other.example/tenant/api",
    )
  for (const input of [
    undefined,
    "",
    "http://north.test",
    "http://localhost",
    "https://token@north.test",
    "https://@north.test",
    "https://api.cohere.com",
    "https://api.cohere.ai..",
    ...[
      "/v1",
      "/v2/",
      "/v1/chat/",
      "/v2/models",
      "/v1/responses",
      "/chat/completions",
      "/a?secret",
      "#frag",
      "/a/../b",
      "/v1%2Fchat",
      "/%761/ch%61t",
      "/chat",
      "/%2e./",
      "/v1/signin",
      "/v1/users/me",
      "/api/api/",
      "/developer",
      "/developer/api",
      "/%64eveloper",
      "/API",
      "/%61pi",
      "/x/%ZZ",
      "/chat/api",
      "/control\u0001",
    ].map((path) => "https://north.test/deploy" + path),
  ])
    expect(Installation.base("cohere-north", input)).toBeUndefined()
})

const listed = {
  id: "model-27",
  name: "command-r-plus",
  provider: { name: "single_container", instance: "alpha" },
  display_name: "Command R+",
  created_at: 1000,
  context_length: 16000,
  max_tokens: 4000,
  supported_parameters: ["strict_tools", "vision"],
}

function recording(...replies: (Response | Error)[]) {
  const sent: Request[] = []
  const handle = Object.assign(
    async (url: Request | string | URL, init?: RequestInit) => {
      sent.push(new Request(String(url), init))
      const reply = replies.shift()
      if (reply instanceof Error) throw reply
      if (!reply) throw new Error("unexpected request")
      return reply
    },
    { preconnect: fetch.preconnect },
  )
  return {
    sent,
    http: Layer.effect(
      HttpClient.HttpClient,
      HttpClient.HttpClient.useSync((client) =>
        HttpClient.transformResponse(client, Effect.provideService(FetchHttpClient.Fetch, handle)),
      ),
    ).pipe(Layer.provide(FetchHttpClient.layer)),
  }
}

it.effect("discovers every North page using the same prefix and bearer and separates picker and Chat IDs", () =>
  Effect.gen(function* () {
    const log = recording(
      Response.json({ data: [listed], next_token: "next+&" }),
      Response.json({
        data: [{ ...listed, id: "model-28", name: "second", supported_parameters: [] }],
        next_token: null,
      }),
    )
    const models = yield* discover("https://north.example/prefix/api", "synthetic").pipe(Effect.provide(log.http))
    expect(log.sent.map((r) => [r.method, r.url, r.headers.get("authorization"), r.redirect])).toEqual([
      ["GET", "https://north.example/prefix/api/v2/models", "Bearer synthetic", "error"],
      ["GET", "https://north.example/prefix/api/v2/models?next_token=next%2B%26", "Bearer synthetic", "error"],
    ])
    expect(models[0]).toMatchObject({
      id: "model-27",
      modelID: "command-r-plus",
      name: expect.stringContaining("Command R+"),
      capabilities: { tools: true, input: ["text", "image"] },
      limit: { context: 16000, output: 4000 },
    })
    expect(models[1]).toMatchObject({ id: "model-28", modelID: "second", capabilities: { input: ["text"] } })
  }),
)

it.effect("rejects invalid credentials, repeated cursors and ambiguous Chat names without using a partial list", () =>
  Effect.gen(function* () {
    const page = { data: [], next_token: "same" }
    for (const log of [
      recording(Response.json({ message: "synthetic" }, { status: 401 })),
      recording(Response.json(page), Response.json(page)),
      recording(Response.json({ data: [listed, { ...listed, id: "other" }] })),
    ]) {
      const error = yield* discover("https://north.example/api", "synthetic").pipe(
        Effect.provide(log.http),
        Effect.flip,
      )
      expect(error.message).not.toContain("synthetic")
      expect(log.sent.length).toBeLessThanOrEqual(2)
    }
  }),
)

const language = (baseURL = "https://north.example/deployment") =>
  ModelResolver.fromCatalogModel(
    {
      ...Model.Info.default(Provider.ID.make("cohere-north"), Model.ID.make("model-27")),
      package: "@opencode/core/plugin/provider/cohere-north",
      modelID: Model.ID.make("command-r-plus"),
      settings: { baseURL },
    },
    Credential.Key.make({ type: "key", key: "synthetic" }),
  )

const answer = {
  conversation_id: "unused",
  messages: [{ content: [{ type: "text", text: "hello" }] }],
  finish_reason: "COMPLETE",
  usage: { tokens: { input_tokens: 31, output_tokens: 2 }, cached_tokens: 10 },
}

it.effect("North manual model checks accept assistant text with optional role and finish reason", () =>
  Effect.gen(function* () {
    for (const reply of [
      answer,
      { ...answer, finish_reason: undefined, messages: [{ role: "assistant", content: "OK" }] },
      { ...answer, finish_reason: undefined },
    ]) {
      const log = recording(Response.json(reply))
      yield* probe("https://north.example/api", "synthetic", "manual").pipe(Effect.provide(log.http))
      expect(log.sent).toHaveLength(1)
      expect(yield* Effect.promise(() => log.sent[0].json())).toEqual({
        model: "manual",
        messages: [{ role: "user", content: "Reply OK" }],
        tools: [],
        visibility: "hidden",
        stream: false,
      })
    }
  }),
)

it.effect("North manual model checks reject failed, truncated, empty, echoed and tool-only replies", () =>
  Effect.gen(function* () {
    for (const reply of [
      { finish_reason: "ERROR" },
      { finish_reason: "MAX_TOKENS" },
      { finish_reason: "TOOL_CALL" },
      { error: { error_code: "LIMIT" } },
      { messages: [{ content: "OK", error: "failed" }] },
      { messages: [] },
      { messages: [{ content: "  " }] },
      { messages: [{ content: "Reply OK" }] },
      { messages: [{ role: "tool", content: "OK" }] },
      { messages: [{ tool_call_id: "lookup", content: "OK" }] },
      { messages: [{ tool_calls: [remote] }] },
    ]) {
      const log = recording(Response.json({ ...answer, ...reply }))
      yield* probe("https://north.example/api", "synthetic", "manual").pipe(Effect.provide(log.http), Effect.flip)
      expect(log.sent).toHaveLength(1)
    }
  }),
)

it.effect("North background calls explicitly disable hosted tools and report non-streaming text and usage", () =>
  Effect.gen(function* () {
    const model = yield* language("https://alt.example:8443/a/b/")
    const log = recording(
      Response.json(answer),
      Response.json({ ...answer, messages: [{ content: "short" }], finish_reason: "MAX_TOKENS" }),
    )
    const responses = yield* Effect.forEach(["hi", "title"], (prompt) =>
      ai.generate({ model, prompt, system: "local" }),
    ).pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(
      log.sent.map((r) => [r.method, r.url, r.headers.get("authorization"), r.headers.get("content-type"), r.redirect]),
    ).toEqual(
      Array(2).fill([
        "POST",
        "https://alt.example:8443/a/b/api/v1/chat",
        "Bearer synthetic",
        "application/json",
        "error",
      ]),
    )
    expect(yield* Effect.promise(() => log.sent[0].json())).toEqual({
      model: "command-r-plus",
      stream: false,
      visibility: "hidden",
      tools: [],
      messages: [
        { role: "system", content: "local" },
        { role: "user", content: "hi" },
      ],
    })
    expect(Message.text(responses[0].message)).toBe("hello")
    expect(responses[0].usage).toMatchObject({
      inputTokens: 31,
      outputTokens: 2,
      totalTokens: 33,
      cacheReadInputTokens: 10,
      nonCachedInputTokens: 21,
    })
    expect(responses[0].finish.reason).toBe("stop")
    expect(Message.text(responses[1].message)).toContain("short")
    expect(Message.text(responses[1].message)).toContain("truncated")
    expect(responses[1].finish.reason).toBe("length")
  }),
)

const calls = [
  { tool_call_id: "call-a", type: "function", function: { name: "double", arguments: '{"value":4}' } },
  { tool_call_id: "call-b", type: "function", function: { name: "double", arguments: '{"value":9}' } },
]
const double = tool({
  name: "double",
  description: "Double a number.",
  input: Schema.Struct({ value: Schema.Number }),
  output: Schema.String,
  execute: ({ value }) => Effect.succeed(String(value * 2)),
})

const prompt = (id: string) => Message.make({ id, role: "user", content: "calculate" })
const question = { role: "user", content: "calculate" }
// No request refers to another. North retains each one as its own hidden conversation.
const standalone = (body: unknown) => {
  expect(body).toMatchObject({ stream: false, visibility: "hidden" })
  for (const key of ["conversation", "conversation_id", "stateless"]) expect(body).not.toHaveProperty(key)
  return Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(Schema.Unknown) }))(body).messages
}

it.effect(
  "round trips multiple calls through local tool execution by tool_call_id, never database or conversation IDs",
  () =>
    Effect.gen(function* () {
      const model = yield* language()
      const log = recording(
        Response.json({
          conversation_id: "first-reply",
          finish_reason: "TOOL_CALL",
          messages: [{ tool_calls: calls.map((c, i) => ({ ...c, id: "database-" + i })) }],
        }),
        Response.json(answer),
      )
      const result = yield* ai
        .collect(ai.loop({ model, messages: [prompt("first")], tools: [double] }))
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      expect(Message.text(result.message)).toBe("hello")
      expect(log.sent.map((r) => r.url)).toEqual([
        "https://north.example/deployment/api/v1/chat",
        "https://north.example/deployment/api/v1/chat",
      ])
      // The continuation is the whole exchange so far: the question, both calls, then both results.
      const body = yield* Effect.promise(() => log.sent[1].json())
      expect(body).toEqual({
        model: "command-r-plus",
        stream: false,
        visibility: "hidden",
        tools: [local],
        messages: [
          question,
          { role: "assistant", tool_calls: calls },
          { role: "tool", tool_call_id: "call-a", content: "8" },
          { role: "tool", tool_call_id: "call-b", content: "18" },
        ],
      })
      expect(JSON.stringify(body)).not.toMatch(/database-|first-reply/)
    }),
)

it.effect("fails closed on non-local calls, unusable IDs, redirects, API errors and invalid responses", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const response of [
      Response.json({ ...answer, messages: [{ tool_calls: [{ id: "database", function: calls[0].function }] }] }),
      Response.json({ ...answer, messages: [{ tool_calls: [calls[0], calls[0]] }] }),
      Response.json({ ...answer, messages: [{ tool_calls: [{ ...calls[0], tool_id: "unapproved" }] }] }),
      Response.json({ ...answer, messages: [{ tool_calls: [{ ...calls[0], function: { name: "remote" } }] }] }),
      Response.json({ ...answer, messages: [{ tool_call_id: "remote", content: "hosted result" }] }),
      Response.json({ ...answer, finish_reason: "ERROR_LIMIT", error: { error_code: "LIMIT", message: "synthetic" } }),
      Response.json({ ...answer, finish_reason: "USER_CANCEL" }),
      Response.redirect("https://api.cohere.com", 307),
      Response.json({ error_type: "authentication_error", message: "synthetic", status_code: 401 }, { status: 401 }),
      new Response("not JSON"),
    ]) {
      const log = recording(response)
      const error = yield* ai
        .generate({ model, prompt: "calculate", tools: [double] })
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
      expect(error.message).not.toContain("synthetic")
      expect(log.sent).toHaveLength(1)
    }
  }),
)

it.effect("cancelling a North request interrupts the in-flight HTTP call, also a file upload", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const scan = {
      type: "media",
      media: Media.bytes(new TextEncoder().encode("%PDF-scan"), "application/pdf"),
    } as const
    for (const content of [[], [scan]]) {
      const started = yield* Deferred.make<string>()
      const stopped = yield* Deferred.make<void>()
      const client = HttpClient.make((request) =>
        Deferred.succeed(started, request.url).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
        ),
      )
      const fiber = yield* ai
        .generate({ model, messages: [Message.user([{ type: "text", text: "hello" }, ...content])] })
        .pipe(Effect.provide(AI.layer), Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild)
      expect(yield* Deferred.await(started)).toEndWith(content.length ? "/v1/files" : "/v1/chat")
      yield* Fiber.interrupt(fiber)
      expect(yield* Deferred.isDone(stopped)).toBeTrue()
    }
  }),
)

for (const status of [503, 502, 401, 403]) {
  testEffect(PluginTestLayer).effect(`North retries only a transient cold discovery failure (${status})`, () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const models = yield* Model.Service
      const plugin = yield* Plugin.Service
      const baseURL = "https://north.example/api"
      yield* credentials.create({
        integrationID: Integration.ID.make("cohere-north"),
        value: Credential.Key.make({ type: "key", key: "synthetic", metadata: { baseURL } }),
      })
      const log = recording(
        new Response(null, { status }),
        status === 502 ? new Error("still offline") : Response.json({ data: [listed] }),
      )
      yield* CohereNorthPlugin.effect(yield* PluginHost.make(plugin, "test")).pipe(Effect.provide(log.http))
      yield* advance(() => log.sent.length > 0)
      yield* drain
      const requests = () => log.sent.map((request) => [request.method, request.url])
      const list = ["GET", baseURL + "/v2/models"]
      expect(requests()).toEqual([list])
      expect(yield* models.available()).toEqual([])
      yield* TestClock.adjust("30 seconds")
      yield* drain
      expect(requests()).toEqual(status >= 500 ? [list, list] : [list])
      expect((yield* models.available()).map((model) => String(model.id))).toEqual(status === 503 ? [listed.id] : [])
      yield* TestClock.adjust("30 seconds")
      yield* drain
      expect(requests()).toHaveLength(status === 502 ? 3 : status === 503 ? 2 : 1)
    }),
  )
}

testEffect(PluginTestLayer).effect(
  "Connect's North key form publishes only models bound to the active credential",
  () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const models = yield* Model.Service
      const plugin = yield* Plugin.Service
      const log = recording(Response.json({ data: [listed] }))
      const integrationID = Integration.ID.make("cohere-north")
      yield* CohereNorthPlugin.effect(yield* PluginHost.make(plugin, "test")).pipe(Effect.provide(log.http))
      expect((yield* integrations.get(integrationID))?.methods).toMatchObject([
        {
          type: "key",
          form: [
            { key: "baseURL", required: true },
            { key: "authentication", options: [{ value: "token" }, { value: "password" }] },
            { key: "email", when: [{ key: "authentication", op: "eq", value: "password" }] },
          ],
        },
      ])
      expect(yield* models.available()).toHaveLength(0)
      yield* integrations.connection.key({
        integrationID,
        key: "synthetic",
        answer: { baseURL: "https://alt.example/deployment/", authentication: "token" },
      })
      const [first] = yield* eventually(models.available(), (items) => items.length === 1)
      const resolved = yield* ModelResolver.Service.use((resolver) => resolver.resolveModel(first)).pipe(
        Effect.provide(ModelResolver.layer),
      )
      expect(resolved.model.api.baseURL).toBe("https://alt.example/deployment/api")
      expect(resolved.model).toMatchObject({ id: "command-r-plus" })
      yield* integrations.connection.remove(resolved.credentialID!)
      expect(yield* models.available()).toHaveLength(0)
    }),
)

const available = [{ name: "my_drive", options: { limit: 3 } }, { name: "python_interpreter" }]
const defaults = available.map((north_tool) => ({ type: "north_tool", north_tool }))

const askPdf = (...replies: (Response | Error)[]) =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording(...replies)
    const content = [
      { type: "text", text: "copy this" },
      { type: "media", media: Media.bytes(new TextEncoder().encode("%PDF-scan"), "application/pdf") },
    ] as const
    const result = yield* ai
      .generate({ model, messages: [Message.user(content)], native: { northTools: available } })
      .pipe(
        Effect.provide(AI.layer),
        Effect.provide(log.http),
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
    // Each check for the processed file waits a second.
    yield* advance(() => result.pollUnsafe() !== undefined)
    return { log, result: yield* Fiber.join(result) }
  })
const uploaded = (status: string, status_details?: string) =>
  Response.json({ id: "file-1", filename: "scan.pdf", bytes: 9, created_at: 1, status, status_details })

it.effect("asks about a PDF with explicit hosted tools, preserves their results and deletes the excerpt", () =>
  Effect.gen(function* () {
    // The hosted lookup and its result stay paired on a file request.
    const lookup = { tool_calls: [{ tool_call_id: "lookup", function: { name: "my_drive", arguments: "{}" } }] }
    const { log, result } = yield* askPdf(
      uploaded("uploaded"),
      uploaded("processed"),
      Response.json({ ...answer, messages: [lookup, { role: "tool", tool_call_id: "lookup" }, ...answer.messages] }),
      Response.json({ id: "file-1", deleted: true }),
    )
    const base = "https://north.example/deployment/api"
    expect(log.sent.map((r) => [r.method, r.url, r.headers.get("authorization"), r.redirect])).toEqual([
      ["POST", base + "/v1/files", "Bearer synthetic", "error"],
      ["GET", base + "/v1/files/file-1", "Bearer synthetic", "error"],
      ["POST", base + "/v1/chat", "Bearer synthetic", "error"],
      ["DELETE", base + "/v1/files/file-1", "Bearer synthetic", "error"],
    ])
    const file = (yield* Effect.promise(() => log.sent[0].formData())).get("file")
    expect(file instanceof File && [file.type, yield* Effect.promise(() => file.text())]).toEqual([
      "application/pdf",
      "%PDF-scan",
    ])
    expect(yield* Effect.promise(() => log.sent[2].json())).toEqual({
      model: "command-r-plus",
      stream: false,
      visibility: "hidden",
      messages: [{ role: "user", content: "copy this" }],
      file_ids: ["file-1"],
      tools: defaults,
    })
    const reply = Result.getOrThrow(result)
    expect(Message.text(reply.message)).toBe("hello")
    expect(reply.message.content[0]).toMatchObject({ type: "tool-call", name: "my_drive", providerExecuted: true })
  }),
)

it.effect("the installed North guard requires an explicit list and enforces extras and web separately", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const valid = (tools?: object[], additional = false) =>
      DiligenceSend.validBody(model, JSON.stringify({ model: model.id, file_ids: ["file"], tools }), additional)
    expect(valid()).toBe(false)
    expect(valid([])).toBe(true)
    expect(valid(defaults)).toBe(true)
    for (const name of ["gmail", "outlook", "sharepoint", "onedrive", "mcp.example", "my_drive.other"]) {
      const extra = { type: "north_tool", north_tool: { name, display_name: "my_drive" } }
      expect(valid([...defaults, extra])).toBe(false)
      expect(valid([...defaults, extra], true)).toBe(true)
    }
    const web = { type: "north_tool", north_tool: { name: "web_tools" } }
    const fetch = { type: "function", function: { name: "webfetch" } }
    expect(valid([web], true)).toBe(false)
    expect(valid([web, fetch])).toBe(false)
    expect(valid([web, fetch], true)).toBe(true)
  }),
)

it.effect("reports missing hosted capabilities and discovery failures separately while retaining app tools", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const agent = { agent_id: "agent" }
    for (const [conversation, tools, reason, expected] of [
      [
        agent,
        Response.json({ tools: [defaults[0], hosted] }),
        "did not offer python_interpreter",
        [local, defaults[0]],
      ],
      [agent, new Response(null, { status: 403 }), "North tool discovery failed", [local]],
      [{ id: "unused" }, undefined, "North tool discovery failed", [local]],
      [{ id: "unused", agent_id: null }, undefined, "North tool discovery failed", [local]],
    ] as const) {
      const discovery = recording(Response.json(answer), Response.json(conversation), ...(tools ? [tools] : []))
      const client = yield* HttpClient.HttpClient.pipe(Effect.provide(discovery.http))
      const options = yield* Effect.gen(function* () {
        const kv = yield* KV.Service
        const cache = yield* SharedCache.Service
        return yield* chatTools("https://north.example/api", "connection", "synthetic", kv, cache, client, false)
      }).pipe(Effect.provide(PluginTestLayer))
      expect(discovery.sent).toHaveLength(tools ? 3 : 2)
      const log = recording(Response.json(answer))
      yield* ai
        .generate({ model, tools: [double], native: options, prompt: "analyse" })
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      expect(yield* Effect.promise(() => log.sent[0].json())).toMatchObject({
        tools: expected,
        messages: [
          { role: "system", content: expect.stringContaining(reason) },
          { role: "user", content: "analyse" },
        ],
      })
    }
  }),
)

it.effect("hosted tool discovery keeps the service diagnostic and removes the bearer credential", () =>
  Effect.gen(function* () {
    const log = recording(
      Response.json(
        { error_code: "TOOLS_UNAVAILABLE", message: "Unavailable for synthetic", request_id: "hosted-request" },
        { status: 403 },
      ),
    )
    const error = yield* agentTools("https://north.example/api", "synthetic", "agent").pipe(
      Effect.provide(log.http),
      Effect.flip,
    )
    expect(error.message).toContain("North tool discovery failed (HTTP 403).")
    expect(error.message).toContain("TOOLS_UNAVAILABLE: Unavailable for [redacted]")
    expect(error.message).toContain("Request ID: hosted-request")
    expect(error).toHaveProperty("transient", false)
  }),
)

for (const [failure, seconds] of [
  [500, 30],
  ["offline", 30],
  [401, 600],
  [403, 600],
] as const) {
  testEffect(PluginTestLayer).effect(`North retries hosted tool discovery after ${seconds}s (${failure})`, () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const cache = yield* SharedCache.Service
      const log = recording(
        Response.json(answer),
        Response.json({ agent_id: "agent" }),
        failure === "offline" ? new Error(failure) : new Response(null, { status: failure }),
        Response.json(answer),
        Response.json({ agent_id: "agent" }),
        Response.json({ tools: defaults }),
      )
      const client = yield* HttpClient.HttpClient.pipe(Effect.provide(log.http))
      const get = () => chatTools("https://north.example/api", "connection", "synthetic", kv, cache, client, false)
      const failed = { northTools: [], northDiscoveryFailed: true }
      expect(yield* get()).toEqual(failed)
      yield* TestClock.adjust(`${seconds - 1} seconds`)
      expect(yield* get()).toEqual(failed)
      expect(log.sent).toHaveLength(3)
      yield* TestClock.adjust("1 second")
      expect((yield* get()).northTools).toEqual(available)
      yield* TestClock.adjust("599 seconds")
      expect((yield* get()).northTools).toEqual(available)
      expect(log.sent).toHaveLength(6)
    }),
  )
}

it.effect("PDF requests respect the current hosted tool selection and an explicit no-tools choice", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const media = Media.bytes(new TextEncoder().encode("%PDF-scan"), "application/pdf")
    for (const [additional, toolChoice] of [
      [false, "auto"],
      [true, "auto"],
      [false, "auto"],
      [true, "none"],
    ] as const) {
      const log = recording(
        uploaded("processed"),
        Response.json(answer),
        Response.json({ id: "file-1", deleted: true }),
      )
      const options = { northAdditional: additional, northTools: additional ? [...available, lookup] : available }
      yield* ai
        .generate({
          model,
          messages: [
            Message.user([
              { type: "text", text: "check" },
              { type: "media", media },
            ]),
          ],
          tools: [double],
          native: options,
          toolChoice,
        })
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      expect(yield* Effect.promise(() => log.sent[1].json())).toMatchObject({
        file_ids: ["file-1"],
        tools: toolChoice === "none" ? [] : [local, ...defaults, ...(additional ? [hosted] : [])],
      })
    }
  }),
)

it.effect("a PDF keeps permitted app calls and their results across requests", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const media = Media.bytes(new TextEncoder().encode("%PDF-scan"), "application/pdf")
    const round = (reply: object) => [
      uploaded("processed"),
      Response.json(reply),
      Response.json({ id: "file-1", deleted: true }),
    ]
    const log = recording(
      ...round({ ...answer, finish_reason: "TOOL_CALL", messages: [{ tool_calls: [calls[0]] }] }),
      ...round(answer),
    )
    const result = yield* ai
      .collect(
        ai.loop({
          model,
          messages: [
            Message.user([
              { type: "text", text: "calculate" },
              { type: "media", media },
            ]),
          ],
          tools: [double],
          native: { northTools: available },
        }),
      )
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(Message.text(result.message)).toBe("hello")
    const chats = yield* Effect.promise(() =>
      Promise.all(log.sent.filter((r) => r.url.endsWith("/chat")).map((r) => r.json())),
    )
    expect(chats).toHaveLength(2)
    for (const chat of chats) expect(chat).toMatchObject({ file_ids: ["file-1"], tools: [local, ...defaults] })
    expect(standalone(chats[1]).at(-1)).toMatchObject({ role: "tool", tool_call_id: "call-a", content: "8" })
  }),
)

it.effect("stopping a question about a PDF deletes the upload", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const sent: string[] = []
    const checking = yield* Deferred.make<void>()
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        sent.push(request.method)
        if (request.method === "GET") yield* Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never))
        return HttpClientResponse.fromWeb(
          request,
          request.method === "DELETE" ? Response.json({ id: "file-1", deleted: true }) : uploaded("uploaded"),
        )
      }),
    )
    const media = Media.bytes(new TextEncoder().encode("%PDF-scan"), "application/pdf")
    const fiber = yield* ai
      .generate({ model, messages: [Message.user([{ type: "media", media }])] })
      .pipe(Effect.provide(AI.layer), Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild)
    yield* Deferred.await(checking)
    yield* Fiber.interrupt(fiber)
    expect(sent).toEqual(["POST", "GET", "DELETE"])
  }),
)

it.effect("a temporary PDF checks the returned ID and status before chat and deletes only its own ID", () =>
  Effect.gen(function* () {
    for (const check of [Response.json({ id: "other", status: "processed" }), uploaded("unexpected")]) {
      const { log, result } = yield* askPdf(uploaded("uploaded"), check, Response.json({ id: "file-1", deleted: true }))
      expect(Result.isFailure(result)).toBeTrue()
      expect(log.sent.map((request) => request.method)).toEqual(["POST", "GET", "DELETE"])
      expect(log.sent[2].url).toBe(log.sent[0].url + "/file-1")
    }
  }),
)

it.effect("a temporary PDF reports unconfirmed removal without losing the answer", () =>
  Effect.gen(function* () {
    for (const reply of [
      { id: "file-1", deleted: false },
      { id: "other", deleted: true },
      { id: "file-1", deleted: true },
    ]) {
      const warnings: unknown[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message)
      })
      const { result } = yield* askPdf(uploaded("processed"), Response.json(answer), Response.json(reply)).pipe(
        Effect.provide(Logger.layer([logger])),
      )
      expect(Result.isSuccess(result)).toBeTrue()
      expect(warnings).toHaveLength(reply.deleted && reply.id === "file-1" ? 0 : 1)
      if (warnings.length) expect(JSON.stringify(warnings)).toContain("file-1")
    }
  }),
)

it.effect("says why North could not take a PDF and leaves no upload behind", () =>
  Effect.gen(function* () {
    const failure = (result: Result.Result<unknown, { message: string }>) =>
      Result.isFailure(result) ? result.failure.message : undefined
    const refused = yield* askPdf(new Response(null, { status: 403 }))
    expect(failure(refused.result)).toBe(
      "North file upload failed (HTTP 403). Your account lacks permission for this operation.",
    )
    expect(refused.log.sent).toHaveLength(1)

    const rejected = yield* askPdf(
      Response.json(
        {
          error_code: "FILE_SIZE_LIMIT_EXCEEDED",
          message: "File too large for synthetic",
          request_id: "file-request",
          details: { input: "private value" },
        },
        { status: 400 },
      ),
    )
    expect(failure(rejected.result)).toBe(
      "North file upload failed (HTTP 400). FILE_SIZE_LIMIT_EXCEEDED: File too large for [redacted] Request ID: file-request.",
    )
    expect(rejected.log.sent).toHaveLength(1)

    const deleted = () => Response.json({ id: "file-1", deleted: true })
    const unread = yield* askPdf(uploaded("uploaded"), uploaded("error", "No text layer for synthetic"), deleted())
    expect(failure(unread.result)).toBe("North could not process the file: No text layer for [redacted]")
    expect(unread.log.sent.map((r) => r.method)).toEqual(["POST", "GET", "DELETE"])

    const denied = yield* askPdf(uploaded("processed"), new Response(null, { status: 403 }), deleted())
    expect(failure(denied.result)).toContain("North Chat failed (HTTP 403).")
    expect(denied.log.sent.map((r) => r.method)).toEqual(["POST", "POST", "DELETE"])
  }),
)

it.effect("preserves inline user and tool images locally without a file API or remote media fetch", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording(Response.json(answer))
    const uri = "data:image/png;base64,QUJD"
    const messages = [
      Message.user({ type: "media", media: uri }),
      Message.assistant({ type: "tool-call", name: "read", id: "call-image", input: {} }),
      Message.tool({
        id: "call-image",
        name: "read",
        resultType: "content",
        result: [{ type: "file", mime: "image/png", uri }],
      }),
    ]
    yield* ai.generate({ model, messages }).pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(log.sent.map((r) => r.url)).toEqual(["https://north.example/deployment/api/v1/chat"])
    const image = [{ type: "image_url", image_url: { url: uri } }]
    expect(yield* Effect.promise(() => log.sent[0].json())).toMatchObject({
      messages: [
        { role: "user", content: image },
        { role: "assistant" },
        { role: "tool", tool_call_id: "call-image", content: image },
      ],
    })
  }),
)

it.effect("shows North's HTTP error, field and support ID without copying the response", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording(
      Response.json(
        {
          error_type: "invalid_request_error",
          error_code: "INVALID_FUNCTION_TOOL",
          message: "Tool read requires an object schema for parameters.",
          request_id: "abc123-def456-ghi789",
          trace_id: "private-trace",
          status_code: 400,
          is_retryable: false,
          details: { field: "tools[1].function.parameters", input: "private document" },
        },
        { status: 400, headers: { "set-cookie": "private-cookie" } },
      ),
      Response.json(
        {
          error_type: "invalid_request_error",
          error_code: "VALIDATION_ERROR",
          message: 'Invalid parameter "messages[0].content".',
          status_code: 422,
          is_retryable: false,
          details: {
            field_errors: [
              { field: "messages[0].content", message: "Expected a list", code: "list_type", input: "private" },
              null,
              { field: "stream", message: "Expected a boolean", code: "bool_type" },
            ],
          },
        },
        { status: 422, headers: { "x-request-id": "req-2" } },
      ),
    )
    const run = ai
      .generate({ model, prompt: "hello" })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
    const bad = yield* run
    expect(bad.message).toContain("HTTP 400")
    expect(bad.message).toContain("INVALID_FUNCTION_TOOL")
    expect(bad.message).toContain("Tool read requires an object schema for parameters.")
    expect(bad.message).toContain("Field: tools[1].function.parameters")
    expect(bad.message).toContain("Request ID: abc123-def456-ghi789")
    expect(bad.isRetryable).toBeFalse()
    expect(JSON.stringify(bad)).not.toContain("private")
    const validation = yield* run
    expect(validation.message).toContain("HTTP 422")
    expect(validation.message).toContain('Invalid parameter "messages[0].content".')
    expect(validation.message).toContain("Field: messages[0].content: Expected a list (list_type)")
    expect(validation.message).toContain("Field: stream: Expected a boolean (bool_type)")
    expect(validation.isRetryable).toBeFalse()
    expect(validation.message).toContain("Request ID: req-2")
    expect(JSON.stringify(validation)).not.toContain("private")
  }),
)

it.effect("North identifies the submitted function for bracket and dot paths without copying tool definitions", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording(
      Response.json(
        {
          error_code: "INVALID_FUNCTION_TOOL",
          message: "Check the parameters",
          request_id: "index-request",
          details: {
            field: "tools[0].function.parameters",
            field_errors: [
              { field: "tools.0.function.name", message: "Check the name", code: "invalid" },
              { field: "tools[1]" },
              { field: "tools.20" },
            ],
          },
        },
        { status: 400 },
      ),
    )
    const error = yield* ai
      .generate({
        model,
        prompt: "hello",
        tools: [double],
        native: { northTools: [{ name: "my_drive" }] },
      })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
    expect(error.message).toContain("tools[0].function.parameters. Function: double.")
    expect(error.message).toContain("tools.0.function.name: Check the name (invalid). Function: double.")
    expect(error.message).toContain("Field: tools[1]. Field: tools.20. Request ID: index-request.")
    expect(error.message).not.toContain("Double a number")
    expect(error.message).not.toContain("my_drive")
    expect(log.sent).toHaveLength(1)
  }),
)

it.effect("keeps North's own explanations for common and unknown errors", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const [error_code, message] of [
      ["QUOTA_EXCEEDED", "Monthly quota used up"],
      ["CONNECTOR_AUTH_REQUIRED", "A connector needs you to sign in again"],
      ["MODEL_NOT_ALLOWED", "Your group may not use this model"],
      ["CONTEXT_LENGTH_EXCEEDED", "Too many tokens"],
      ["NEW_ERROR", "Invalid schema:\n" + "nested.".repeat(40) + "type must be a string."],
    ]) {
      const log = recording(Response.json({ ...answer, error: { error_code, message } }))
      const error = yield* ai
        .generate({ model, prompt: "hello" })
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
      expect(error.message).toContain(`HTTP 200). ${error_code}: ${message}`)
      expect(error.isRetryable).toBeFalse()
    }
  }),
)

it.effect("uses North headers for malformed errors and redacts credential echoes without losing the reason", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording(
      new Response("<html>private</html>", {
        status: 400,
        headers: { "x-north-error-code": "NEW_ERROR", "x-request-id": "req-header" },
      }),
      Response.json({
        ...answer,
        error: {
          error_code: "INVALID_synthetic",
          message: "Token synthetic expired",
          request_id: "req-synthetic",
          context: {
            field: "synthetic",
            field_errors: [{ field: "tools[0]", message: "Rejected synthetic", code: "synthetic" }],
            input: "private",
          },
        },
      }),
    )
    const run = ai
      .generate({ model, prompt: "hello" })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
    const malformed = yield* run
    expect(malformed.message).toContain("HTTP 400). NEW_ERROR. Request ID: req-header")
    expect(JSON.stringify(malformed)).not.toContain("private")
    const expired = yield* run
    expect(expired.message).toContain("Token [redacted] expired")
    expect(expired.message).toContain("Field: tools[0]: Rejected [redacted]")
    expect(JSON.stringify(expired)).not.toMatch(/private|synthetic/)
  }),
)

for (const [status, kind, retry] of [
  [429, "RateLimit", true],
  [503, "Provider", true],
  [500, "Provider", false],
] as const) {
  it.effect(`preserves sanitized North HTTP ${status} status and retry guidance`, () =>
    Effect.gen(function* () {
      const model = yield* language()
      const log = recording(
        Response.json(
          {
            error_type: status === 429 ? "rate_limit_error" : status === 503 ? "overloaded_error" : "internal_error",
            error_code: "PROVIDER_ERROR",
            message: "synthetic",
            request_id: "fixture",
            status_code: status,
            is_retryable: retry,
            details: { retry_after_seconds: 30 },
          },
          { status, headers: { "x-fixture": "synthetic", ...(status === 429 ? { "retry-after": "35" } : {}) } },
        ),
      )
      const error = yield* ai
        .generate({ model, prompt: "hello" })
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
      expect(error.reason._tag).toBe(kind)
      expect(error.status).toBe(status)
      expect(error.retryAfterMs).toBe(retry ? (status === 429 ? 35000 : 30000) : undefined)
      expect(error.isRetryable).toBe(retry)
      expect(JSON.stringify(error)).not.toContain("synthetic")
    }),
  )
}

const lookup = { name: "example.lookup", options: { limit: 1 } }
const native = { northTools: [lookup] } satisfies NorthOptions
const hosted = { type: "north_tool", north_tool: lookup }
// Another provider's own tool, which North cannot run.
const foreign = { name: "foreign", description: "Foreign", inputSchema: {}, native: { other: {} } }
const local = {
  type: "function",
  function: {
    name: "double",
    description: "Double a number.",
    parameters: expect.objectContaining({ type: "object" }),
  },
}
const remote = {
  tool_call_id: "remote",
  tool_id: lookup.name,
  function: { name: "double" },
  state: "result",
}
const returned = { tool_call_id: "remote", content: "Hosted data" }

it.effect("sends the app's tools and the agent's own North tools together, and only the chosen one if forced", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const [tools, options, toolChoice, expected] of [
      [[double], native, "none", []],
      [[double], undefined, "auto", [local]],
      [[], native, "auto", [hosted]],
      [[double], native, "auto", [local, hosted]],
      [[double], native, { type: "tool", name: "double" }, [local]],
      [[foreign], native, "auto", [hosted]],
      // The app's own tool wins a name both have.
      [[double], { northTools: [{ name: "double" }] }, "auto", [local]],
    ] as const) {
      const log = recording(Response.json(answer))
      const input: LLMRequestInput = { model, prompt: "hi", tools, native: options, toolChoice, maxTokens: 8192 }
      yield* ai.generate(input).pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      const body = yield* Effect.promise(() => log.sent[0].json())
      expect(body).toMatchObject({ tools: expected })
      expect(body).not.toHaveProperty("max_tokens")
      expect(body).not.toHaveProperty("agent")
      if (typeof toolChoice === "object") expect(body).toHaveProperty("tool_choice", "REQUIRED")
    }
  }),
)

it.effect("reads the entire hosted reply before dispatch and never executes a returned action", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const messages = [{ tool_calls: [remote] }, returned, { content: "answer" }]
    const log = recording(Response.json({ ...answer, messages }))
    const result = yield* ai
      .collect(ai.loop({ model, prompt: "ask", tools: [double], native }))
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(Message.text(result.message)).toBe("answer")
    // The chat shows which tool North used and what it returned.
    expect(result.message.content.slice(0, 2)).toMatchObject([
      { type: "tool-call", id: "remote", name: lookup.name, providerExecuted: true },
      { type: "tool-result", id: "remote", result: { type: "text", value: "Hosted data" }, providerExecuted: true },
    ])
    expect(log.sent).toHaveLength(1)
  }),
)

it.effect("keeps what North's tool returned when North writes no answer after it", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const [finish_reason, content] of [["MAX_TOKENS"], ["COMPLETE"], ["COMPLETE", null]]) {
      const log = recording(
        Response.json({ ...answer, finish_reason, messages: [{ content, tool_calls: [remote] }, returned] }),
      )
      const result = yield* ai
        .collect(ai.loop({ model, prompt: "ask", tools: [double], native }))
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      expect(result.message.content.slice(0, 2)).toMatchObject([
        { type: "tool-call", id: "remote", providerExecuted: true },
        { type: "tool-result", id: "remote", result: { type: "text", value: "Hosted data" } },
      ])
      expect(Message.text(result.message)).toMatch(finish_reason === "COMPLETE" ? /no displayable answer/ : /truncated/)
      expect(log.sent).toHaveLength(1)
    }
  }),
)

it.effect("preserves text and calls alongside omitted content without resolving remote references", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const content = [
      { type: "text", text: "usable" },
      { type: "document", document: { data: {} } },
      { type: "image_url", image_url: { url: "https://example.test/not-fetched" } },
      { type: "artifact", artifact: { artifact_type: "automation_execution", automation_id: "a", execution_id: "b" } },
    ]
    const log = recording(
      Response.json({
        ...answer,
        messages: [{ content, tool_calls: calls, citations: [{ text: "usable", start: 0, end: 6 }] }],
      }),
    )
    const response = yield* ai
      .generate({ model, prompt: "hi", tools: [double] })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(Message.text(response.message)).toContain("usable")
    expect(Message.text(response.message)).toContain("omitted")
    expect(Message.toolCalls(response.message)).toHaveLength(2)
    expect(log.sent).toHaveLength(1)
  }),
)

it.effect("does not dispatch blocked, rejected, eliciting or already resolved calls", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const detail of [
      { state: "pending_approval" },
      { state: "rejected" },
      { state: "pending", elicitations: [{ elicitation_id: "e", message: "choose", state: "pending" }] },
      { state: "result" },
    ]) {
      const log = recording(
        Response.json({
          ...answer,
          finish_reason: "TOOL_CALL",
          messages: [{ tool_calls: [{ ...calls[0], ...detail }] }],
        }),
      )
      const result = yield* ai
        .collect(ai.loop({ model, prompt: "hi", tools: [double] }))
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      expect(Message.text(result.message)).toMatch(/approval|rejected|input|completed/i)
      expect(log.sent).toHaveLength(1)
    }
  }),
)

it.effect("a North server's tool can have a name its agent does not list, and says where to approve an action", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const run = (messages: unknown[]) => {
      const log = recording(Response.json({ ...answer, messages }))
      return ai.generate({ model, prompt: "ask", native }).pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    }
    const found = yield* run([{ tool_calls: [{ ...remote, tool_id: "example.prices" }] }, returned, { content: "42" }])
    expect(Message.text(found.message)).toBe("42")
    expect(found.message.content[0]).toMatchObject({ name: "example.prices", providerExecuted: true })
    const waiting = yield* run([{ tool_calls: [{ ...remote, state: "pending_approval", display_name: "Send email" }] }])
    expect(Message.text(waiting.message)).toContain("approval to use Send email. Review the request in North")
    expect(Message.text(waiting.message)).not.toContain("Always allow")
  }),
)

it.effect("reads the tools of the agent that North uses by default", () =>
  Effect.gen(function* () {
    const base = "https://north.example/prefix/api"
    const log = recording(
      Response.json({ ...answer, conversation_id: "hidden/1" }),
      Response.json({ id: "hidden/1", agent_id: "agent/1", messages: [] }),
      Response.json({ id: "agent/1", tools: [hosted, { type: "function", function: { name: "other" } }] }),
      Response.json({ id: "agent/1", tools: null }),
      Response.json(answer),
      Response.json({ id: "hidden", agent_id: null }),
    )
    yield* Effect.gen(function* () {
      const agent = yield* defaultAgent(base, "synthetic")
      expect(agent).toBe("agent/1")
      expect(yield* agentTools(base, "synthetic", agent)).toEqual([lookup])
      expect(yield* agentTools(base, "synthetic", agent)).toEqual([])
      expect((yield* defaultAgent(base, "synthetic").pipe(Effect.flip)).message).toContain("did not name")
    }).pipe(Effect.provide(log.http))
    expect(log.sent.slice(0, 3).map((r) => [r.method, r.url, r.headers.get("authorization")])).toEqual([
      ["POST", base + "/v1/chat", "Bearer synthetic"],
      ["GET", base + "/v1/conversations/hidden%2F1", "Bearer synthetic"],
      ["GET", base + "/v1/agents/agent%2F1", "Bearer synthetic"],
    ])
    // Naming no agent is what makes North use the default one.
    expect(yield* Effect.promise(() => log.sent[0].json())).toEqual({
      messages: [{ role: "user", content: "Reply OK" }],
      tools: [],
      stream: false,
      visibility: "hidden",
    })
  }),
)

it.effect("mixed results in either order run only the local call, once, and a reused call ID is a new call", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const reverse of [false, true]) {
      // Replay the completed call and result without the optional approval exchange.
      const accepted = { ...remote, elicitations: [{ elicitation_id: "e", message: "choose", state: "accepted" }] }
      const messages = [{ tool_calls: [accepted, { ...calls[0], state: "approved" }] }, returned]
      const log = recording(
        Response.json({ ...answer, finish_reason: "TOOL_CALL", messages: reverse ? messages.reverse() : messages }),
        Response.json(answer),
        Response.json({ ...answer, finish_reason: "TOOL_CALL", messages: [{ tool_calls: [calls[0]] }] }),
        Response.json(answer),
      )
      let executions = 0
      const counted = tool({
        name: "double",
        description: "Double a number.",
        input: Schema.Struct({ value: Schema.Number }),
        output: Schema.String,
        execute: ({ value }) =>
          Effect.sync(() => {
            executions++
            return String(2 * value)
          }),
      })
      const run = (messages: Message.Input[]) =>
        ai
          .collect(ai.loop({ model, messages, tools: [counted], native }))
          .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      const response = yield* run([prompt("one")])
      expect(Message.text(response.message)).toBe("hello")
      const settled = [
        question,
        { role: "assistant", tool_calls: [calls[0]] },
        { role: "tool", tool_call_id: "call-a", content: "8" },
      ]
      expect(yield* Effect.promise(() => log.sent[1].json())).toEqual({
        stream: false,
        visibility: "hidden",
        model: "command-r-plus",
        tools: [local, hosted],
        messages: [
          question,
          // North keeps nothing between requests, so what its own tool returned has to come along.
          { role: "assistant", tool_calls: [remote] },
          { role: "tool", ...returned },
          ...settled.slice(1),
        ],
      })
      // Each request is a new hidden conversation, so North may issue an ID the history already holds. History
      // runs nothing; the new call runs once under a fresh ID, so every later request pairs each call with one result.
      const again = yield* run([
        prompt("one"),
        Message.assistant({ type: "tool-call", id: "call-a", name: "double", input: { value: 4 } }),
        Message.tool({ id: "call-a", name: "double", result: "8" }),
        response.message,
        prompt("two"),
      ])
      expect(Message.text(again.message)).toBe("hello")
      expect(executions).toBe(2)
      expect(log.sent).toHaveLength(4)
      expect(standalone(yield* Effect.promise(() => log.sent[2].json()))).toEqual([
        ...settled,
        { role: "assistant", content: "hello" },
        question,
      ])
      const next = standalone(yield* Effect.promise(() => log.sent[3].json()))
      const fresh = Schema.decodeUnknownSync(Schema.Struct({ tool_call_id: Schema.String }))(next.at(-1)).tool_call_id
      expect(fresh).not.toBe("call-a")
      expect(next).toEqual([
        ...settled,
        { role: "assistant", content: "hello" },
        question,
        { role: "assistant", tool_calls: [{ ...calls[0], tool_call_id: fresh }] },
        { role: "tool", tool_call_id: fresh, content: "8" },
      ])
    }
  }),
)

it.effect("rejects a selection that is not available before sending", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording()
    for (const input of [
      { tools: [double, double] },
      { tools: [double], toolChoice: { type: "tool", name: lookup.name } },
      { tools: [foreign], toolChoice: "required" },
    ] as const) {
      const request: LLMRequestInput = { model, prompt: "hello", ...input }
      yield* ai.generate(request).pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
    }
    expect(log.sent).toHaveLength(0)
  }),
)

const documentOnly = [{ content: [{ type: "document", document: { data: { title: "Example" } } }] }]

it.effect("rejects a duplicate result, a failed tool reply and an empty reply before any local dispatch", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const reply of [
      { messages: [returned, returned, { tool_calls: [remote, calls[0]] }] },
      { messages: [{ tool_calls: calls }], error: { error_code: "FAILED" } },
      { messages: [{ content: [{ type: "document" }] }] },
      { messages: [{ content: [{ type: "document", document: {} }] }] },
      { messages: [{ content: [{ type: "artifact", artifact: { artifact_type: "automation_execution" } }] }] },
      { messages: documentOnly, finish_reason: "TOOL_CALL" },
      { messages: documentOnly, finish_reason: undefined },
      { messages: [] },
      { messages: [{ tool_calls: [calls[0], calls[0]] }], finish_reason: "TOOL_CALL" },
      { messages: [{ tool_calls: [calls[0]] }, { tool_calls: [{ ...calls[1], tool_call_id: "call-a" }] }] },
    ]) {
      const log = recording(Response.json({ ...answer, ...reply }))
      yield* ai
        .collect(ai.loop({ model, prompt: "hello", tools: [double], native }))
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
      expect(log.sent).toHaveLength(1)
    }
  }),
)

it.effect("history that gives one call two results is refused before anything is sent", () =>
  Effect.gen(function* () {
    const log = recording()
    const repeated = yield* ai
      .generate({
        model: yield* language(),
        messages: [
          Message.user("one"),
          Message.assistant({ type: "tool-call", id: "call-a", name: "double", input: { value: 4 } }),
          Message.tool({ id: "call-a", name: "double", result: "8" }),
          Message.tool({ id: "call-a", name: "double", result: "9" }),
        ],
        tools: [double],
      })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
    expect(repeated.message).toContain("Invalid or duplicate North tool result")
    expect(log.sent).toHaveLength(0)
  }),
)

for (const [kind, messages, finish_reason = "COMPLETE"] of [
  ["document", documentOnly],
  ["document", documentOnly, "STOP_SEQUENCE"],
  ["null", [{ content: null }]],
  ["empty", [{ content: "" }]],
  ["image", [{ content: [{ type: "image_url", image_url: { url: "https://example.invalid/omitted" } }] }]],
  [
    "artifact",
    [
      {
        content: [
          {
            type: "artifact",
            artifact: { artifact_type: "automation_execution", automation_id: "a", execution_id: "b" },
          },
        ],
      },
    ],
  ],
  ["thinking", [{ content: [{ type: "thinking", thinking: "undisclosed" }] }]],
] as const) {
  it.effect(`${kind}-only ${finish_reason} becomes a notice that a follow-up carries as history`, () =>
    Effect.gen(function* () {
      const model = yield* language()
      const log = recording(Response.json({ ...answer, messages, finish_reason }), Response.json(answer))
      const run = (messages: Message.Input[]) =>
        ai
          .generate({
            model,
            messages,
            tools: [double],
            stop: finish_reason === "STOP_SEQUENCE" ? ["delimiter"] : undefined,
          })
          .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      const notice = yield* run([Message.user(kind)])
      expect(Message.text(notice.message)).toMatch(kind === "document" ? /document.*display/i : /display/i)
      expect(Message.text(notice.message)).not.toMatch(/undisclosed|example\.invalid/)
      expect(Message.toolCalls(notice.message)).toEqual([])
      expect(notice.finish.reason).toBe("stop")
      const follow = yield* run([Message.user(kind), notice.message, Message.user("follow-up")])
      expect(Message.text(follow.message)).toBe("hello")
      const body = yield* Effect.promise(() => log.sent[1].json())
      expect(standalone(body)).toEqual([
        { role: "user", content: kind },
        { role: "assistant", content: Message.text(notice.message) },
        { role: "user", content: "follow-up" },
      ])
    }),
  )
}

const unsent = "North may still have worked on your message, so it wasn't sent again. Write a message to continue."
for (const [name, response, message] of [
  [
    "embedded error",
    Response.json(
      {
        ...answer,
        finish_reason: "ERROR",
        error: { error_code: "LIMIT", message: "This conversation is too long.", context: { document: "private" } },
        messages: [{ tool_calls: calls }],
      },
      { headers: { "x-request-id": "req-3" } },
    ),
    `North Chat reported an error (HTTP 200). LIMIT: This conversation is too long. Request ID: req-3. ${unsent}`,
  ],
  [
    "assistant message error",
    { messages: [{ error: "Tool arguments were rejected." }, { error: "Invalid synthetic." }] },
    `North Chat reported an error (HTTP 200). Tool arguments were rejected. Invalid [redacted]. ${unsent}`,
  ],
  ["reported timeout", { finish_reason: "TIMEOUT", messages: [] }, `North Chat did not complete (TIMEOUT). ${unsent}`],
  ["lost response", new Error("connection lost"), `North's answer didn't arrive. ${unsent}`],
  [
    "unreachable proxy",
    new Installation.ProxyError("Can't connect to this computer's proxy.", "ECONNREFUSED", new Error("refused")),
    "Can't connect to this computer's proxy.",
  ],
  ["unreadable reply", new Response("<html>"), `Invalid North Chat response. ${unsent}`],
  [
    "empty reply",
    { messages: [{ role: "assistant" }] },
    `North returned no supported assistant answer or pending local call. ${unsent}`,
  ],
  ["server error", new Response(null, { status: 500 }), `North Chat failed (HTTP 500). ${unsent}`],
  ["bad gateway", new Response(null, { status: 502 }), `North's answer didn't arrive. ${unsent}`],
  ["gateway timeout", new Response(null, { status: 504 }), `North's answer didn't arrive. ${unsent}`],
] as const) {
  it.effect(`North ${name} fails that request without tool execution or retry and blocks nothing after it`, () =>
    Effect.gen(function* () {
      const model = yield* language()
      const log = recording(
        response instanceof Error || response instanceof Response
          ? response
          : Response.json({ ...answer, ...response }),
        Response.json(answer),
      )
      let executions = 0
      const counted = { ...double, execute: () => Effect.sync(() => String(++executions)) }
      const run = (...ids: string[]) =>
        ai
          .collect(ai.loop({ model, messages: ids.map(prompt), tools: [counted] }))
          .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      const failure = yield* run("one").pipe(Effect.flip)
      expect(failure.message).toBe(message)
      expect(failure.isRetryable).toBeFalse()
      expect(executions).toBe(0)
      expect(log.sent).toHaveLength(1)
      // The adapter keeps no record of the failure. The next request is whatever Core prepares.
      yield* run("one", "two")
      expect(log.sent).toHaveLength(2)
      const body = yield* Effect.promise(() => log.sent[1].json())
      expect(standalone(body)).toEqual([question, question])
    }),
  )
}

it.effect("a North certificate failure keeps its own reason, since the question was never sent", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const untrusted = Object.assign(new Error("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" })
    const failure = yield* ai
      .generate({ model, messages: [prompt("one")] })
      .pipe(Effect.provide(AI.layer), Effect.provide(recording(untrusted).http), Effect.flip)
    expect(failure.message).not.toContain("uncertain")
    expect(ModelRetry.isCertificateFailure(failure.reason)).toBeTrue()
  }),
)

it.effect("each reply must carry a conversation ID, which is never compared, stored or sent", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const conversation_id of ["", " padded ", undefined]) {
      const log = recording(Response.json({ ...answer, conversation_id }))
      const failure = yield* ai
        .generate({ model, messages: [prompt("one")] })
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
      expect(failure.message).toContain("Invalid North Chat response")
      expect(failure.isRetryable).toBeFalse()
    }
    // A changed ID, and one that another chat already received, are both unremarkable.
    const log = recording(
      ...["north-id-1", "north-id-2", "north-id-1"].map((conversation_id) =>
        Response.json({ ...answer, conversation_id }),
      ),
    )
    for (const messages of [
      [prompt("one")],
      [prompt("one"), Message.assistant("hello"), prompt("two")],
      [prompt("another chat")],
    ])
      yield* ai.generate({ model, messages }).pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(log.sent).toHaveLength(3)
    for (const request of log.sent) {
      const text = yield* Effect.promise(() => request.text())
      standalone(JSON.parse(text))
      expect(text).not.toContain("north-id-")
    }
  }),
)

it.effect("only documented retryable rejections are retried, and a retry repeats the same request", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const [status, retryable] of [
      [401, false],
      [403, false],
      [404, false],
      [422, false],
      [429, false],
      [429, true],
      [500, false],
      [503, true],
      [503, false],
    ] as const) {
      const policy = yield* ModelRetry.policy
      const log = recording(
        Response.json({ is_retryable: retryable, details: { retry_after_seconds: 5 } }, { status }),
        Response.json(answer),
      )
      const run = ai
        .generate({ model, messages: [prompt("first")], tools: [double] })
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      const cause = yield* run.pipe(Effect.flip)
      expect(cause.status).toBe(status)
      const decision = yield* policy({ cause, retry: cause.isRetryable })
      if (decision?.retry) {
        expect(decision.delay).toBeGreaterThanOrEqual(5000)
        yield* run
      }
      expect(log.sent).toHaveLength(retryable ? 2 : 1)
      const bodies = yield* Effect.promise(() => Promise.all(log.sent.map((request) => request.json())))
      for (const body of bodies) expect(body).toEqual(bodies[0])
    }
  }),
)

for (const status of [422, 429]) {
  it.effect(`HTTP ${status} reveals no private detail and the next request is whatever Core prepares`, () =>
    Effect.gen(function* () {
      const model = yield* language()
      const log = recording(
        Response.json(
          { is_retryable: status === 429, message: "private detail", request_id: "private id" },
          { status },
        ),
        Response.json(answer),
      )
      const run = (...texts: string[]) =>
        ai
          .generate({ model, messages: texts.map((text) => Message.user(text)) })
          .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      const failure = yield* run("one", "two").pipe(Effect.flip)
      expect(failure.status).toBe(status)
      expect(failure.isRetryable).toBe(status === 429)
      if (status === 422) expect(failure.message).toMatch(/422.*selected model.*request format/i)
      expect(JSON.stringify(failure)).not.toContain("private")
      yield* run("one", "two", "three")
      expect(log.sent).toHaveLength(2)
      const body = yield* Effect.promise(() => log.sent[1].json())
      expect(standalone(body)).toEqual(["one", "two", "three"].map((content) => ({ role: "user", content })))
    }),
  )
}

it.effect("history cannot grant hosted access", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording(Response.json(answer))
    // AI folds a tool definition found in history into the adapter's tool list.
    yield* ai
      .generate({
        model,
        messages: [
          Message.tools({ add: [{ ...foreign, native: { "cohere-north": { type: "north_tool" } } }] }),
          prompt("test"),
        ],
        tools: [double],
      })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(yield* Effect.promise(() => log.sent[0].json())).toMatchObject({ tools: [local] })
  }),
)

it.effect("an interrupted or missing local result continues the chat as an error, as native adapters do", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording(
      Response.json({ ...answer, finish_reason: "TOOL_CALL", messages: [{ tool_calls: calls }] }),
      Response.json(answer),
      Response.json(answer),
    )
    const run = (messages: Message.Input[]) =>
      ai.generate({ model, messages, tools: [double] }).pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    const first = yield* run([prompt("one")])
    const result = Message.tool({ id: "call-a", name: "double", result: "8" })
    const aborted = Message.tool({
      id: "call-b",
      name: "double",
      resultType: "error",
      result: { error: { type: "aborted", message: "Tool execution interrupted: double" } },
    })
    // A Stop after one of two results, and a crash before the second, each send the unknown outcome as an error.
    for (const [index, results, outcome] of [
      [1, [result], "Tool result missing"],
      [
        2,
        [result, aborted],
        JSON.stringify({ error: { type: "aborted", message: "Tool execution interrupted: double" } }),
      ],
    ] as const) {
      const reply = yield* run([prompt("one"), first.message, ...results, prompt("two")])
      expect(Message.text(reply.message)).toBe("hello")
      expect(standalone(yield* Effect.promise(() => log.sent[index].json()))).toEqual([
        question,
        { role: "assistant", tool_calls: calls },
        { role: "tool", tool_call_id: "call-a", content: "8" },
        { role: "tool", tool_call_id: "call-b", content: outcome },
        question,
      ])
    }
    expect(log.sent).toHaveLength(3)
  }),
)

it.effect("an unpaired hosted result is not an answer but preserves separate assistant text", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording(Response.json({ ...answer, messages: [returned, { content: "Keep this" }] }))
    const result = yield* ai
      .generate({ model, prompt: "test", tools: [double], native })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(Message.text(result.message)).toContain("Keep this")
    expect(Message.text(result.message)).toContain("Unmatched")
    expect(Message.toolCalls(result.message)).toHaveLength(0)
    expect(log.sent).toHaveLength(1)
  }),
)
