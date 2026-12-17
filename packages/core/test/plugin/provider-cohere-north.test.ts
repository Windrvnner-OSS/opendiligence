import { ModelRetry } from "@opencode/core/model-retry"
import { NorthTools } from "@opencode/core/plugin/provider/cohere-north-tools"
import type { NorthOptions } from "@opencode/core/plugin/provider/cohere-north-chat"
import { it, testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { PluginTestLayer } from "./fixture"
import { AI, ai, type LLMRequestInput, Message, tool, ToolDefinition } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionHookMessage } from "@opencode/core/session/hook-message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { DesktopProviders } from "@opencode/core/plugin/provider"
import { CohereNorthPlugin } from "@opencode/core/plugin/provider/cohere-north"
import { DiscoveryUnavailable } from "@opencode/core/plugin/provider/account-model-discovery"
import { discover } from "@opencode/core/plugin/provider/cohere-north-discovery"
import { testModel } from "@opencode/core/plugin/provider/cohere-north-test"
import { normalizeNorthURL } from "@opencode/core/plugin/provider/cohere-north-url"
import { Provider } from "@opencode/core/provider"
import { expect, test } from "bun:test"
import { Context, DateTime, Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { TestClock } from "effect/testing"

test("Connect includes Cohere North", () => {
  expect(DesktopProviders.some((plugin) => plugin.id === "opencode.provider.cohere-north")).toBe(true)
})

test("North takes an HTTPS deployment prefix without a version, route, credential or query", () => {
  expect(normalizeNorthURL(" https://NORTH.example:443/a/b/// ")).toBe("https://north.example/a/b/api")
  expect(normalizeNorthURL("https://alt.example:8443/")).toBe("https://alt.example:8443/api")
  for (const input of [
    undefined,
    "",
    "http://north.test",
    "https://token@north.test",
    "https://api.cohere.com",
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
    ].map((path) => "https://north.test/deploy" + path),
  ])
    expect(normalizeNorthURL(input)).toBeUndefined()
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
    const models = yield* discover("https://north.example/prefix/", "synthetic").pipe(Effect.provide(log.http))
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
      const error = yield* discover("https://north.example", "synthetic").pipe(Effect.provide(log.http), Effect.flip)
      expect(error.message).not.toContain("synthetic")
      expect(log.sent.length).toBeLessThanOrEqual(2)
    }
  }),
)

it.effect("a North list that cannot be read is unavailable, unlike a refusal or a list that cannot be trusted", () =>
  Effect.gen(function* () {
    const failed = (...replies: (Response | Error)[]) =>
      discover("https://north.example", "synthetic").pipe(Effect.provide(recording(...replies).http), Effect.flip)
    for (const reply of [
      new Response(null, { status: 503 }),
      new Response(null, { status: 404 }),
      Response.json(null),
      Response.json({ data: null }),
      new TypeError("Connection reset"),
    ])
      expect(yield* failed(reply)).toBeInstanceOf(DiscoveryUnavailable)
    const page = { data: [], next_token: "same" }
    for (const replies of [
      [new Response(null, { status: 401 })],
      [new Response(null, { status: 403 })],
      [Response.json(page), Response.json(page)],
      [Response.json({ data: [listed, { ...listed, id: "other" }] })],
    ])
      expect(yield* failed(...replies)).not.toBeInstanceOf(DiscoveryUnavailable)
    // A valid empty list is an answer, not an outage.
    expect(
      yield* discover("https://north.example", "synthetic").pipe(
        Effect.provide(recording(Response.json({ data: [], next_token: null })).http),
      ),
    ).toEqual([])
  }),
)

