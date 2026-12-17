import { expect } from "bun:test"
import path from "node:path"
import { Effect, Fiber, Schema } from "effect"
import { AI, ai } from "@opencode/ai/effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { BlobStore } from "@opencode/core/blob-store"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Installation } from "@opencode/core/diligence/installation"
import { Integration } from "@opencode/core/integration"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { organizationPolicy } from "../fixture/policy"
import { tempLocationLayer } from "../fixture/location"
import { promptLocationNode } from "../fixture/prompt-location"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"

// Synthetic providers only. Each scenario is one cold Core process on a desktop installation profile.
const file = process.env.OPENDILIGENCE_INSTALLATION!
const scenario = process.env.SCENARIO!
const base = "https://north.example/deployment/api"
const lists = {
  north: base + "/v2/models",
  openai: "https://api.openai.com/v1/models",
  anthropic: "https://api.anthropic.com/v1/models",
  opencode: "https://opencode.ai/inference/v1/models",
}
const responses = "https://api.openai.com/v1/responses"
const free = "seaglass-alpha-free"
const sent: Request[] = []
// How every model list answers, and how the next inference request is answered.
let discovery: "ok" | "503" | "404" | "403" | "null" | "data-null" | "reset" | "empty" =
  scenario.endsWith("restart") || scenario.endsWith("outage") ? "503" : "ok"
let reply: "ready" | "blank" | "partial" | "tool" | "envelope" | "notice" | "429" | "503" | "redirect" = "ready"
let listed = ["gpt-5.5", "gpt-5.4"]
let held: Promise<void> | undefined

const sse = (...frames: object[]) =>
  new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })

function models(url: string, token: string | null) {
  if (token === "Bearer denied" || discovery === "403") return new Response(null, { status: 403 })
  if (discovery === "reset") throw new TypeError("Connection reset")
  if (discovery === "503" || discovery === "404") return new Response(null, { status: Number(discovery) })
  if (discovery === "null") return Response.json(null)
  if (discovery === "data-null") return Response.json({ data: null })
  if (token === "Bearer empty" || discovery === "empty") return Response.json({ data: [], next_token: null })
  if (url !== lists.north) return Response.json({ data: listed.map((id) => ({ id })) })
  const provider = { instance: "Local", name: "single_container" }
  return Response.json({
    data: [
      // After a restart the list also names the model that was saved by hand.
      { id: "record", name: scenario.endsWith("restart") ? "Team/Trial:V2" : "chat", display_name: "Chat", provider },
      { id: "second", name: "second-chat", display_name: "Second", provider },
    ],
  })
}

function northChat() {
  const message = (content: unknown, finish_reason = "COMPLETE", extra?: object) =>
    Response.json({ conversation_id: "ignored", finish_reason, messages: [{ role: "assistant", content }], ...extra })
  if (reply === "blank") return message("  ")
  if (reply === "partial") return message("Rea", "MAX_TOKENS")
  if (reply === "envelope") return message("Sorry", "COMPLETE", { error: { error_code: "model_error" } })
  if (reply === "notice") return message([{ type: "image_url", image_url: { url: "https://example.invalid/omitted" } }])
  if (reply === "tool")
    return Response.json({
      conversation_id: "ignored",
      finish_reason: "TOOL_CALL",
      messages: [
        {
          role: "assistant",
          tool_calls: [{ tool_call_id: "call-1", state: "pending", function: { name: "read", arguments: "{}" } }],
        },
      ],
    })
  return message("Ready")
}

