import { Global } from "@opencode/util/global"
import { ModelRetry } from "@opencode/core/model-retry"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/schema/session"
import { NorthConversation } from "@opencode/core/diligence/north-conversation"
import type { NorthOptions } from "@opencode/core/plugin/provider/cohere-north-chat"
import { it, testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { PluginTestLayer } from "./fixture"
import { AI, ai, type LLMRequestInput, Message, tool } from "@opencode/ai/effect"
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

const sessionTest = testEffect(Database.layer().pipe(Layer.provide(Global.layerWith({}))))
const primary = (db: Database.Interface["db"]) => ({
  db,
  sessionID: Session.ID.create(),
  account: "test",
  allowed: new Set(["double"]),
})
const prompt = (id: string) => Message.make({ id, role: "user", content: "calculate" })

sessionTest.effect(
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
      const database = yield* Database.Service
      const result = yield* ai
        .collect(ai.loop({ model, messages: [prompt("first")], tools: [double] }))
        .pipe(
          Effect.provide(AI.layer),
          Effect.provide(log.http),
          Effect.provideService(NorthConversation.Current, primary(database.db)),
        )
      expect(Message.text(result.message)).toBe("hello")
      expect(log.sent.map((r) => r.url)).toEqual([
        "https://north.example/deployment/api/v1/chat",
        "https://north.example/deployment/api/v1/chat",
      ])
      const body = yield* Effect.promise(() => log.sent[1].json())
      expect(body).toEqual({
        model: "command-r-plus",
        stream: false,
        conversation: { id: "unused" },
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

sessionTest.effect(
  "mixed results in either order bind before execution, submit only local output once and reject reuse",
  () =>
    Effect.gen(function* () {
      const model = yield* language()
      const database = yield* Database.Service
      for (const reverse of [false, true]) {
        const session = primary(database.db)
        const conversation_id = reverse ? "other" : "first"
        const messages = [{ tool_calls: [remote, { ...calls[0], state: "approved" }] }, returned]
        const log = recording(
          Response.json({
            conversation_id,
            finish_reason: "TOOL_CALL",
            messages: reverse ? messages.reverse() : messages,
          }),
          Response.json({ ...answer, conversation_id }),
          Response.json({ ...answer, conversation_id, messages: [{ tool_calls: [calls[0]] }] }),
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
        const run = (id: string) =>
          ai
            .collect(ai.loop({ model, messages: [prompt(id)], tools: [counted, lookup], native: approved }))
            .pipe(
              Effect.provide(AI.layer),
              Effect.provide(log.http),
              Effect.provideService(NorthConversation.Current, session),
            )
        const response = yield* run("one")
        expect(Message.text(response.message)).toBe("hello")
        expect(yield* Effect.promise(() => log.sent[1].json())).toEqual({
          conversation: { id: conversation_id },
          stream: false,
          model: "command-r-plus",
          tools: [local, hosted],
          messages: [{ role: "tool", tool_call_id: "call-a", content: "8" }],
        })
        yield* run("two").pipe(Effect.flip)
        expect(executions).toBe(1)
        expect(log.sent).toHaveLength(3)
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
      ]) {
        const log = recording(Response.json({ ...answer, ...reply }))
        yield* ai
          .collect(ai.loop({ model, prompt: "hello", tools: [lookup, double], native: approved }))
          .pipe(Effect.provide(AI.layer), Effect.provide(log.http), Effect.flip)
        expect(log.sent).toHaveLength(1)
      }
    }),
)

for (const [kind, messages, first, finish_reason = "COMPLETE"] of [
  ["document", documentOnly, false],
  ["document", documentOnly, true],
  ["document", documentOnly, false, "STOP_SEQUENCE"],
  ["null", [{ content: null }], false],
  ["empty", [{ content: "" }], false],
  ["image", [{ content: [{ type: "image_url", image_url: { url: "https://example.invalid/omitted" } }] }], false],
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
    false,
  ],
  ["thinking", [{ content: [{ type: "thinking", thinking: "undisclosed" }] }], false],
] as const) {
  sessionTest.effect(
    `${kind}-only ${finish_reason} on a ${first ? "new" : "bound"} North chat permits a follow-up`,
    () =>
      Effect.gen(function* () {
        const model = yield* language()
        const database = yield* Database.Service
        const session = primary(database.db)
        const conversation_id = first ? "new" : "bound"
        const reply = { ...answer, conversation_id }
        const log = recording(
          ...(first ? [] : [Response.json(reply)]),
          Response.json({ ...reply, messages, finish_reason }),
          Response.json(reply),
        )
        const run = (...ids: string[]) =>
          ai
            .generate({
              model,
              messages: ids.map((id) => Message.make({ id, role: "user", content: id })),
              tools: [double],
              stop: finish_reason === "STOP_SEQUENCE" ? ["delimiter"] : undefined,
            })
            .pipe(
              Effect.provide(AI.layer),
              Effect.provide(log.http),
              Effect.provideService(NorthConversation.Current, session),
            )
        const history = first ? [] : ["opening"]
        if (!first) yield* run(...history)
        const completed = yield* run(...history, kind).pipe(Effect.result)
        const follow = yield* run(...history, kind, "follow-up")
        expect(log.sent).toHaveLength(first ? 2 : 3)
        expect(yield* Effect.promise(() => log.sent.at(-1)!.json())).toMatchObject({
          conversation: { id: conversation_id },
          messages: [{ role: "user", content: "follow-up" }],
        })
        expect(Message.text(follow.message)).toBe("hello")
        const notice = yield* Effect.fromResult(completed)
        expect(Message.text(notice.message)).toMatch(kind === "document" ? /document.*display/i : /display/i)
        expect(Message.text(notice.message)).not.toMatch(/undisclosed|example\.invalid/)
        expect(Message.toolCalls(notice.message)).toEqual([])
        expect(notice.finish.reason).toBe("stop")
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
] as const) {
  sessionTest.effect(`North ${name} is surfaced without tool execution, retry or replay`, () =>
    Effect.gen(function* () {
      const model = yield* language()
      const database = yield* Database.Service
      const session = primary(database.db)
      const log = recording(
        Response.json(answer),
        response instanceof Error ? response : Response.json({ ...answer, ...response }),
      )
      let executions = 0
      const counted = { ...double, execute: () => Effect.sync(() => String(++executions)) }
      const run = (...ids: string[]) =>
        ai
          .collect(ai.loop({ model, messages: ids.map(prompt), tools: [counted] }))
          .pipe(
            Effect.provide(AI.layer),
            Effect.provide(log.http),
            Effect.provideService(NorthConversation.Current, session),
          )
      yield* run("msg_one")
      const failure = yield* run("msg_one", "two").pipe(Effect.flip)
      expect(failure.message).toMatch(message)
      expect(failure.isRetryable).toBeFalse()
      // A subsequent suspended execution must not unlock a known invalid reply.
      if (name !== "lost response") {
        const recover = yield* NorthConversation.abandoned(database.db, session.sessionID)
        if (recover) yield* recover
        yield* NorthConversation.inbox(database.db, session.sessionID, "three", "submitted")
      }
      const blocked = yield* run("msg_one", "two", "three").pipe(Effect.flip)
      expect(blocked.message).toContain(name === "lost response" ? "Submit a new question" : "delivery is uncertain")
      expect(executions).toBe(0)
      expect(log.sent).toHaveLength(2)
    }),
  )
}

sessionTest.effect("a missing, changed or reused thread and ambiguous delivery cannot trigger a replay", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const database = yield* Database.Service
    for (const [index, bad] of [
      Response.json({ ...answer, conversation_id: "" }),
      Response.json(answer),
      new Error("timeout"),
      Response.json({ ...answer, messages: documentOnly }),
    ].entries()) {
      const session = primary(database.db)
      const conversation_id = "unique-" + index
      const log = recording(Response.json({ ...answer, conversation_id }), bad)
      const run = (id: string) =>
        ai
          .generate({ model, messages: [prompt(id)] })
          .pipe(
            Effect.provide(AI.layer),
            Effect.provide(log.http),
            Effect.provideService(NorthConversation.Current, session),
          )
      yield* run("one")
      const failure = yield* run("two").pipe(Effect.flip)
      expect(failure.isRetryable).toBeFalse()
      yield* run("two").pipe(Effect.flip)
      expect(log.sent).toHaveLength(2)
    }
    const log = recording(Response.json(answer), Response.json(answer))
    const run = ai
      .generate({ model, messages: [prompt("one")] })
      .pipe(Effect.provide(AI.layer), Effect.provide(log.http))
    yield* run.pipe(Effect.provideService(NorthConversation.Current, primary(database.db)))
    yield* run.pipe(Effect.provideService(NorthConversation.Current, primary(database.db)), Effect.flip)
    expect(log.sent).toHaveLength(2)
  }),
)

sessionTest.effect("only documented retryable rejections release the same input for automatic retry", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const database = yield* Database.Service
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
      const session = primary(database.db)
      const policy = yield* ModelRetry.policy
      const log = recording(
        Response.json({ is_retryable: retryable, details: { retry_after_seconds: 5 } }, { status }),
        Response.json({ ...answer, conversation_id: session.sessionID }),
      )
      const run = (retry = false) =>
        ai
          .generate({ model, messages: [prompt("first")] })
          .pipe(
            Effect.provide(AI.layer),
            Effect.provide(log.http),
            Effect.provideService(NorthConversation.Current, { ...session, retry }),
          )
      const cause = yield* run().pipe(Effect.flip)
      expect(cause.status).toBe(status)
      const decision = yield* policy({ cause, retry: cause.isRetryable })
      if (decision?.retry) {
        expect(decision.delay).toBeGreaterThanOrEqual(5000)
        yield* run(true)
      }
      expect(log.sent).toHaveLength(retryable ? 2 : 1)
    }
  }),
)

