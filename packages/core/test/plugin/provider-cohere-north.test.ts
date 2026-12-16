import { it, testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { PluginTestLayer } from "./fixture"
import { AI, ai, Message, tool } from "@opencode/ai/effect"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { DesktopProviders } from "@opencode/core/plugin/provider"
import { CohereNorthPlugin } from "@opencode/core/plugin/provider/cohere-north"
import { discover } from "@opencode/core/plugin/provider/cohere-north-discovery"
import { normalizeNorthURL } from "@opencode/core/plugin/provider/cohere-north-url"
import { Provider } from "@opencode/core/provider"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"

test("Connect includes Cohere North", () => {
  expect(DesktopProviders.some((plugin) => plugin.id === "opencode.provider.cohere-north")).toBe(true)
})

test("North takes an HTTPS deployment prefix without a version, route, credential or query", () => {
  expect(normalizeNorthURL(" https://NORTH.example:443/a/b/// ")).toBe("https://north.example/a/b")
  expect(normalizeNorthURL("https://alt.example:8443/")).toBe("https://alt.example:8443")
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

function recording(...replies: Response[]) {
  const sent: Request[] = []
  const handle = Object.assign(
    async (url: Request | string | URL, init?: RequestInit) => {
      sent.push(new Request(String(url), init))
      const reply = replies.shift()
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
      ["GET", "https://north.example/prefix/v2/models", "Bearer synthetic", "error"],
      ["GET", "https://north.example/prefix/v2/models?next_token=next%2B%26", "Bearer synthetic", "error"],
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
      Array(2).fill(["POST", "https://alt.example:8443/a/b/v1/chat", "Bearer synthetic", "application/json", "error"]),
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
    expect(Message.text(responses[1].message)).toBe("short")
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

it.effect(
  "round trips multiple calls through local tool execution by tool_call_id, never database or conversation IDs",
  () =>
    Effect.gen(function* () {
      const model = yield* language()
      const log = recording(
        Response.json({
          conversation_id: "unused",
          finish_reason: "TOOL_CALL",
          messages: [{ tool_calls: calls.map((c, i) => ({ ...c, id: "database-" + i })) }],
        }),
        Response.json(answer),
      )
      const result = yield* ai
        .collect(ai.loop({ model, prompt: "calculate", tools: [double] }))
        .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
      expect(Message.text(result.message)).toBe("hello")
      expect(log.sent.map((r) => r.url)).toEqual([
        "https://north.example/deployment/v1/chat",
        "https://north.example/deployment/v1/chat",
      ])
      const body = yield* Effect.promise(() => log.sent[1].json())
      expect(body).toEqual({
        model: "command-r-plus",
        stream: false,
        visibility: "hidden",
        tools: [
          {
            type: "function",
            function: {
              name: "double",
              description: "Double a number.",
              parameters: expect.objectContaining({ type: "object" }),
            },
          },
        ],
        messages: [
          { role: "user", content: "calculate" },
          { role: "assistant", tool_calls: calls },
          { role: "tool", tool_call_id: "call-a", content: "8" },
          { role: "tool", tool_call_id: "call-b", content: "18" },
        ],
      })
    }),
)

it.effect("fails closed on non-local calls, unusable IDs, redirects, API errors and invalid responses", () =>
  Effect.gen(function* () {
    const model = yield* language()
    for (const response of [
      Response.json({ ...answer, messages: [{ tool_calls: [{ id: "database", function: calls[0].function }] }] }),
      Response.json({ ...answer, messages: [{ tool_calls: [calls[0], calls[0]] }] }),
      Response.json({ ...answer, messages: [{ tool_calls: [{ ...calls[0], state: "result" }] }] }),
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
        { type: "key", form: [{ key: "baseURL", required: true }] },
      ])
      expect(yield* models.available()).toHaveLength(0)
      yield* integrations.connection.key({
        integrationID,
        key: "synthetic",
        answer: { baseURL: "https://alt.example/deployment/" },
      })
      const [first] = yield* eventually(models.available(), (items) => items.length === 1)
      const resolved = yield* ModelResolver.Service.use((resolver) => resolver.resolveModel(first)).pipe(
        Effect.provide(ModelResolver.layer),
      )
      expect(resolved.model.api.baseURL).toBe("https://alt.example/deployment")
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
    expect(log.sent.map((r) => r.url)).toEqual(["https://north.example/deployment/v1/chat"])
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