function openaiResponse() {
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" }
  const text = reply === "blank" ? " " : reply === "partial" ? "Rea" : "Ready"
  return sse(
    { type: "response.created", response: { id: "resp_1" } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: { ...item, content: [{ type: "output_text", text }] } },
    reply === "partial"
      ? {
          type: "response.incomplete",
          response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
        }
      : { type: "response.completed", response: { id: "resp_1", status: "completed" } },
  )
}

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      LayerNodePlatform.httpClient,
      Bus.node,
      BlobStore.node,
      Database.node,
      Model.node,
      ModelResolver.node,
      Integration.node,
      Plugin.node,
      PluginSupervisor.node,
      Credential.node,
      Session.node,
      Location.node,
      KV.node,
    ]),
    [
      Database.node.replace(Database.configured({ path: "shared.db" })),
      Global.node.replace(Global.layerWith({ data: path.dirname(file) })),
      Config.node.replace(
        Config.testLayer(
          scenario === "manual-denied"
            ? [
                organizationPolicy([
                  { action: "provider.use", resource: "openai", effect: "deny" },
                  { action: "provider.use", resource: "cohere-north", effect: "deny" },
                ]),
              ]
            : [],
        ),
      ),
      Location.node.replace(tempLocationLayer),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      LayerNodePlatform.httpFetch.replace(
        LayerNodePlatform.fetchLayer(async (input, init) => {
          const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
          sent.push(req)
          const token = req.headers.get("authorization")
          if (req.url === base + "/v1/users/me")
            return Response.json({
              first_name: "Test",
              last_name: "User",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
              id: token === "Bearer other-token" ? "other" : "original",
            })
          if (Object.values(lists).includes(req.url)) return models(req.url, token)
          if (req.method !== "POST") return new Response(null, { status: 404 })
          await held
          if (reply === "429" || reply === "503")
            return Response.json({ is_retryable: true, error: { message: "busy" } }, { status: Number(reply) })
          if (reply === "redirect") return Response.redirect("https://elsewhere.example/v1/chat", 307)
          if (req.url === base + "/v1/chat") return northChat()
          if (req.url === responses) return openaiResponse()
          return new Response(null, { status: 400 })
        }),
      ),
    ],
  ),
)