it.effect("the North model test sends one fixed hidden request and passes only completed, nonblank text", () =>
  Effect.gen(function* () {
    const run = (reply: Response | Error) => {
      const log = recording(reply)
      return testModel("https://north.example/prefix/api", "synthetic", "Team/Trial:V2").pipe(
        Effect.provide(log.http),
        Effect.result,
        Effect.map((result) => ({ result, log })),
      )
    }
    const message = (content: unknown, extra?: object) =>
      Response.json({ conversation_id: "unused", finish_reason: "COMPLETE", messages: [{ content }], ...extra })
    const replies = (...messages: object[]) =>
      Response.json({ conversation_id: "unused", finish_reason: "COMPLETE", messages })
    const passed = yield* run(message([{ type: "text", text: "Ready" }]))
    expect(passed.result._tag).toBe("Success")
    expect(passed.log.sent).toHaveLength(1)
    const request = passed.log.sent[0]
    expect([request.method, request.url, request.redirect]).toEqual([
      "POST",
      "https://north.example/prefix/api/v1/chat",
      "error",
    ])
    expect(request.headers.get("authorization")).toBe("Bearer synthetic")
    expect(yield* Effect.promise(() => request.json())).toEqual({
      stream: false,
      visibility: "hidden",
      model: "Team/Trial:V2",
      tools: [],
      messages: [{ role: "user", content: "Reply OK" }],
      max_tokens: 16,
    })
    expect((yield* run(replies({ role: "assistant", content: "Ready" }))).result._tag).toBe("Success")
    for (const reply of [
      message("  "),
      message("Rea", { finish_reason: "MAX_TOKENS" }),
      message("Sorry", { error: { error_code: "model_error" } }),
      // Only the assistant's own text counts: not a failed message, an echo of the request or a tool result.
      replies({ role: "assistant", content: "Sorry", error: "model_error" }),
      replies({ role: "user", content: "Reply OK" }, { role: "assistant", content: " " }),
      replies({ tool_call_id: "c", content: "Result" }, { role: "assistant", content: "" }),
      message([{ type: "image_url", image_url: { url: "https://example.invalid/omitted" } }]),
      Response.json({
        conversation_id: "unused",
        finish_reason: "TOOL_CALL",
        messages: [{ content: "Calling", tool_calls: [{ tool_call_id: "c", function: { name: "read" } }] }],
      }),
      Response.json({ is_retryable: true }, { status: 429 }),
      Response.json({ is_retryable: true, message: "synthetic" }, { status: 503 }),
      new Response(null, { status: 307, headers: { location: "https://elsewhere.example" } }),
      Response.json({ message: "synthetic" }, { status: 401 }),
      new Response("not json"),
      new TypeError("Connection reset"),
    ]) {
      const { result, log } = yield* run(reply)
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") expect(result.failure.message).not.toContain("synthetic")
      // Never a second request, whatever the rejection says about retrying.
      expect(log.sent).toHaveLength(1)
    }
    const never = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.never),
    )
    const waiting = yield* testModel("https://north.example/api", "synthetic", "chat").pipe(
      Effect.provide(never),
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    )
    yield* TestClock.adjust("30 seconds")
    expect((yield* Fiber.join(waiting)).message).toMatch(/timed out/i)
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

it.effect("cancelling a North request interrupts the in-flight HTTP call", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const started = yield* Deferred.make<void>()
    const stopped = yield* Deferred.make<void>()
    const client = HttpClient.make(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      ),
    )
    const fiber = yield* ai
      .generate({ model, prompt: "hello" })
      .pipe(Effect.provide(AI.layer), Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild)
    yield* Deferred.await(started)
    yield* Fiber.interrupt(fiber)
    expect(yield* Deferred.isDone(stopped)).toBeTrue()
  }),
)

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

const lookup = {
  name: "example.lookup",
  description: "Lookup",
  inputSchema: {},
  native: { "cohere-north": { type: "north_tool" } },
}
const approved = { approvedNorthTools: [{ name: lookup.name, options: { limit: 1 } }] } satisfies NorthOptions
const hosted = { type: "north_tool", north_tool: approved.approvedNorthTools[0] }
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

it.effect("sends only current local definitions and authorized registry IDs, including mixed and forced lists", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const [tools, native, toolChoice, expected] of [
      [[double, lookup], approved, "none", []],
      [[double], undefined, "auto", [local]],
      [[lookup], approved, "auto", [hosted]],
      [[double, lookup], approved, "auto", [local, hosted]],
      [[double, lookup], approved, { type: "tool", name: lookup.name }, [hosted]],
      [[double, lookup], approved, { type: "tool", name: "double" }, [local]],
      [[lookup], undefined, "auto", []],
      [[{ ...lookup, native: { other: {} } }], approved, "auto", []],
    ] as const) {
      const log = recording(Response.json(answer))
      const input: LLMRequestInput = { model, prompt: "hi", tools, native, toolChoice }
      yield* ai.generate(input).pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      const body = yield* Effect.promise(() => log.sent[0].json())
      expect(body).toMatchObject({ tools: expected })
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
      .collect(ai.loop({ model, prompt: "ask", tools: [lookup, double], native: approved }))
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(Message.text(result.message)).toBe("answer")
    expect(log.sent).toHaveLength(1)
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

it.effect("mixed results in either order run only the local call, once, and a reused call ID is a new call", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const reverse of [false, true]) {
      const messages = [{ tool_calls: [remote, { ...calls[0], state: "approved" }] }, returned]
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
          .collect(ai.loop({ model, messages, tools: [counted, lookup], native: approved }))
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
        messages: settled,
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

it.effect("rejects colliding, ambiguous and unavailable selections before sending", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const log = recording()
    for (const input of [
      { tools: [double, { ...lookup, name: "double" }], native: { approvedNorthTools: [{ name: "double" }] } },
      {
        tools: [lookup],
        native: { approvedNorthTools: [...approved.approvedNorthTools, ...approved.approvedNorthTools] },
      },
      { tools: [lookup], toolChoice: { type: "tool", name: lookup.name } },
      { tools: [lookup], toolChoice: "required" },
      { tools: [double], native: { approvedNorthTools: [{ name: "double" }] } },
    ] as const) {
      const request: LLMRequestInput = { model, prompt: "hello", ...input }
      yield* ai.generate(request).pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
    }
    expect(log.sent).toHaveLength(0)
  }),
)

const documentOnly = [{ content: [{ type: "document", document: { data: { title: "Example" } } }] }]