for (const status of [422, 429]) {
  sessionTest.effect(
    `HTTP ${status} does not silently replay a failed question or change the thread on the next prompt`,
    () =>
      Effect.gen(function* () {
        const model = yield* language()
        const database = yield* Database.Service
        const session = primary(database.db)
        const log = recording(
          Response.json(answer),
          Response.json(
            { is_retryable: status === 429, message: "private detail", request_id: "private id" },
            { status },
          ),
          Response.json(answer),
        )
        const run = (...ids: string[]) =>
          ai
            .generate({ model, messages: ids.map(prompt) })
            .pipe(
              Effect.provide(AI.layer),
              Effect.provide(log.http),
              Effect.provideService(NorthConversation.Current, session),
            )
        yield* run("one")
        const failure = yield* run("one", "two").pipe(Effect.flip)
        if (status === 422) {
          expect(failure.status).toBe(422)
          expect(failure.isRetryable).toBeFalse()
          expect(failure.message).toMatch(/422.*selected model.*request format/i)
          expect(JSON.stringify(failure)).not.toContain("private")
        }
        expect(log.sent).toHaveLength(2)
        yield* run("one", "two", "three")
        expect(log.sent).toHaveLength(3)
        expect(yield* Effect.promise(() => log.sent[2].json())).toMatchObject({
          conversation: { id: "unused" },
          messages: [{ role: "user", content: "calculate" }],
        })
      }),
  )
}
sessionTest.effect("history cannot grant local or hosted access after withdrawal", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const database = yield* Database.Service
    const session = { ...primary(database.db), allowed: new Set<string>() }
    const log = recording(Response.json(answer))
    const history = Message.tools({ add: [lookup, { name: "read", inputSchema: {}, description: "withdrawn" }] })
    yield* ai
      .generate({ model, messages: [history, prompt("test")] })
      .pipe(
        Effect.provide(AI.layer),
        Effect.provide(log.http),
        Effect.provideService(NorthConversation.Current, session),
      )
    expect(yield* Effect.promise(() => log.sent[0].json())).toMatchObject({ tools: [] })
  }),
)