it.live("manual model IDs: " + scenario, () =>
  Effect.gen(function* () {
    const available = yield* Model.Service
    const integrations = yield* Integration.Service
    const resolver = yield* ModelResolver.Service
    const credentials = yield* Credential.Service
    yield* Plugin.awaitActivation
    const north = Integration.ID.make("cohere-north")
    const openai = Integration.ID.make("openai")
    const connect = (id: string, key = "fixture-key", answer?: Record<string, string | boolean>, model?: string) =>
      integrations.connection.key({
        integrationID: Integration.ID.make(id),
        key,
        answer,
        ...(model === undefined ? {} : { model }),
      })
    // With a key this is Connect before anything is stored. Without one it is Settings on the saved connection.
    const test = (id: string, modelID: string, key?: string, answer?: Record<string, string | boolean>) =>
      integrations.testModel({
        integrationID: Integration.ID.make(id),
        modelID,
        ...(key === undefined ? {} : { key, answer }),
      })
    const inference = () => sent.filter((r) => r.method === "POST")
    const manual = (id: Integration.ID) =>
      integrations.get(id).pipe(
        Effect.map((info) => (info?.metadata?.installation as { manualModels?: string[] } | undefined)?.manualModels),
      )
    const rows = (count: number) => eventually(available.available(), (xs) => xs.length === count)
    const unlocked = Effect.gen(function* () {
      expect(Installation.current()?.state).toBe("setup")
      expect(yield* credentials.all()).toHaveLength(0)
      expect(yield* available.available()).toHaveLength(0)
    })
    const failure = Effect.fnUntraced(function* <A>(effect: Effect.Effect<A, Integration.AuthorizationError>) {
      const result = yield* effect.pipe(Effect.result)
      expect(result._tag).toBe("Failure")
      if (result._tag !== "Failure") throw new Error("unreachable")
      expect(JSON.stringify(result.failure) + result.failure.message).not.toContain("fixture-key")
      return result.failure
    })
    const body = (request: Request) =>
      Effect.promise(() => request.clone().json()).pipe(
        Effect.map(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))),
      )
    const probe = (model: string) => ({
      stream: false,
      visibility: "hidden",
      model,
      tools: [],
      messages: [{ role: "user", content: "Reply OK" }],
      max_tokens: 16,
    })

    if (scenario === "manual-reinstalled") {
      // A fresh installation shares the database directory with the previous one and inherits nothing from it.
      expect(Installation.current()?.state).toBe("setup")
      expect(yield* available.available()).toHaveLength(0)
      expect(yield* integrations.connection.active(north)).toBeUndefined()
      expect(yield* manual(north)).toBeUndefined()
      yield* failure(test("cohere-north", "Team/Trial:V2"))
      expect(sent).toHaveLength(0)
      return
    }

    if (scenario === "manual-denied") {
      discovery = "503"
      for (const [id, answer] of [
        ["openai", undefined],
        ["cohere-north", { baseURL: base }],
      ] as const) {
        // A policy refusal is never presented as a list outage.
        const refused = yield* failure(connect(id, "fixture-key", answer))
        expect(refused.message).toContain("policy")
        expect(refused.cause).not.toBeInstanceOf(Integration.DiscoveryUnavailable)
        expect((yield* failure(test(id, id === "openai" ? "gpt-5.4" : "tuned", "fixture-key", answer))).message).toContain(
          "policy",
        )
      }
      expect(inference()).toHaveLength(0)
      yield* unlocked
      return
    }

    if (scenario === "manual-north") {
      const answer = { baseURL: base }
      // Controls. A refusal, a valid empty grant and a healthy list never open the manual path.
      for (const key of ["denied", "empty"]) {
        expect((yield* failure(connect("cohere-north", key, answer))).cause).not.toBeInstanceOf(
          Integration.DiscoveryUnavailable,
        )
        yield* failure(test("cohere-north", "chat", key, answer))
      }
      expect(yield* test("cohere-north", " chat ", "fixture-key", answer)).toEqual({ status: "listed" })
      expect((yield* failure(test("cohere-north", "tuned", "fixture-key", answer))).message).toMatch(/does not include/i)
      expect(inference()).toHaveLength(0)
      yield* unlocked

      // An unavailable list fails setup as before, but says so and names the provider and the destination.
      for (const mode of ["503", "404", "null", "data-null", "reset"] as const) {
        discovery = mode
        const outage = yield* failure(connect("cohere-north", "fixture-key", answer))
        expect(outage.cause).toBeInstanceOf(Integration.DiscoveryUnavailable)
        expect(outage.message).toContain("Cohere North")
        expect(outage.message).toContain(base)
        yield* failure(test("cohere-north", "   ", "fixture-key", answer))
      }
      expect(inference()).toHaveLength(0)
      yield* unlocked

      // One click sends one fixed request. Anything short of completed, nonblank text grants nothing.
      for (const mode of ["blank", "partial", "tool", "envelope", "notice", "429", "503", "redirect"] as const) {
        reply = mode
        const before = inference().length
        yield* failure(test("cohere-north", "tuned", "fixture-key", answer))
        expect(inference()).toHaveLength(before + 1)
        yield* failure(connect("cohere-north", "fixture-key", answer, "tuned"))
        expect(inference()).toHaveLength(before + 1)
        yield* unlocked
      }

      reply = "ready"
      let count = inference().length
      const verify = test("cohere-north", "  Team/Trial:V2  ", "fixture-key", {
        baseURL: "https://north.example/deployment",
      })
      expect(yield* verify).toEqual({ status: "verified" })
      expect(inference()).toHaveLength(++count)
      const first = inference().at(-1)!
      expect(first.url).toBe(base + "/v1/chat")
      expect(first.headers.get("authorization")).toBe("Bearer fixture-key")
      expect(yield* body(first)).toEqual(probe("Team/Trial:V2"))
      // A passed test saves nothing by itself, and only the tested ID on the tested account can finish setup.
      yield* unlocked
      yield* failure(connect("cohere-north", "fixture-key", answer, "other"))
      yield* failure(connect("cohere-north", "other-token", answer, "Team/Trial:V2"))
      yield* unlocked
      // A newer test replaces the earlier result, whatever its own outcome.
      reply = "blank"
      yield* failure(test("cohere-north", "second-try", "fixture-key", answer))
      expect(inference()).toHaveLength(++count)
      yield* failure(connect("cohere-north", "fixture-key", answer, "Team/Trial:V2"))
      yield* unlocked

      // A second click while one test is pending sends nothing.
      reply = "ready"
      const gate = Promise.withResolvers<void>()
      held = gate.promise
      const pending = yield* verify.pipe(Effect.forkChild({ startImmediately: true }))
      yield* eventually(
        Effect.sync(() => inference().length),
        (n) => n === count + 1,
      )
      expect((yield* failure(verify)).message).toMatch(/already running/i)
      yield* failure(connect("cohere-north", "fixture-key", answer, "Team/Trial:V2"))
      gate.resolve()
      held = undefined
      expect(yield* Fiber.join(pending)).toEqual({ status: "verified" })
      expect(inference()).toHaveLength(++count)

      yield* connect(
        "cohere-north",
        "fixture-key",
        { baseURL: "https://north.example/deployment///", authentication: "token" },
        "Team/Trial:V2",
      )
      const saved = Installation.current()!.connection!
      expect(saved.baseURL).toBe(base)
      expect(yield* credentials.all()).toMatchObject([
        { id: saved.credentialID, value: { key: "fixture-key", metadata: { baseURL: base } } },
      ])
      expect(yield* manual(north)).toEqual(["Team/Trial:V2"])
      expect(yield* rows(1)).toMatchObject([{ providerID: "cohere-north", id: "Team/Trial:V2", modelID: "Team/Trial:V2" }])
      expect(inference()).toHaveLength(count)

      // The exact ID reaches the guarded send for ordinary work.
      const route = Effect.fnUntraced(function* (id: string) {
        // A renewal reloads the provider, so its rows are briefly absent.
        const choice = (yield* eventually(available.available(), (xs) => xs.some((model) => model.id === id))).find(
          (model) => model.id === id,
        )!
        const resolved = yield* resolver.resolveModel(choice)
        yield* ai
          .generate({ model: resolved.model, http: { fetch: resolved.fetch }, prompt: "synthetic" })
          .pipe(Effect.provide(AI.layer))
        return yield* body(inference().at(-1)!)
      })
      expect(yield* route("Team/Trial:V2")).toMatchObject({ model: "Team/Trial:V2", stream: false })
      count++

      // Settings adds to the same connection: one test, then saved. A repeat costs nothing.
      expect(yield* test("cohere-north", " Second:Tuned ")).toEqual({ status: "saved" })
      expect(inference()).toHaveLength(++count)
      expect(yield* body(inference().at(-1)!)).toEqual(probe("Second:Tuned"))
      expect(yield* test("cohere-north", "Second:Tuned")).toEqual({ status: "saved" })
      expect(inference()).toHaveLength(count)
      expect(yield* manual(north)).toEqual(["Team/Trial:V2", "Second:Tuned"])
      expect((yield* rows(2)).map((model) => String(model.id))).toEqual(["Team/Trial:V2", "Second:Tuned"])
      // Case is part of the ID, and a failed test saves nothing.
      reply = "blank"
      yield* failure(test("cohere-north", "second:tuned"))
      expect(inference()).toHaveLength(++count)
      expect(yield* manual(north)).toEqual(["Team/Trial:V2", "Second:Tuned"])
      reply = "ready"
      yield* integrations.removeModel({ integrationID: north, modelID: "Second:Tuned" })
      expect(yield* manual(north)).toEqual(["Team/Trial:V2"])
      yield* rows(1)

      // Renewing the same login during the outage keeps the saved ID and sends no test.
      yield* connect("cohere-north", "renewed-token", { authentication: "token" })
      expect(yield* manual(north)).toEqual(["Team/Trial:V2"])
      expect(inference()).toHaveLength(count)
      expect(yield* route("Team/Trial:V2")).toMatchObject({ model: "Team/Trial:V2" })
      expect(inference().at(-1)!.headers.get("authorization")).toBe("Bearer renewed-token")
      count++

      // Signing out while a test is pending discards its result with the login.
      const late = Promise.withResolvers<void>()
      held = late.promise
      const stale = yield* test("cohere-north", "Late").pipe(Effect.forkChild({ startImmediately: true }))
      yield* eventually(
        Effect.sync(() => inference().length),
        (n) => n === count + 1,
      )
      yield* integrations.connection.remove(saved.credentialID)
      late.resolve()
      held = undefined
      expect((yield* Fiber.join(stale).pipe(Effect.result))._tag).toBe("Failure")
      expect(inference()).toHaveLength(++count)
      yield* rows(0)
      expect(yield* credentials.all()).toHaveLength(0)
      // The saved IDs left with the login. The same account can test and restore, another cannot.
      const restore = { authentication: "token" }
      expect((yield* failure(connect("cohere-north", "renewed-token", restore))).cause).toBeInstanceOf(
        Integration.DiscoveryUnavailable,
      )
      yield* failure(test("cohere-north", "Team/Trial:V2", "other-token", restore))
      expect(inference()).toHaveLength(count)
      expect(yield* test("cohere-north", "Team/Trial:V2", "renewed-token", restore)).toEqual({ status: "verified" })
      expect(inference()).toHaveLength(++count)
      yield* connect("cohere-north", "renewed-token", restore, "Team/Trial:V2")
      expect(yield* test("cohere-north", "Second:Tuned")).toEqual({ status: "saved" })
      expect(inference()).toHaveLength(++count)
      expect(yield* manual(north)).toEqual(["Team/Trial:V2", "Second:Tuned"])
      yield* rows(2)
      expect(
        sent.every((r) => ["/v1/users/me", "/v2/models", "/v1/chat"].some((suffix) => r.url === base + suffix)),
      ).toBe(true)
      for (const request of inference()) {
        const json = yield* body(request)
        for (const key of ["conversation", "conversation_id", "stateless", "agent", "file_ids"])
          expect(json).not.toHaveProperty(key)
      }
      return
    }

    if (scenario === "manual-north-restart") {
      // Saved IDs resume during the outage without a test.
      expect((yield* rows(2)).map((model) => String(model.id))).toEqual(["Team/Trial:V2", "Second:Tuned"])
      expect(inference()).toHaveLength(0)
      // A healthy list is authoritative: one row per model, and an ID it leaves out is gone.
      discovery = "ok"
      yield* connect("cohere-north", "renewed-again", { authentication: "token" })
      yield* eventually(manual(north), (ids) => ids?.length === 1)
      expect(yield* manual(north)).toEqual(["Team/Trial:V2"])
      const healthy = yield* eventually(available.available(), (xs) => xs.some((model) => model.id === "record"))
      expect(healthy.map((model) => [String(model.id), String(model.modelID)])).toEqual([
        ["record", "Team/Trial:V2"],
        ["second", "second-chat"],
      ])
      // Removing the manual entry leaves the discovered row.
      yield* integrations.removeModel({ integrationID: north, modelID: "Team/Trial:V2" })
      expect(yield* manual(north)).toEqual([])
      expect(yield* test("cohere-north", "Team/Trial:V2")).toEqual({ status: "listed" })
      yield* failure(test("cohere-north", "Second:Tuned"))
      expect((yield* available.available()).map((model) => String(model.id))).toEqual(["record", "second"])
      expect(inference()).toHaveLength(0)
      return
    }

    const send = (resolved: ModelResolver.Resolved) =>
      Effect.tryPromise(() =>
        resolved.fetch!(responses, {
          method: "POST",
          headers: { authorization: "Bearer fixture-key" },
          body: JSON.stringify({ model: resolved.model.id }),
        }),
      )

    if (scenario === "manual-keys") {
      // A readable list answers by itself, but only for a model this app can route: the picker would never show
      // the other.
      listed = ["gpt-5.5", "gpt-5.4", "ft:gpt-custom"]
      expect((yield* failure(test("openai", "ft:gpt-custom", "fixture-key"))).message).toMatch(/not a chat model/i)
      expect(yield* test("openai", "gpt-5.4", "fixture-key")).toEqual({ status: "listed" })
      expect(inference()).toHaveLength(0)
      listed = ["gpt-5.5", "gpt-5.4"]
      discovery = "503"
      const outage = yield* failure(connect("openai"))
      expect(outage.cause).toBeInstanceOf(Integration.DiscoveryUnavailable)
      expect(outage.message).toContain("OpenAI")
      expect(outage.message).toContain("https://api.openai.com/v1")
      // An ID is never a route, a price or a free-model opt-in.
      for (const [id, model] of [
        ["openai", "ft:gpt-custom"],
        ["openai", "https://elsewhere.example/v1/gpt-5.4"],
        ["opencode", free],
        ["opencode", "unknown-model"],
        ["opencode", "gemini-embedding-001"],
      ])
        yield* failure(test(id, model, "fixture-key"))
      expect(inference()).toHaveLength(0)
      yield* unlocked

      let count = 0
      const one = Effect.fnUntraced(function* (url: string) {
        expect(inference()).toHaveLength(++count)
        expect(inference().at(-1)!.url).toStartWith(url)
        return inference().at(-1)!
      })
      // The provider's own route and credential header, once, with nothing but the fixed message.
      reply = "429"
      yield* failure(test("opencode", free, "fixture-key", { allowFreeModels: true }))
      yield* one("https://opencode.ai/inference/")
      yield* failure(test("anthropic", "claude-sonnet-4-6", "fixture-key"))
      const claude = yield* one("https://api.anthropic.com/v1/messages?beta=true")
      expect(claude.headers.get("x-api-key")).toBe("fixture-key")
      expect(yield* body(claude)).toMatchObject({ model: "claude-sonnet-4-6" })
      for (const mode of ["blank", "partial", "503", "redirect"] as const) {
        reply = mode
        yield* failure(test("openai", "gpt-5.4", "fixture-key"))
        yield* one(responses)
        yield* failure(connect("openai", "fixture-key", undefined, "gpt-5.4"))
        expect(inference()).toHaveLength(count)
        yield* unlocked
      }

      reply = "ready"
      expect(yield* test("openai", " gpt-5.4 ", "fixture-key")).toEqual({ status: "verified" })
      const first = yield* one(responses)
      expect(first.headers.get("authorization")).toBe("Bearer fixture-key")
      const json = yield* body(first)
      expect(json.model).toBe("gpt-5.4")
      expect(JSON.stringify(json.input)).toContain("Reply OK")
      expect(json.tools ?? []).toEqual([])
      expect(json).not.toHaveProperty("instructions")
      expect(json).not.toHaveProperty("previous_response_id")
      yield* unlocked
      yield* failure(connect("openai", "fixture-key", undefined, "gpt-5.5"))
      yield* failure(connect("openai", "alternate", undefined, "gpt-5.4"))
      yield* unlocked

      yield* connect("openai", "fixture-key", undefined, "gpt-5.4")
      expect(Installation.current()?.state).toBe("locked")
      expect(yield* manual(openai)).toEqual(["gpt-5.4"])
      const choices = yield* eventually(available.available(), (xs) => xs.length > 0)
      expect(new Set(choices.map((model) => model.modelID ?? model.id))).toEqual(new Set([Model.ID.make("gpt-5.4")]))
      expect(inference()).toHaveLength(count)
      const resolved = yield* resolver.resolveModel(choices.find((model) => model.id === "gpt-5.4")!)
      yield* send(resolved)
      const routed = yield* one(responses)
      expect(yield* body(routed)).toEqual({ model: "gpt-5.4" })

      // Settings: one test per new ID, none for a repeat, and removal only touches the manual entry.
      expect(yield* test("openai", "gpt-5.5")).toEqual({ status: "saved" })
      yield* one(responses)
      expect(yield* test("openai", " gpt-5.5 ")).toEqual({ status: "saved" })
      yield* failure(test("openai", "ft:gpt-custom"))
      expect(inference()).toHaveLength(count)
      expect(yield* manual(openai)).toEqual(["gpt-5.4", "gpt-5.5"])
      const both = (xs: readonly Model.Info[]) => new Set(xs.map((model) => String(model.modelID ?? model.id)))
      yield* eventually(available.available(), (xs) => both(xs).size === 2)
      yield* integrations.removeModel({ integrationID: openai, modelID: "gpt-5.5" })
      yield* eventually(available.available(), (xs) => both(xs).size === 1)
      expect(yield* test("openai", "gpt-5.5")).toEqual({ status: "saved" })
      yield* one(responses)
      // An ID saved by hand is used where it is picked, never chosen for background work such as titles.
      expect(yield* test("openai", "gpt-5.6-luna")).toEqual({ status: "saved" })
      yield* one(responses)
      yield* eventually(available.available(), (xs) => both(xs).size === 3)
      expect(yield* available.small(Provider.ID.make("openai"))).toBeUndefined()
      yield* integrations.removeModel({ integrationID: openai, modelID: "gpt-5.6-luna" })
      yield* eventually(available.available(), (xs) => both(xs).size === 2)
      expect(sent.every((r) => r.method === "POST" || Object.values(lists).includes(r.url))).toBe(true)
      return
    }

    if (scenario === "manual-keys-restart") {
      const ids = (xs: readonly Model.Info[]) => new Set(xs.map((model) => String(model.modelID ?? model.id)))
      const resumed = yield* eventually(available.available(), (xs) => ids(xs).size === 2)
      expect(ids(resumed)).toEqual(new Set(["gpt-5.4", "gpt-5.5"]))
      expect(inference()).toHaveLength(0)
      const stale = yield* resolver.resolveModel(resumed.find((model) => model.id === "gpt-5.4")!)
      // The account list recovers without gpt-5.4. Its denial outlasts the earlier test.
      discovery = "ok"
      listed = ["gpt-5.5"]
      // Settings asks an unreadable list once more before anything is sent, so the recovered list already decides.
      expect((yield* failure(test("openai", "gpt-5.2"))).message).toMatch(/does not include/i)
      expect(inference()).toHaveLength(0)
      yield* connect("openai")
      yield* eventually(manual(openai), (saved) => saved?.length === 1)
      expect(yield* manual(openai)).toEqual(["gpt-5.5"])
      yield* eventually(available.available(), (xs) => xs.length > 0 && ids(xs).size === 1)
      expect((yield* send(stale).pipe(Effect.result))._tag).toBe("Failure")
      expect(inference()).toHaveLength(0)
      expect((yield* failure(test("openai", "gpt-5.4"))).message).toMatch(/does not include/i)
      expect(yield* test("openai", "gpt-5.5")).toEqual({ status: "listed" })
      expect(yield* manual(openai)).toEqual(["gpt-5.5"])
      expect(inference()).toHaveLength(0)
      return
    }

    if (scenario === "manual-keys-outage") {
      // A later outage does not bring back the ID the recovered list left out.
      const ids = (xs: readonly Model.Info[]) => new Set(xs.map((model) => String(model.modelID ?? model.id)))
      expect(ids(yield* eventually(available.available(), (xs) => xs.length > 0))).toEqual(new Set(["gpt-5.5"]))
      // The list answers again with an empty grant. That is binding: nothing is sent, and what was saved by hand
      // ends with it instead of returning at the next outage.
      discovery = "empty"
      yield* failure(test("openai", "gpt-5.4"))
      expect(inference()).toHaveLength(0)
      yield* eventually(manual(openai), (saved) => !saved?.length)
      yield* rows(0)
      return
    }

    if (scenario === "manual-north-refused") {
      discovery = "503"
      const answer = { baseURL: base }
      expect(yield* test("cohere-north", "Team/Trial:V2", "fixture-key", answer)).toEqual({ status: "verified" })
      yield* connect("cohere-north", "fixture-key", answer, "Team/Trial:V2")
      yield* rows(1)
      expect(inference()).toHaveLength(1)
      // The login is refused where the list was only unreadable before: the saved ID ends with the refusal.
      discovery = "403"
      yield* failure(test("cohere-north", "Second:Tuned"))
      expect(inference()).toHaveLength(1)
      yield* eventually(manual(north), (saved) => !saved?.length)
      yield* rows(0)
      return
    }
    throw new Error("Unknown scenario " + scenario)
  }),
)