it.effect(
  "rejects a duplicate result, a failed tool reply and a result without an answer before any local dispatch",
  () =>
    Effect.gen(function* () {
      const model = yield* language()
      for (const reply of [
        { messages: [returned, returned, { tool_calls: [remote, calls[0]] }] },
        { messages: [{ tool_calls: [remote] }, returned] },
        { messages: [{ tool_calls: calls }], error: { error_code: "FAILED" } },
        { messages: [{ content: [{ type: "document" }] }] },
        { messages: [{ content: [{ type: "document", document: {} }] }] },
        { messages: [{ content: [{ type: "artifact", artifact: { artifact_type: "automation_execution" } }] }] },
        { messages: [{ content: null, tool_calls: [remote] }, returned] },
        { messages: documentOnly, finish_reason: "TOOL_CALL" },
        { messages: documentOnly, finish_reason: undefined },
        { messages: [] },
        { messages: [{ tool_calls: [{ ...calls[0], function: { name: "unavailable" } }] }] },
        { messages: [{ tool_calls: [calls[0], calls[0]] }], finish_reason: "TOOL_CALL" },
        { messages: [{ tool_calls: [calls[0]] }, { tool_calls: [{ ...calls[1], tool_call_id: "call-a" }] }] },
      ]) {
        const log = recording(Response.json({ ...answer, ...reply }))
        yield* ai
          .collect(ai.loop({ model, prompt: "hello", tools: [lookup, double], native: approved }))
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

for (const [name, response, message] of [
  [
    "embedded error",
    { finish_reason: "ERROR", error: { error_code: "FAILED" }, messages: [{ tool_calls: calls }] },
    /reported an error/i,
  ],
  ["reported timeout", { finish_reason: "TIMEOUT", messages: [] }, /TIMEOUT/],
  ["lost response", new Error("connection lost"), /delivery is uncertain/i],
  ["bad gateway", new Response(null, { status: 502 }), /delivery is uncertain/i],
  ["gateway timeout", new Response(null, { status: 504 }), /delivery is uncertain/i],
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
      expect(failure.message).toMatch(message)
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

it.effect("history cannot grant local or hosted access after withdrawal", () =>
  Effect.gen(function* () {
    const model = yield* language()
    // AI folds a tool definition found in history into the adapter's tool list.
    const history = Message.tools({ add: [lookup, { name: "read", inputSchema: {}, description: "withdrawn" }] })
    for (const [allowed, tools, expected] of [
      [new Set<string>(), [], []],
      [new Set(["double"]), [double], [local]],
    ] as const) {
      const log = recording(Response.json(answer))
      yield* ai
        .generate({ model, messages: [history, prompt("test")], tools })
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.provideService(NorthTools.Allowed, allowed))
      expect(yield* Effect.promise(() => log.sent[0].json())).toMatchObject({ tools: expected })
    }
  }),
)

testEffect(PluginTestLayer).effect(
  "Core names the tools a North request may offer, so a definition a hook puts into history is not advertised",
  () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      // Only a message hook can place a tool definition in history. AI then folds it into the adapter's tool list.
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          event.messages.unshift(
            SessionHookMessage.toHook(
              Message.make(Message.tools({ add: [{ name: "read", inputSchema: {}, description: "withdrawn" }] })),
            ),
          )
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session: Session.Info.make({
          id: Session.ID.make("ses_north_tools"),
          projectID: Project.ID.global,
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
          location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
        }),
        agent: Agent.ID.make("build"),
        model: SessionRunnerModel.resolved(yield* language(), {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 16_000, output: 4_000 },
        }),
        system: [],
        messages: [Message.user("hi")],
        tools: {
          definitions: [
            new ToolDefinition({ name: "double", description: "Double a number.", inputSchema: { type: "object" } }),
          ],
          execute: () => Effect.die("unused tool execution"),
        },
      })
      // The injected definition did reach the request, so only the named tools keep it from North.
      expect(
        prepared.request.messages.some(
          (message) => message.role === "system" && message.tools?.add.some((entry) => entry.name === "read"),
        ),
      ).toBe(true)
      const log = recording(Response.json(answer))
      yield* ai.generate(prepared.request).pipe(
        // The plugin layer already holds an AI layer bound to the default client, so build this one apart from it.
        Effect.provide(AI.layer.pipe(Layer.provide(log.http)), { local: true }),
        Effect.provideContext(prepared.context ?? Context.empty()),
      )
      expect(yield* Effect.promise(() => log.sent[0].json())).toMatchObject({ tools: [local] })
    }).pipe(
      Effect.provideService(
        SessionModelTransport.Service,
        SessionModelTransport.Service.of({
          context: () => Context.empty(),
          close: () => Effect.void,
          closeAll: Effect.void,
        }),
      ),
    ),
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
      [2, [result, aborted], JSON.stringify({ error: { type: "aborted", message: "Tool execution interrupted: double" } })],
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
      .generate({ model, prompt: "test", tools: [lookup], native: approved })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    expect(Message.text(result.message)).toContain("Keep this")
    expect(Message.text(result.message)).toContain("Unmatched")
    expect(Message.toolCalls(result.message)).toHaveLength(0)
    expect(log.sent).toHaveLength(1)
  }),
)