sessionTest.effect("a partial tool batch cannot be submitted as settled after interruption", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const session = primary((yield* Database.Service).db)
    const log = recording(
      Response.json({ ...answer, finish_reason: "TOOL_CALL", messages: [{ tool_calls: calls }] }),
      Response.json(answer),
    )
    const run = (messages: Message.Input[]) =>
      ai
        .generate({ model, messages, tools: [double] })
        .pipe(
          Effect.provide(AI.layer),
          Effect.provide(log.http),
          Effect.provideService(NorthConversation.Current, session),
        )
    const first = yield* run([prompt("one")])
    const result = Message.tool({ id: "call-a", name: "double", result: "8" })
    const aborted = Message.tool({
      id: "call-b",
      name: "double",
      resultType: "error",
      result: { error: { type: "aborted", message: "Tool execution interrupted" } },
    })
    for (const results of [[result], [result, aborted]]) {
      const failure = yield* run([first.message, ...results, prompt("two")]).pipe(Effect.flip)
      expect(failure.message).toContain("unresolved")
    }
    expect(log.sent).toHaveLength(1)
    // Core also uses 'aborted' for a known decline. That is a settled error.
    const declined = Message.tool({
      id: "call-b",
      name: "double",
      resultType: "error",
      result: { error: { type: "aborted", message: "The user declined this tool call" } },
    })
    yield* run([first.message, result, declined, prompt("three")])
    expect(log.sent).toHaveLength(2)
  }),
)

sessionTest.effect("overlapping attempts cannot create a second thread or replay after cancellation", () =>
  Effect.gen(function* () {
    const model = yield* language()
    const database = yield* Database.Service
    const session = primary(database.db)
    const started = yield* Deferred.make<void>()
    let attempts = 0
    const client = HttpClient.make(() =>
      Effect.gen(function* () {
        attempts++
        yield* Deferred.succeed(started, undefined)
        return yield* Effect.never
      }),
    )
    const run = ai
      .generate({ model, messages: [prompt("first")] })
      .pipe(
        Effect.provide(AI.layer),
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(NorthConversation.Current, session),
      )
    const fiber = yield* run.pipe(Effect.forkChild)
    yield* Deferred.await(started)
    yield* run.pipe(Effect.flip)
    yield* Fiber.interrupt(fiber)
    yield* run.pipe(Effect.flip)
    expect(attempts).toBe(1)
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
