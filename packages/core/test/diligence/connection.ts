import { Bus } from "@opencode/core/bus"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionTitle } from "@opencode/core/session/title"
import { BlobStore } from "@opencode/core/blob-store"
import { AgentInstructions } from "@opencode/core/instructions/agent"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { Skill } from "@opencode/core/skill"
import { Agent } from "@opencode/core/agent"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { SessionContext } from "@opencode/core/session/context"
import { afterAll, expect, spyOn } from "bun:test"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import path from "node:path"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { Document, Info } from "@opencode/schema/config"
import { AI, ai, Media, Message, ToolDefinition } from "@opencode/ai/effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { App } from "@opencode/core/app"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { NorthTools } from "@opencode/core/diligence/north-tools"
import { Installation } from "@opencode/core/diligence/installation"
import { ModelChoices } from "@opencode/core/diligence/model-choices"
import { ManualModels } from "@opencode/core/diligence/manual-models"
import { Diligence } from "@opencode/core/diligence/scope"
import { DiligenceSend } from "@opencode/core/diligence/send"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelsDev } from "@opencode/core/models-dev"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { Rpc } from "@opencode/core/rpc"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionStore } from "@opencode/core/session/store"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { organizationPolicy } from "../fixture/policy"
import { tempLocationLayer } from "../fixture/location"
import { pdfOf } from "../fixture/pdf"
import { promptLocationNode } from "../fixture/prompt-location"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"

const file = process.env.OPENDILIGENCE_INSTALLATION!
const scenario = process.env.SCENARIO!
const crashing = scenario === "north-crash" || scenario === "north-pause-crash"
const helperTools = ["calculator", "deal_changes", "financial_model", "glob", "grep", "read", "skill"]
const stateful =
  crashing || ["north-tools", "north-sessions", "north-restored", "north-recovered", "north-parked"].includes(scenario)
const recovering = scenario === "north-recovered"
const coldDiscovery = recovering
  ? { arrived: Promise.withResolvers<void>(), response: Promise.withResolvers<void>() }
  : undefined
const sent: Request[] = []
/** The models the user entered, among all of those on offer. */
const typed = (models: readonly Model.Info[]) => models.filter((model) => model.experimental?.manual)
// The stand-in below answers every address, so a request to the wrong service would otherwise pass unnoticed.
// Sign-in may go anywhere; outside setup, a scenario may reach only its own provider.
const provider: Record<string, string[]> = Object.fromEntries(
  Object.entries({
    "https://north.example": [
      "north",
      "north-manual",
      "north-split",
      "north-tools",
      "north-sessions",
      "north-restored",
      "north-crash",
      "north-recovered",
      "north-pause-crash",
      "north-parked",
      "north-renewal",
      "north-renewal-split",
      "north-renewal-split-restart",
      "north-renewal-restart",
      "incomplete-north",
    ],
    "https://api.anthropic.com": [
      "anthropic",
      "anthropic-manual",
      "anthropic-restart",
      "anthropic-denied",
      "anthropic-rotation",
    ],
    "https://api.openai.com": ["chatgpt", "chatgpt-manual", "key-manual", "setup", "repair"],
    "https://company.example": [
      "cohere",
      "copilot",
      "custom",
      "custom-restart",
      "deepseek",
      "deepseek-restart",
      "google",
      "mixed-routes",
    ],
    "https://zenmux.ai": ["zenmux"],
    "https://opencode.ai": ["free-only", "unknown-price", "off", "opt-in", "go", "go-free-only", "go-routes"],
  }).flatMap(([origin, scenarios]) => scenarios.map((name) => [name, [origin]])),
)
const afterSignIn: string[] = []
const strays = () => afterSignIn.filter((url) => !provider[scenario].includes(new URL(url).origin))
afterAll(() => {
  expect(provider[scenario], "add this scenario's provider origins").toBeArray()
  expect(strays()).toEqual([])
})
let entitlement: string[] | undefined
let restoring = false
let loseReceipt = false
// North's model list in the manual ID scenario, and whether its next test reply is blank.
let northList: "empty" | "expired" | "outage" | "recovered" | "listed" | "refused" = "outage"
let blankReply = false
// Tokens North accepts in the renewal scenarios. Everything else has expired.
const accepted = scenario.startsWith("north-renewal") ? new Set<string>() : undefined
const toolError = {
  error_code: "INVALID_FUNCTION_TOOL",
  message: "Missing parameter type",
  request_id: "tool-123",
  details: {
    field_errors: [{ field: "tools[0].function.parameters", message: "Expected an object", code: "object_type" }],
    input: "private document",
  },
}
let echo = false
let truncated = false
// A key's model list in the entered ID scenarios: names only an ID the catalog lacks, is out, or refuses.
let keyList: "empty" | "expired" | "mixed" | "unbundled" | "outage" | "refused" | undefined = [
  "anthropic-manual",
  "anthropic-restart",
].includes(scenario)
  ? "outage"
  : undefined
const stream = (events: readonly { type: string; [key: string]: unknown }[]) =>
  new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
const anthropicReply = (text: string) =>
  stream([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], usage: {} } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: truncated ? "max_tokens" : "end_turn" },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ])
let onReply: ((body?: NorthRequest) => Promise<void> | void) | undefined
const split = scenario.startsWith("north-renewal-split")
const portal = split ? "https://portal.example/company/start" : "https://portal.example/tenant"
const base = "https://north.example" + (split ? "/gateway" : scenario === "north-split" ? "" : "/deployment/api")
const gateway = "https://company.example/tenant/v1"
const copilot = "https://company.example/tenant/copilot"
const cohere = "https://company.example/tenant/v2"
const command = "command-a-plus-05-2026"
const zenmux = "https://zenmux.ai/api/v1"
const goRoot = "https://opencode.ai/inference/go"
const goRoutes = {
  "claude-haiku-5-5": "/anthropic/v1/messages",
  "gemini-4-argon": "/google/v1beta/interactions",
  "glm-5.4": "/openai/v1/chat/completions",
}
const mini = "minimax/minimax-m3.1-flash"
const glm = "z-ai/glm-5.1"
const google = "https://company.example/tenant/v1beta"
const gemini = "gemini-2.5-flash-lite"
const list = "https://api.openai.com/v1/models"
const url = "https://api.openai.com/v1/responses"
const zen = "https://opencode.ai/inference/v1/models"
const free = "seaglass-alpha-free"
const go = goRoot + "/openai/v1"
// The account's list also names Zen's free model, which Go does not serve.
const goFree = ["beam-contributor", "subq-savant-1.4-free"]
const goListed =
  scenario === "go-routes" ? Object.keys(goRoutes) : [...goFree, ...(scenario === "go" ? ["glm-5.4"] : [])].sort()
// A supported OpenCode route with no published price, isolated from the production catalog.
const unpriced = {
  id: "unpriced",
  name: "Unpriced",
  type: "chat",
  release_date: "2026-01-01",
  modalities: { input: ["text"], output: ["text"] },
  capabilities: { tools: { supported: true }, reasoning: { supported: false }, temperature: true },
  api: {
    responses: {
      base_url: "https://opencode.ai/inference/openai/v1",
      sdk: { opencodeai: "@opencode/ai/providers/openai/responses" },
    },
  },
}
// Most models on this provider require the AI SDK, but one has a native route of its own.
const sdk = {
  ...unpriced,
  id: "sdk",
  api: { responses: { base_url: "https://mixed.example", sdk: { aisdk: "fixture-ai-provider" } } },
}
const decision = {
  ...unpriced,
  id: "decision",
  type: "decision",
  modalities: { input: ["text"], output: ["decision"] },
  api: { systemone: { base_url: gateway, sdk: { opencodeai: "@opencode/ai/providers/typesafe-ai/decisions" } } },
}
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      LayerNodePlatform.httpClient,
      Bus.node,
      BlobStore.node,
      Database.node,
      Agent.node,
      Provider.node,
      Model.node,
      ModelResolver.node,
      Integration.node,
      Rpc.node,
      Plugin.node,
      PluginSupervisor.node,
      Credential.node,
      Session.node,
      SessionInbox.node,
      SessionRestart.node,
      SessionStore.node,
      SessionTitle.node,
      Project.node,
      SessionRunnerModel.node,
      SessionContext.node,
      Location.node,
      KV.node,
    ]),
    [
      App.node.replace(App.configured({ channel: "latest" })),
      ...(scenario === "unknown-price" || scenario === "mixed-routes"
        ? [
            ModelsDev.node.replace(
              Layer.effect(
                ModelsDev.Service,
                Effect.gen(function* () {
                  const data = yield* ModelsDev.decodeSnapshot(
                    JSON.stringify({
                      opencode: { id: "opencode", name: "OpenCode", env: ["OPENCODE_API_KEY"], models: { unpriced } },
                      unsupported: { id: "unsupported", name: "SDK", env: ["SDK_KEY"], models: { sdk } },
                      decisions: { id: "decisions", name: "Decisions", env: ["DECISION_KEY"], models: { decision } },
                      mixed: {
                        id: "mixed",
                        name: "Mixed",
                        env: ["MIXED_KEY"],
                        models: { sdk, another: { ...sdk, id: "another" }, unpriced },
                      },
                    }),
                  ).pipe(Effect.orDie)
                  return ModelsDev.Service.of({ get: () => Effect.succeed(data), refresh: () => Effect.void })
                }),
              ),
            ),
          ]
        : []),
      Database.node.replace(Database.configured({ path: "shared.db" })),
      Global.node.replace(Global.layerWith({ data: path.dirname(file) })),
      Config.node.replace(
        Config.testLayer(
          scenario === "free-only"
            ? [
                organizationPolicy([
                  { action: "provider.use", resource: "openai", effect: "deny" },
                  { action: "integration.use", resource: "anthropic", effect: "deny" },
                  { action: "provider.use", resource: "cohere-north", effect: "deny" },
                ]),
              ]
            : stateful
              ? // The last step of a limited agent runs without tool definitions.
                [
                  new Document({
                    type: "document",
                    info: Schema.decodeUnknownSync(Info)({ agents: { capped: { steps: 2 } } }),
                  }),
                ]
              : scenario === "off" || scenario === "opt-in"
                ? [
                    new Document({
                      type: "document",
                      path: ModelChoices.file(Global.Path.config),
                      info: Schema.decodeUnknownSync(Info)({
                        agents: { general: { model: "opencode/" + free }, title: { model: "opencode/" + free } },
                      }),
                    }),
                    // An administrator's OpenCode config can't pick one.
                    new Document({
                      type: "document",
                      path: AbsolutePath.make("/etc/opencode/opencode.json"),
                      info: Schema.decodeUnknownSync(Info)({
                        agents: { general: { model: "opencode/gpt-5.4" }, explore: { model: "opencode/" + free } },
                      }),
                    }),
                  ]
                : [],
        ),
      ),
      ...(stateful || scenario === "anthropic-rotation"
        ? [
            Bus.node.replace(Bus.configured({ persist: true })),
            Location.node.replace(
              Location.boundNode({ directory: AbsolutePath.make(path.join(path.dirname(file), "Atlas")) }),
            ),
          ]
        : [
            Location.node.replace(tempLocationLayer),
            LocationServiceMap.node.replace(promptLocationNode),
            SessionExecution.node.replace(SessionExecution.noopLayer),
          ]),
      LayerNodePlatform.httpFetch.replace(
        LayerNodePlatform.fetchLayer(async (input, init) => {
          const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
          sent.push(req)
          if (Installation.current()?.state !== "setup") afterSignIn.push(req.url)
          if (coldDiscovery && req.url === base + "/v2/models") {
            coldDiscovery.arrived.resolve()
            await coldDiscovery.response.promise
          }
          if (loseReceipt && (req.url === list || req.url === base + "/v2/models")) {
            await Bun.write(file, "{}")
            return new Response(null, { status: 403 })
          }
          if (req.url === base + "/v1/chat" && stateful) return chat(req, init)
          if (req.url === base + "/v1/conversations/default-chat")
            return Response.json({ id: "default-chat", agent_id: "default-agent", messages: [] })
          if (req.url === base + "/v1/agents/default-agent")
            return Response.json({ id: "default-agent", tools: [...defaults, prices, web] })
          if (accepted && !accepted.has(req.headers.get("authorization") ?? ""))
            return new Response(null, { status: 401 })
          if (req.url.startsWith(base + "/v1/files") && (stateful || accepted)) {
            if (req.headers.get("authorization") === "Bearer scan-renewed")
              return Response.json(
                { error_code: "FILE_REJECTED", message: "Rejected scan-renewed" },
                { status: 403, headers: { "x-request-id": "file-request" } },
              )
            const file = req.method === "POST" && (await req.clone().formData()).get("file")
            uploads.push(file instanceof Blob ? (await file.text()).slice(0, 5) : req.method)
            const id = file instanceof Blob ? "file-" + files.push(file) : req.url.split("/").at(-1)
            return Response.json(req.method === "DELETE" ? { id, deleted: true } : { id, status: "processed" })
          }
          if (req.method === "POST") await onReply?.()
          if (req.headers.get("authorization") === "Bearer invalid" || req.headers.get("x-api-key") === "invalid")
            return new Response(null, { status: 401 })
          if (req.url === gateway + "/models" && entitlement)
            return Response.json({ data: entitlement.map((id) => ({ id })) })
          if (req.url === gateway + "/models")
            return Response.json({ data: [{ id: "deepseek-v4-pro" }, { id: "my-chat" }] })
          if (req.url === copilot + "/models")
            return Response.json({ data: [{ id: "claude-sonnet-4.6" }, { id: "gpt-6-luna" }] })
          if (req.url === zenmux + "/models") return Response.json({ data: [{ id: mini }, { id: glm }] })
          if (req.url === cohere + "/models")
            return Response.json({ models: [{ name: "embed", endpoints: ["embed"] }], next_page_token: "more+1" })
          if (req.url === cohere + "/models?page_token=more%2B1")
            return Response.json({ models: [{ name: command, endpoints: ["chat"] }] })
          if (req.url === cohere + "/chat")
            return stream([
              { type: "message-start" },
              { type: "content-delta", index: 0, delta: { message: { content: { text: "OK" } } } },
              { type: "content-end", index: 0 },
              { type: "message-end", delta: { finish_reason: "COMPLETE" } },
            ])
          if (req.url === google + "/models") return Response.json({ models: [{ name: "models/" + gemini }] })
          if (req.url.startsWith(google + "/models/")) {
            const part = (text: string, end: object = {}) =>
              "data: " +
              JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, ...end }] }) +
              "\n\n"
            const body =
              sent.filter((entry) => entry.url === req.url).length === 1
                ? part("O") + part("", { finishReason: "CONTINUATION", continuationToken: "checkpoint" })
                : part("K", { finishReason: "STOP" })
            return new Response(body, {
              headers: { "content-type": "text/event-stream" },
            })
          }
          if (req.url === base + "/v1/signin") {
            const { email, password } = JSON.parse(await req.text())
            if (password !== " synthetic password ") return Response.json({ message: password }, { status: 401 })
            return Response.json({ token: email === "user@example.test" ? "rotated-token" : "other-token" })
          }
          if (req.url === base + "/v1/users/me")
            return Response.json({
              first_name: "Test",
              last_name: "User",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
              id: req.headers.get("authorization") === "Bearer other-token" ? "other" : "original",
            })
          if (req.url === zen && keyList === "outage" && scenario === "opt-in")
            return new Response(null, { status: 503 })
          if (
            keyList === "outage" &&
            (req.url === url || req.url === "https://opencode.ai/inference/openai/v1/responses")
          )
            return stream([
              { type: "response.output_item.added", item: { type: "message", id: "result" } },
              { type: "response.output_text.delta", item_id: "result", delta: "OK" },
              { type: "response.output_item.done", item: { type: "message", id: "result" } },
              { type: "response.completed", response: { id: "reply" } },
            ])
          if (req.url === go + "/models") return Response.json({ data: [...goListed, free].map((id) => ({ id })) })
          if (req.url === zen && entitlement) return Response.json({ data: entitlement.map((id) => ({ id })) })
          if (req.url === url && keyList === "empty")
            return Response.json({ error: { message: "Bad key: fixture-key" } }, { status: 401 })
          if (req.url === url && keyList === "refused") return new Response(null, { status: 403 })
          if (req.url === list && keyList === "expired") return new Response(null, { status: 401 })
          if (req.url === list && keyList === "empty") return Response.json({ data: [] })
          if (req.url === list && keyList === "mixed")
            return Response.json({
              data: ["gpt-unbundled", "gpt-5.4", "gpt-6-luna", "text-embedding-3-small"].map((id) => ({ id })),
            })
          if (req.url === list && keyList === "unbundled") return Response.json({ data: [{ id: "gpt-unbundled" }] })
          if ((req.url === list || req.url === "https://api.anthropic.com/v1/models") && keyList === "refused")
            return new Response(null, { status: 403 })
          if ((req.url === list || req.url === "https://api.anthropic.com/v1/models") && keyList === "outage")
            return new Response(null, { status: 503 })
          if (req.url.startsWith("https://api.anthropic.com/v1/messages") && scenario.startsWith("anthropic-"))
            return anthropicReply(blankReply ? " " : req.headers.get("x-api-key") === "third" ? "New reply" : "OK")
          if (req.url === list && scenario.startsWith("chatgpt"))
            return Response.json({
              models: entitlement?.map((slug) => ({ slug, visibility: "list", supported_in_api: true })),
            })
          if (req.url === list && restoring) return Response.json({ data: [{ id: "gpt-5.4" }] })
          if (req.url === list) return Response.json({ data: [{ id: "gpt-5.5" }, { id: "gpt-5.4" }] })
          if (req.url === zen)
            return Response.json({ data: [{ id: free }, { id: "gpt-5.4" }, { id: "mistral-large-4" }] })
          if (req.url === "https://api.anthropic.com/v1/models")
            return Response.json({ data: [{ id: "claude-sonnet-4-6" }] })
          if (req.method === "POST" && req.url !== url && req.url !== base + "/v1/chat")
            return new Response(null, { status: 400 })
          if (req.url === base + "/v2/models" && req.headers.get("authorization") === "Bearer policy-test")
            return new Response(null, { status: 503 })
          if (req.url === base + "/v2/models" && northList === "expired") return new Response(null, { status: 401 })
          if (req.url === base + "/v2/models" && northList === "empty") return Response.json({ data: [] })
          if (req.url === base + "/v2/models" && northList === "recovered")
            return Response.json({
              data: ["Team/Trial:V2", "synthetic-model-id"].map((name, i) => ({
                id: "row-" + i,
                name,
                display_name: "Recovered " + i,
                provider: { instance: "Local", name: "single_container" },
              })),
            })
          if (req.url === base + "/v2/models" && scenario === "north-manual" && northList !== "listed")
            return northList === "refused" ? new Response(null, { status: 403 }) : Response.json(null)
          if (req.url === base + "/v1/chat" && req.headers.get("authorization") === "Bearer scan-renewed")
            return Response.json(
              {
                conversation_id: "hidden",
                messages: [{ role: "assistant", error: "Rejected scan-renewed after scan" }],
                error: {
                  error_code: "INVALID_FUNCTION_TOOL",
                  message: "Bad request for Bearer scan-renewed",
                  context: { field_errors: [{ field: "tools[0]", message: "Invalid scan-renewed" }] },
                },
              },
              { headers: { "x-request-id": "req-scan-renewed" } },
            )
          if (req.url === base + "/v1/chat" && echo)
            return Response.json({
              conversation_id: "hidden",
              messages: [{ role: "user", content: "Reply OK" }],
              finish_reason: "COMPLETE",
            })
          if (req.url === base + "/v1/chat" && blankReply)
            return Response.json({
              conversation_id: "hidden",
              messages: [{ role: "assistant", content: " " }],
              finish_reason: "COMPLETE",
            })
          if (req.url === base + "/v2/models" && req.headers.get("authorization") === "Bearer empty")
            return Response.json({ data: [], next_token: null })
          if (req.url === base + "/v2/models")
            return Response.json({
              data: [
                {
                  id: "record",
                  name: "chat",
                  display_name: "Chat",
                  context_length: stateful ? 64_000 : undefined,
                  created_at: 1000,
                  provider: { instance: "Local", name: "single_container" },
                },
                {
                  id: "second",
                  name: "second-chat",
                  display_name: "Second",
                  created_at: 1000,
                  provider: { instance: "Local", name: "single_container" },
                },
              ],
            })
          if (req.url === base + "/v1/chat")
            return Response.json({
              conversation_id: "hidden",
              messages: [{ content: "done" }],
            })
          if (req.headers.has("echo-error"))
            return Response.json({ error: { message: "Incorrect API key provided: fixture-key" } }, { status: 401 })
          if (req.headers.has("model-refused"))
            return Response.json({ error: { message: "fixture-key has no access to this model" } }, { status: 403 })
          if (req.headers.has("redirect-test")) return Response.redirect("https://elsewhere.example", 307)
          return Response.json({})
        }),
      ),
    ],
  ),
)

it.live("sidecar connection: " + scenario, () =>
  Effect.gen(function* () {
    const models = yield* Model.Service
    const integrations = yield* Integration.Service
    const resolver = yield* ModelResolver.Service
    const credentials = yield* Credential.Service
    const sessions = yield* Session.Service
    const runner = yield* SessionRunnerModel.Service
    const location = yield* Location.Service
    const kv = yield* KV.Service
    const blobs = yield* BlobStore.Service
    const bytes = BlobStore.Bytes.of(new TextEncoder().encode("prior attachment"))
    if (scenario === "setup") yield* blobs.stage(bytes)
    expect(yield* Effect.promise(() => Bun.file(blobs.path(bytes.hash)).exists())).toBe(
      scenario === "setup" || scenario === "repair",
    )
    if (!recovering) yield* Plugin.awaitActivation
    const openai = Integration.ID.make("openai")
    const connect = (id: string, key = "fixture-key", answer?: Record<string, string | boolean>) =>
      integrations.connection.key({ integrationID: Integration.ID.make(id), key, answer })
    if (stateful) {
      const projects = yield* Project.Service
      const bus = yield* Bus.Service
      const atlas = yield* projects.resolve(location.directory)
      if (scenario === "north-sessions" || scenario === "north-tools" || crashing) {
        yield* connect("cohere-north", "fixture-key", { baseURL: base })
        if (crashing)
          yield* projects.update({ projectID: atlas.id, selection: { files: ["a.txt", "b.txt"], folders: [] } })
      }
      // Count what Core's executor actually settled, never what a request repeats as history.
      const paths = new Map<string, string>()
      const executed = new Map<string, Record<string, number>>()
      const tool = Schema.decodeUnknownSync(
        Schema.Struct({
          sessionID: Schema.String,
          id: Schema.String,
          input: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      )
      yield* bus.listen((event) =>
        Effect.sync(() => {
          if (!["session.tool.called", "session.tool.success", "session.tool.failed"].includes(event.type)) return
          const call = tool(event.data)
          if (event.type === "session.tool.called")
            return void paths.set(call.sessionID + call.id, String(call.input?.path))
          const counts = executed.get(call.sessionID) ?? {}
          const file = paths.get(call.sessionID + call.id) ?? "unknown"
          executed.set(call.sessionID, { ...counts, [file]: (counts[file] ?? 0) + 1 })
        }),
      )
      const reads = (sessionID: Session.ID) => executed.get(sessionID) ?? {}
      const once = { "a.txt": 1, "b.txt": 1 }
      const user = (content: string) => ({ role: "user", content })
      const assistant = (content: string) => ({ role: "assistant", content })
      const pair = [
        { role: "assistant", calls: ["read-a", "read-b"] },
        { role: "tool", id: "read-a", content: expect.stringContaining("First selection") },
        { role: "tool", id: "read-b", content: expect.stringContaining("Second selection") },
      ]
      const results = "Results 1: First selection | 1: Second selection"
      // Send one prompt and return every request Core made before going idle again.
      const ask = Effect.fnUntraced(function* (sessionID: Session.ID, text: string) {
        const before = turns.length
        const prompt = yield* sessions.prompt({ sessionID, text, resume: false })
        yield* sessions.resume(sessionID)
        const made = turns.slice(before)
        expect(made.length).toBeGreaterThan(0)
        return { prompt, turn: made[0], made, last: window(made.at(-1)!) }
      })
      const reject = Effect.fnUntraced(function* (sessionID: Session.ID, text: string) {
        const before = turns.length
        const prompt = yield* sessions.prompt({ sessionID, text, resume: false })
        expect((yield* sessions.resume(sessionID).pipe(Effect.result))._tag).toBe("Failure")
        return { prompt, made: turns.slice(before) }
      })
      // Admit a native steer while the transport still holds the preceding reply.
      const steerNext = (sessionID: Session.ID, text: string) => {
        onReply = () => {
          onReply = undefined
          return Effect.runPromise(sessions.prompt({ sessionID, text, delivery: "steer" }).pipe(Effect.asVoid))
        }
      }
      // Hold the reply to the request that ends with this text until the test releases it.
      const hold = (text: string) => {
        const held = Promise.withResolvers<void>()
        const arrived = Promise.withResolvers<void>()
        onReply = async (body) => {
          const final = body?.messages.at(-1)
          if (text === "tool results" ? final?.role !== "tool" : plain(final?.content) !== text) return
          arrived.resolve()
          await held.promise
        }
        return { arrived: Effect.promise(() => arrived.promise), release: held.resolve }
      }
      const requests = (count: number) =>
        eventually(
          Effect.sync(() => turns.length),
          (n) => n >= count,
        )
      // A record the retired tracker could have left behind. Nothing reads or removes it.
      const legacy = { owner: "legacy", id: "north-legacy-thread", inputs: ["old"], calls: ["old"], pending: [] }

      if (coldDiscovery) {
        const restart = yield* SessionRestart.Service
        const id = Session.ID.make(String(yield* kv.get("atlas")))
        const stopped = Session.ID.make(String(yield* kv.get("stopped-review")))
        const failed = yield* Deferred.make<string>()
        yield* bus.subscribe(SessionEvent.Execution.Failed).pipe(
          Stream.filter((event) => event.data.sessionID === id),
          Stream.runForEach((event) => Deferred.succeed(failed, event.data.error.type)),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.promise(() => coldDiscovery.arrived.promise)
        yield* restart.resumeSuspendedSessions
        // Keep discovery outstanding while the restarted runner attempts to select the saved model.
        const early = yield* Deferred.await(failed).pipe(Effect.timeoutOption("2 seconds"))
        coldDiscovery.response.resolve()
        expect(early._tag, JSON.stringify(early)).toBe("None")
        yield* requests(2)
        yield* sessions.wait(id)
        yield* sessions.wait(stopped)
        // Core's ordinary restart path, as with a built-in provider on dev: the unanswered prompt
        // resumes behind the restart notice, then the parked item delivers.
        const resumed = [
          user("Atlas opening"),
          assistant("Answer to Atlas opening"),
          user("Read pair"),
          ...pair,
          assistant(results),
          user("Unanswered"),
          user(expect.stringContaining("The server restarted")),
        ]
        expect(window(turns[0])).toEqual(resumed)
        expect(window(turns[1])).toEqual([
          ...resumed,
          assistant(expect.stringContaining("Answer to The server restarted")),
          user("Queued before exit"),
        ])
        expect(turns).toHaveLength(2)
        expect((yield* sessions.get(id))?.outcome).toBe("succeeded")
        expect(sent.filter((req) => req.url === base + "/v2/models")).toHaveLength(1)
        expect((yield* sessions.get(stopped))?.outcome).toBe("interrupted")
        expect(yield* sessions.inbox(stopped)).toHaveLength(2)
        expect(yield* sessions.inbox(id)).toEqual([])
        const next = yield* ask(id, "After crash")
        expect(next.made).toHaveLength(1)
        expect(next.last.slice(-2)).toEqual([assistant("Answer to Queued before exit"), user("After crash")])
        // The reads settled before the crash recur as history only.
        expect(next.last.filter((m) => m.role === "tool")).toHaveLength(2)
        expect(reads(id)).toEqual({})
        expect(yield* kv.get("north.session." + id)).toEqual(legacy)

        const continued = (yield* ask(stopped, "Continue explicitly")).made.flatMap(window)
        expect(continued).toContainEqual(user("Continue explicitly"))
        expect(continued).toContainEqual(user("Steer before Stop"))
        expect(yield* sessions.inbox(stopped)).toEqual([])
        return
      }
      const choices = yield* eventually(models.available(), (xs) => xs.length === 2)
      const model = (yield* resolver.resolveModel(choices.find((m) => m.id === "record")!)).ref
      const second = (yield* resolver.resolveModel(choices.find((m) => m.id === "second")!)).ref
      if (crashing) {
        const stopped = yield* sessions.create({ location, model, title: "Stopped review" })
        yield* kv.set("stopped-review", stopped.id)
        const before = turns.length
        const blocked = hold("Stop before restart")
        yield* sessions.prompt({ sessionID: stopped.id, text: "Stop before restart" })
        yield* blocked.arrived
        yield* sessions.prompt({
          sessionID: stopped.id,
          text: "Steer before Stop",
          delivery: "steer",
          resume: scenario === "north-crash",
        })
        if (scenario === "north-crash") {
          // A normal synthetic admission leaves a durable wake while the reply is held.
          yield* sessions.synthetic({ sessionID: stopped.id, text: "Notice before Stop" })
        } else {
          expect(yield* sessions.interrupt(stopped.id, { resume: true })).toBeTrue()
          yield* sessions.wait(stopped.id)
          blocked.release()
          onReply = undefined
          expect(turns).toHaveLength(before + 1)
          expect(yield* sessions.inbox(stopped.id)).toHaveLength(1)
        }

        const chat = yield* sessions.create({ location, model, title: "Atlas" })
        yield* kv.set("atlas", chat.id)
        yield* kv.set("north.session." + chat.id, legacy)
        yield* ask(chat.id, "Atlas opening")
        const read = yield* ask(chat.id, "Read pair")
        expect(read.made).toHaveLength(2)
        expect(reads(chat.id)).toEqual(once)
        // Crash with one queued item immediately after Stop acknowledges the other
        // chat (automatic recovery) or this one (both stopped).
        const pending = hold("Unanswered")
        yield* sessions.prompt({ sessionID: chat.id, text: "Unanswered" })
        yield* pending.arrived
        yield* sessions.prompt({ sessionID: chat.id, text: "Queued before exit", delivery: "queue", resume: false })
        const target = scenario === "north-crash" ? stopped.id : chat.id
        expect(yield* sessions.interrupt(target, { resume: true })).toBeTrue()
        // The crash skips afterAll.
        expect(strays()).toEqual([])
        process.exit(78)
      }
      if (scenario === "north-parked") {
        const restart = yield* SessionRestart.Service
        const id = Session.ID.make(String(yield* kv.get("atlas")))
        yield* restart.resumeSuspendedSessions
        yield* sessions.wait(id)
        expect(turns).toHaveLength(0)
        const stopped = Session.ID.make(String(yield* kv.get("stopped-review")))
        expect((yield* sessions.get(stopped))?.outcome).toBe("interrupted")
        expect(yield* sessions.inbox(stopped)).toHaveLength(1)
        expect((yield* sessions.get(id))?.outcome).toBe("interrupted")
        expect(yield* sessions.context(id)).toContainEqual(
          expect.objectContaining({ type: "user", text: "Unanswered" }),
        )
        expect(yield* sessions.inbox(id)).toHaveLength(1)

        const resume = "Resume the review in read-only mode"
        yield* sessions.prompt({ sessionID: id, text: resume })
        yield* requests(2)
        yield* sessions.wait(id)
        expect(window(turns[0]).slice(-2)).toEqual([user("Unanswered"), user(resume)])
        expect(window(turns[1]).at(-1)).toEqual(user("Queued before exit"))
        expect(reads(id)).toEqual({})
      }
      if (scenario === "north-tools") {
        // Settings uses the same ordered definitions as Chat, including on a rejected first message.
        const rpc = yield* Rpc.Service
        const installation = Installation.current()!.id
        const configure = (input: Omit<typeof NorthTools.Settings.Type, "installation">, id = installation) =>
          rpc
            .call("opendiligence.north", "tools", { installation: id, ...input })
            .pipe(Effect.map(Schema.decodeUnknownSync(NorthTools.Snapshot)))
        const tools = (disabled?: typeof NorthTools.Disabled.Type) => configure(disabled ? { disabled } : {})
        const reset = { local: false, hosted: false, functions: [], north: [] }
        expect((yield* configure({ disabled: reset }, "other").pipe(Effect.result))._tag).toBe("Failure")
        expect(yield* tools()).toEqual({ disabled: reset, captured: false, modified: 0, tools: [] })
        yield* projects.update({
          projectID: atlas.id,
          selection: { files: [], folders: [], experimental: { web: true } },
        })
        yield* rpc.call("opendiligence.north", "integrations", { installation, enabled: true })
        const diagnostics = yield* sessions.create({ location, model, title: "Tools" })
        yield* tools({ ...reset, functions: ["automation_create"], north: ["my_drive"] })
        const rejected = (yield* reject(diagnostics.id, "Tool invalid")).made[0]
        const snapshot = yield* tools()
        expect(snapshot.captured).toBeTrue()
        expect(JSON.stringify(snapshot)).not.toMatch(/Tool invalid|private document|fixture-key/)
        expect(snapshot.tools.filter((tool) => tool.sent === undefined).map((tool) => tool.name)).toEqual([
          "automation_create",
          "my_drive",
        ])
        expect(
          snapshot.tools.filter((tool) => tool.sent !== undefined).map((tool) => JSON.parse(tool.definition)),
        ).toEqual(rejected.tools)
        expect(snapshot.tools.find((tool) => tool.sent === 0)).toMatchObject({
          group: "local",
          name: "automation_delete",
        })
        const transcript = yield* sessions.messages({ sessionID: diagnostics.id })
        expect(transcript.find((m) => m.type === "assistant" && m.error)).toMatchObject({
          error: { status: 400, message: JSON.stringify(toolError) },
        })
        const title = yield* SessionTitle.Service
        yield* title.generate(diagnostics.id)
        expect(turns.at(-1)?.tools).toEqual([])
        expect(yield* tools()).toEqual(snapshot)
        yield* tools(reset)
        const both = (yield* ask(diagnostics.id, "Reset")).turn.tools
        expect(both).toContainEqual(web)
        expect(snapshot.tools.map((tool) => JSON.parse(tool.definition))).toEqual(both)
        // Edit only the wire copy. The last submission and the next definition are distinct until another chat.
        const name = "read"
        const at = both.findIndex((tool) => tool.function?.name === name)
        const original = snapshot.tools[at].definition
        const edited = {
          type: "function",
          function: { name, description: "Try a smaller schema", parameters: { properties: {} } },
        }
        const definition = JSON.stringify(edited, null, 2)
        const pending = yield* configure({ edit: { name, definition } })
        expect(pending.modified).toBe(1)
        expect(pending.tools[at]).toMatchObject({ definition: original, override: definition })
        for (const edit of [
          { name, definition: "{" },
          { name, definition: JSON.stringify({ type: "function", function: { name: "skill" } }) },
          { name, definition: JSON.stringify({ ...edited, extra: "not allowed" }) },
          { name, definition: JSON.stringify({ type: "function", function: { name, parameters: [] } }) },
          { name: "my_drive", definition: JSON.stringify({ type: "function", function: { name: "my_drive" } }) },
        ])
          expect(yield* configure({ edit }).pipe(Effect.flip)).toMatchObject({ type: "invalid" })
        expect((yield* ask(diagnostics.id, "Edited")).turn.tools).toEqual(both.with(at, edited))
        const restored = yield* configure({ edit: { name } })
        expect(restored.modified).toBe(0)
        expect(restored.tools[at]).toMatchObject({ definition, original })
        expect(restored.tools[at].override).toBeUndefined()
        expect((yield* ask(diagnostics.id, "Restored")).turn.tools).toEqual(both)
        yield* tools({ ...reset, local: true })
        yield* configure({
          edit: { name, definition: JSON.stringify({ type: "function", function: { name, parameters: null } }) },
        })
        expect((yield* ask(diagnostics.id, "Hosted only")).turn.tools).toEqual([...defaults, prices])
        expect(yield* configure({ reset: true })).toMatchObject({ disabled: reset, modified: 0 })
        yield* tools({ ...reset, hosted: true })
        expect((yield* ask(diagnostics.id, "Local only")).turn.tools).toEqual(both.filter((tool) => tool.function))
        yield* tools({ ...reset, local: true, hosted: true })
        expect((yield* ask(diagnostics.id, "Neither")).turn.tools).toEqual([])
        const off = yield* tools()
        expect(off.tools).toHaveLength(both.length)
        expect(off.tools.every((tool) => tool.sent === undefined)).toBeTrue()

        // The page reader observes hosted exclusions but keeps the primary Chat snapshot intact.
        const resolved = yield* resolver.resolveModel(choices[0])
        const options = { limit: 2, headers: { Authorization: "private-value" }, label: "fixture-key" }
        const drive = { type: "north_tool", north_tool: { name: "my_drive", options } }
        const input = {
          model: resolved.model,
          http: { fetch: resolved.fetch },
          native: { northTools: [drive.north_tool] },
        }
        const media = Media.bytes(pdfOf(1), "application/pdf")
        yield* ai
          .generate({
            ...input,
            messages: [
              Message.user([
                { type: "text", text: "Scan" },
                { type: "media", media },
              ]),
            ],
          })
          .pipe(Effect.provide(AI.layer))
        expect(turns.at(-1)?.tools).toEqual([])
        expect(yield* tools()).toEqual(off)
        yield* tools(reset)
        yield* ai.generate({ ...input, prompt: "Credentials" }).pipe(Effect.provide(AI.layer))
        expect(turns.at(-1)?.tools).toEqual([drive])
        const [hosted] = (yield* tools()).tools
        expect(JSON.parse(hosted.definition)).toMatchObject({
          north_tool: { options: { limit: 2, headers: { Authorization: "[redacted]" }, label: "[redacted]" } },
        })
        expect(violations).toEqual([])
        return
      }
      if (scenario === "north-sessions") {
        const empty = yield* sessions.create({ location, model, title: "Empty" })
        yield* kv.set("empty", empty.id)
        const initial = (yield* ask(empty.id, "Empty opening")).turn
        expect(names(initial)).toEqual(withoutFiles)
        expect(initial.tools.slice(withoutFiles.length)).toEqual(defaults)
        checkTypes(initial)
        expect(parameters(initial, "automation_list").properties).toEqual({})
        const create = parameters(initial, "automation_create")
        const update = parameters(initial, "automation_update")
        expect(create.required?.toSorted()).toEqual(["action", "name", "trigger"])
        expect(update.required).toEqual(["id"])
        expect(create.properties).not.toHaveProperty("timeout")
        expect(update.properties.timeout).toMatchObject({ enum: [false] })
        expect(update.properties.expires).toMatchObject({
          type: ["string", "boolean"],
          anyOf: [{ type: "string" }, { type: "boolean", enum: [false] }],
        })
        for (const params of [create, update]) {
          expect(params.properties.action).toMatchObject({
            type: "object",
            required: ["type", "prompt"],
            properties: {
              type: { enum: ["prompt"] },
              prompt: { type: "string", minLength: 1 },
              to: {
                type: "object",
                anyOf: [
                  { required: ["session"], properties: { session: { pattern: "^ses" } }, additionalProperties: false },
                  {
                    required: ["subagent"],
                    properties: { subagent: { type: "string" }, model: { type: "string" } },
                    additionalProperties: false,
                  },
                ],
              },
            },
          })
          expect(JSON.stringify(params.properties.action)).not.toContain('"not":{}')
          expect(params.properties.trigger).toMatchObject({
            type: "object",
            anyOf: ["at", "every", "cron", "event"].map((type) => ({ properties: { type: { enum: [type] } } })),
          })
          expect(params.properties).toHaveProperty("expires")
          expect(params.properties.state).toMatchObject({
            type: ["object", "array", "string", "number", "boolean", "null"],
          })
          expect(JSON.stringify(params)).not.toMatch(/\bcode\b|\bshell\b/i)
        }
        expect(parameters(initial, "subagent").required?.toSorted()).toEqual(["agent", "description", "prompt"])
        expect(parameters(initial, "question").properties.questions).toMatchObject({
          type: "array",
          items: { type: "object", properties: { options: { type: "array" } } },
        })
        const check = yield* sessions.create({ location, model, title: "Arithmetic" })
        const beforeArithmetic = turns.length
        yield* ask(check.id, "Delegate arithmetic")
        const [arithmetic] = (yield* sessions.list({ parentID: check.id })).data
        yield* sessions.wait(arithmetic.id)
        yield* sessions.wait(check.id)
        const calculation = turns
          .slice(beforeArithmetic)
          .find((turn) => turn.messages.at(-1)?.tool_call_id === "private")
        expect(names(calculation!)).toEqual(["calculator", "read", "skill"])
        expect(parameters(calculation!, "calculator")).toMatchObject({
          properties: {
            code: { type: "string" },
            source: { type: ["string", "null"], anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
          },
          required: ["code"],
        })
        expect(window(calculation!).slice(-2)).toEqual([
          { role: "tool", id: "inline", content: "9" },
          { role: "tool", id: "private", content: expect.stringContaining("Choose inputs in Project Settings") },
        ])
        yield* projects.update({ projectID: atlas.id, selection: { files: ["a.txt"], folders: [] } })
        const lead = yield* sessions.create({ location, model, title: "Atlas A" })
        yield* kv.set("atlas", lead.id)
        yield* kv.set("north.session." + lead.id, legacy)
        yield* kv.set(JSON.stringify(["north.thread", base, legacy.id]), lead.id)
        const opening = yield* ask(lead.id, "Remember Atlas-17.")
        expect(opening.made).toHaveLength(1)
        expect(opening.turn.model).toBe("chat")
        expect(opening.turn.messages[0].role).toBe("system")
        expect(parameters(opening.turn, "read")).toMatchObject({
          properties: { path: { type: "string" } },
          required: ["path"],
        })
        checkTypes(opening.turn)
        const cell = { properties: { value: { type: ["number", "string", "boolean"] } } }
        expect(parameters(opening.turn, "financial_model")).toMatchObject({
          properties: {
            source: { type: "string" },
            changes: { type: ["array", "null"], anyOf: [{ items: cell }, { type: "null" }] },
            scenarios: { type: ["array", "null"], anyOf: [{ items: { items: cell } }, { type: "null" }] },
          },
          required: ["source"],
        })
        expect(names(opening.turn)).toContain("qa_select")
        expect(parameters(opening.turn, "qa_select").properties.columns).toMatchObject({
          properties: { question: { type: ["string", "null"] } },
        })
        expect(opening.last).toEqual([user("Remember Atlas-17.")])

        // The settings worker changes consent without a new login or a discovery refresh.
        const rpc = yield* Rpc.Service
        const installation = Installation.current()!.id
        const setExtras = (enabled: boolean, id = installation) =>
          rpc.call("opendiligence.north", "integrations", { installation: id, enabled })
        const settings = integrations
          .get(Integration.ID.make("cohere-north"))
          .pipe(Effect.map((info) => info?.metadata?.installation))
        expect(yield* settings).toMatchObject({ northIntegrations: false })
        expect((yield* setExtras(true, "other").pipe(Effect.result))._tag).toBe("Failure")
        expect(opening.turn.tools).not.toContainEqual(prices)
        expect(plain(opening.turn.messages[0].content)).toContain("Additional North integrations are off")
        yield* setExtras(true)
        expect(yield* settings).toMatchObject({ northIntegrations: true })
        const log = { file: "log.xlsx", sheet: "Requests", create: false }
        yield* Effect.promise(() =>
          Bun.write(path.join(location.directory, log.file), Bun.file(path.join(import.meta.dir, log.file))),
        )
        yield* projects.update({ projectID: atlas.id, selection: { files: ["a.txt", log.file], folders: [] } })
        const database = yield* Database.Service
        const scope = yield* Diligence.current(database.db, atlas.id, atlas.canonical)
        yield* Diligence.saveLog(kv, scope, log)
        const market = yield* sessions.create({ location, model, title: "Market" })
        const quote = yield* ask(market.id, "Use prices")
        expect(quote.made).toHaveLength(1)
        expect(quote.turn.tools).toContainEqual(prices)
        expect(names(quote.turn)).toContain("read")
        expect(names(quote.turn).filter((name) => name.startsWith("qa_"))).toEqual([
          "qa_inspect",
          "qa_propose",
          "qa_write",
        ])
        checkTypes(quote.turn)
        expect(parameters(quote.turn, "qa_inspect").properties.candidate).toMatchObject({ type: ["string", "null"] })
        expect(parameters(quote.turn, "qa_propose").properties.append).toMatchObject({
          type: ["array", "null"],
          anyOf: [{ items: { properties: { number: { type: ["integer", "string", "null"] } } } }, { type: "null" }],
        })
        expect(parameters(quote.turn, "qa_propose").required).toContain("inspection")
        expect(parameters(quote.turn, "qa_write").required).toEqual(["proposal"])
        expect(quote.turn.tools).not.toContainEqual(web)
        yield* setExtras(false)
        expect(yield* settings).toMatchObject({ northIntegrations: false })
        const later = yield* ask(market.id, "And now?")
        expect(later.turn.tools).not.toContainEqual(prices)
        expect(later.last).toEqual([
          user("Use prices"),
          { role: "assistant", calls: ["price-1"] },
          { role: "tool", id: "price-1", content: expect.stringContaining('"price":42') },
          assistant("Atlas trades at 42."),
          user("And now?"),
        ])
        expect(later.turn.messages.find((message) => message.tool_calls)?.tool_calls).toMatchObject([
          { tool_id: prices.north_tool.name, function: { name: "prices" } },
        ])
        expect(lookups).toEqual([{ messages: [user("Reply OK")], tools: [], stream: false, visibility: "hidden" }])
        yield* projects.update({ projectID: atlas.id, selection: { files: ["a.txt", "b.txt"], folders: [] } })

        yield* projects.update({
          projectID: atlas.id,
          selection: { files: ["a.txt", "b.txt"], folders: [], experimental: { web: true } },
        })
        const online = yield* ask(market.id, "Look online")
        expect(names(online.turn)).toContain("webfetch")
        expect(online.turn.tools).not.toContainEqual(web)
        expect(online.turn.tools).not.toContainEqual(prices)
        yield* setExtras(true)
        expect((yield* ask(market.id, "Both enabled")).turn.tools).toContainEqual(web)
        yield* setExtras(false)
        yield* projects.update({
          projectID: atlas.id,
          selection: { files: ["a.txt", "b.txt"], folders: [], experimental: { web: false } },
        })

        // Identical text is two inputs. Nothing deduplicates by content.
        const repeat = yield* sessions.create({ location, model, title: "Repeated" })
        yield* ask(repeat.id, "Same words")
        expect((yield* ask(repeat.id, "Same words")).last).toEqual([
          user("Same words"),
          assistant("Answer to Same words"),
          user("Same words"),
        ])

        // A later tool round in the same chat settles when North issues new call IDs.
        const rounds = yield* sessions.create({ location, model, title: "Rounds" })
        yield* ask(rounds.id, "Read pair")
        const again = yield* ask(rounds.id, "Read again")
        expect(again.made).toHaveLength(2)
        expect(again.last).toEqual([
          user("Read pair"),
          ...pair,
          assistant(results),
          user("Read again"),
          { role: "assistant", calls: ["read-a-2"] },
          { role: "tool", id: "read-a-2", content: expect.stringContaining("First selection") },
        ])
        expect(reads(rounds.id)).toEqual({ "a.txt": 2, "b.txt": 1 })
        // A new hidden conversation can reuse a call ID from the window. That is a new call: it runs once under
        // a fresh ID, and every later request pairs each call with exactly one result.
        const reused = yield* ask(rounds.id, "Reuse call")
        expect(reused.made).toHaveLength(2)
        expect(reads(rounds.id)).toEqual({ "a.txt": 3, "b.txt": 1 })
        const answered = reused.last.flatMap((message) => ("id" in message ? [message.id] : []))
        const reissued = answered.at(-1)!
        expect(new Set(answered).size).toBe(answered.length)
        expect(reused.last.slice(-3)).toEqual([
          user("Reuse call"),
          { role: "assistant", calls: [reissued] },
          { role: "tool", id: reissued, content: expect.stringContaining("First selection") },
        ])
        expect(reissued).not.toBe("read-a")
        expect((yield* ask(rounds.id, "After reuse")).made).toHaveLength(1)

        // A fork starts from the parent's prepared window. A rewind removes the turn it discards.
        const inherited = [user("Remember Atlas-17."), assistant("I will remember Atlas-17.")]
        const branch = yield* sessions.fork({ sessionID: lead.id })
        expect((yield* ask(branch.id, "Branch")).last).toEqual([...inherited, user("Branch")])
        const tail = yield* ask(branch.id, "Discard tail")
        yield* sessions.revert.stage({ sessionID: branch.id, messageID: tail.prompt.id, files: false })
        const kept = [...inherited, user("Branch"), assistant("Answer to Branch")]
        expect((yield* ask(branch.id, "Replace tail")).last).toEqual([...kept, user("Replace tail")])
        yield* sessions.switchModel({ sessionID: branch.id, model: second })
        const switched = yield* ask(branch.id, "Model switch")
        expect(switched.turn.model).toBe("second-chat")
        expect(switched.last).toEqual([
          ...kept,
          user("Replace tail"),
          assistant("Answer to Replace tail"),
          user("Model switch"),
        ])
        yield* kv.set("branch", branch.id)

        // A denied file is a settled error from Core. Both results return under their call IDs.
        const other = yield* sessions.create({
          location,
          model,
          title: "Atlas B",
          permissions: [
            { action: "read", resource: "b.txt", effect: "deny" },
            { action: "skill", resource: "diligence", effect: "deny" },
          ],
        })
        const denied = yield* ask(other.id, "Read pair")
        expect(denied.made).toHaveLength(2)
        // The app's own rules apply whatever skills are allowed.
        expect(JSON.stringify(denied.turn)).toContain("# Deal diligence")
        expect(denied.last).toEqual([
          user("Read pair"),
          pair[0],
          pair[1],
          { role: "tool", id: "read-b", content: expect.not.stringContaining("Second selection") },
        ])
        expect(reads(other.id)).toEqual(once)

        // A reviewer gets only its own input. Its report reaches the parent as one synthetic input.
        for (const [agent, name] of [
          ["general", "General"],
          ["explore", "Research"],
        ] as const) {
          const parent = yield* sessions.create({ location, model, title: "Reviewed" })
          yield* sessions.skill({ sessionID: parent.id, skill: Skill.ID.make("diligence"), resume: false })
          checkDiligence((yield* ask(parent.id, "Parent opening")).turn, "Analyze")
          const child = yield* sessions.create({ parentID: parent.id, model, agent: Agent.ID.make(agent) })
          const review = yield* ask(child.id, "Read pair")
          expect(names(review.made[0])).toEqual(helperTools)
          expect(review.last).toEqual([user("Read pair"), ...pair])
          expect(reads(child.id)).toEqual(once)
          yield* sessions.wait(parent.id)
          expect(window(turns.at(-1)!)).toEqual([
            user("Parent opening"),
            assistant("Answer to Parent opening"),
            user(expect.stringContaining(results)),
          ])
          expect(reads(parent.id)).toEqual({})
          for (const request of review.made) checkDiligence(request, name)
        }
        checkDiligence(opening.turn, "Analyze")

        // Existing chats may have a coding baseline and a later Plan notice. Neither
        // should reach the deployment after the first diligence turn.
        const legacyChat = yield* sessions.create({ location, model, title: "Earlier chat" })
        const oldContext = yield* (yield* SessionContext.Service).select(legacyChat.id)
        for (const instructions of ["Review the codebase", "Write to .opencode/plan"]) {
          yield* InstructionState.prepare(
            (yield* Database.Service).db,
            bus,
            AgentInstructions.make({ ...oldContext.agent.info, instructions }),
            legacyChat.id,
          )
        }
        // Manual compaction previews the conversation before a normal turn can migrate it.
        const preview = yield* SessionHistory.preview(
          (yield* Database.Service).db,
          legacyChat.id,
          oldContext.instructions,
          "latest",
        )
        expect(JSON.stringify(preview)).not.toMatch(/codebase|\.opencode\/plan/)
        expect(JSON.stringify(preview.initial)).toContain("Analyze")
        const upgraded = yield* ask(legacyChat.id, "Continue here")
        checkDiligence(upgraded.turn, "Analyze")
        expect(JSON.stringify(upgraded.turn)).not.toContain(".opencode/plan")

        const parent = yield* sessions.create({ location, model, title: "Reviewed" })
        yield* ask(parent.id, "Parent opening")
        const child = yield* sessions.create({ parentID: parent.id, model, agent: Agent.ID.make("general") })
        // Expand while the reviewer is already running. Its very next tool call uses the new folder.
        yield* Effect.promise(() => Bun.write(path.join(location.directory, "Fees/a.txt"), "First selection from Fees"))
        yield* kv.set("reviewer", child.id)
        yield* kv.set("parent", parent.id)
        onReply = () => {
          onReply = undefined
          return Effect.runPromise(
            projects
              .update({ projectID: atlas.id, selection: { files: ["a.txt", "b.txt"], folders: ["Fees"] } })
              .pipe(Effect.asVoid),
          )
        }
        const review = yield* ask(child.id, "Child read")
        expect(names(review.made[0])).toEqual(helperTools)
        expect(review.last).toEqual([user("Child read"), ...pair])
        expect(reads(child.id)).toEqual({ "Fees/a.txt": 1, "b.txt": 1 })
        yield* sessions.wait(parent.id)
        expect(window(turns.at(-1)!)).toEqual([
          user("Parent opening"),
          assistant("Answer to Parent opening"),
          user(expect.stringContaining("Results 1: First selection from Fees | 1: Second selection")),
        ])
        expect(reads(parent.id)).toEqual({})
        yield* Effect.promise(() => Bun.write(path.join(location.directory, "Fees/new.txt"), "New arrival"))
        yield* projects.update({ projectID: atlas.id, selection: { files: ["b.txt", "a.txt"], folders: ["Fees"] } })

        // The last allowed step sends no definitions. The settled reads stay visible as history.
        const capped = yield* sessions.create({ location, model, title: "Step limit", agent: Agent.ID.make("capped") })
        const limited = yield* ask(capped.id, "Read pair")
        expect(limited.made).toHaveLength(2)
        expect(names(limited.made[0])).toContain("read")
        expect(limited.made[1].tools).toEqual([])
        expect(limited.last.slice(0, 4)).toEqual([user("Read pair"), ...pair])
        expect(reads(capped.id)).toEqual(once)

        // Queued while busy: the item waits for the running turn, as on dev.
        const busy = yield* sessions.create({ location, model, title: "Busy" })
        let start = turns.length
        const running = hold("Hold busy")
        yield* sessions.prompt({ sessionID: busy.id, text: "Hold busy" })
        yield* running.arrived
        yield* sessions.prompt({ sessionID: busy.id, text: "Queued while busy", delivery: "queue" })
        running.release()
        yield* requests(start + 2)
        yield* sessions.wait(busy.id)
        onReply = undefined
        expect(turns.slice(start).map(window)).toEqual([
          [user("Hold busy")],
          [user("Hold busy"), assistant("Answer to Hold busy"), user("Queued while busy")],
        ])

        // Queued before Stop stays parked. The next explicit prompt runs first, then the parked item.
        const stopped = yield* sessions.create({ location, model, title: "Stop" })
        start = turns.length
        const stopping = hold("Hold stop")
        yield* sessions.prompt({ sessionID: stopped.id, text: "Hold stop" })
        yield* stopping.arrived
        yield* sessions.prompt({ sessionID: stopped.id, text: "Queued before Stop", delivery: "queue", resume: false })
        expect(yield* sessions.interrupt(stopped.id, { resume: true })).toBeTrue()
        yield* sessions.wait(stopped.id)
        stopping.release()
        onReply = undefined
        expect(turns).toHaveLength(start + 1)
        expect(yield* sessions.inbox(stopped.id)).toHaveLength(1)
        yield* sessions.prompt({ sessionID: stopped.id, text: "After Stop" })
        yield* requests(start + 3)
        yield* sessions.wait(stopped.id)
        expect(turns.slice(start + 1).map(window)).toEqual([
          [user("Hold stop"), user("After Stop")],
          [user("Hold stop"), user("After Stop"), assistant("Answer to After Stop"), user("Queued before Stop")],
        ])
        expect(yield* sessions.inbox(stopped.id)).toEqual([])

        // A fresh prompt queued after Stop is ordinary input. No North rule skips it.
        const fresh = yield* sessions.create({ location, model, title: "Fresh queue" })
        start = turns.length
        const first = hold("Read pair")
        yield* sessions.prompt({ sessionID: fresh.id, text: "Read pair" })
        yield* first.arrived
        expect(yield* sessions.interrupt(fresh.id, { resume: true })).toBeTrue()
        yield* sessions.wait(fresh.id)
        first.release() // The late TOOL_CALL reply has no execution to join.
        onReply = undefined
        yield* sessions.prompt({ sessionID: fresh.id, text: "Fresh queued", delivery: "queue" })
        yield* requests(start + 2)
        yield* sessions.wait(fresh.id)
        expect(turns.slice(start + 1).map(window)).toEqual([[user("Read pair"), user("Fresh queued")]])
        expect(reads(fresh.id)).toEqual({})
        // Rune returns an unanswered prompt to the composer through a rewind.
        const retaken = hold("Stop during send")
        const unanswered = yield* sessions.prompt({ sessionID: fresh.id, text: "Stop during send" })
        yield* retaken.arrived
        expect(yield* sessions.interrupt(fresh.id, { resume: true })).toBeTrue()
        yield* sessions.wait(fresh.id)
        retaken.release()
        onReply = undefined
        yield* sessions.revert.stage({ sessionID: fresh.id, messageID: unanswered.id, files: false })
        yield* sessions.revert.commit(fresh.id)
        expect((yield* ask(fresh.id, "Edited after Stop")).last).toEqual([
          user("Read pair"),
          user("Fresh queued"),
          assistant("Answer to Fresh queued"),
          user("Edited after Stop"),
        ])

        // Stop while the completed results are in flight. They return as history and never run again.
        const toolStop = yield* sessions.create({ location, model, title: "Tool history" })
        start = turns.length
        const submitting = hold("tool results")
        yield* sessions.prompt({ sessionID: toolStop.id, text: "Read pair" })
        yield* submitting.arrived
        yield* sessions.prompt({ sessionID: toolStop.id, text: "Already queued", delivery: "queue", resume: false })
        expect(yield* sessions.interrupt(toolStop.id, { resume: true })).toBeTrue()
        yield* sessions.wait(toolStop.id)
        submitting.release()
        onReply = undefined
        expect(turns).toHaveLength(start + 2)
        yield* sessions.prompt({ sessionID: toolStop.id, text: "After results" })
        yield* requests(start + 4)
        yield* sessions.wait(toolStop.id)
        const settled = [user("Read pair"), ...pair, user("After results")]
        expect(turns.slice(start + 2).map(window)).toEqual([
          settled,
          [...settled, assistant("Answer to After results"), user("Already queued")],
        ])
        expect(reads(toolStop.id)).toEqual(once)

        // Stop while a local action is still pending. Core records it as interrupted, as for any provider,
        // and the next prompt carries that error to North. Nothing presents it as settled or runs it again.
        const asking = yield* sessions.create({ location, model, title: "Pending question" })
        yield* ask(asking.id, "Pending opening")
        start = turns.length
        yield* sessions.prompt({ sessionID: asking.id, text: "Ask first" })
        yield* eventually(
          Effect.sync(() => [...paths.keys()].some((key) => key.startsWith(asking.id))),
          Boolean,
        )
        expect(yield* sessions.interrupt(asking.id, { resume: true })).toBeTrue()
        yield* sessions.wait(asking.id)
        expect(turns).toHaveLength(start + 1)
        const continued = yield* ask(asking.id, "After pending question")
        expect(continued.made).toHaveLength(1)
        expect(continued.last).toEqual([
          user("Pending opening"),
          assistant("Answer to Pending opening"),
          user("Ask first"),
          { role: "assistant", calls: ["ask-1"] },
          { role: "tool", id: "ask-1", content: expect.stringContaining("Tool execution interrupted") },
          user("After pending question"),
        ])
        expect(yield* sessions.inbox(asking.id)).toEqual([])

        // A reply that never arrives fails that request only. The chat is not locked.
        const lost = yield* sessions.create({ location, model, title: "Lost reply" })
        for (const text of ["Lost reply", "Lost body"]) expect((yield* reject(lost.id, text)).made).toHaveLength(1)
        expect((yield* ask(lost.id, "After loss")).last).toEqual([
          user("Lost reply"),
          user("Lost body"),
          user("After loss"),
        ])
        yield* kv.set("lost", lost.id)

        // Rejections after two completed reads. Each case starts a separate chat.
        const title = yield* SessionTitle.Service
        for (const [text, steer, requestsMade] of [
          ["Auth rejected", true, 2],
          ["Token invalid", true, 2],
          ["Tool invalid", true, 2],
          ["Forbidden", true, 2],
          ["Read pair then forbidden", false, 2],
          ["Switch rejected", true, 2],
          ["Read pair then unprocessable", false, 2],
          ["Retry once", true, 3],
          ["Bad gateway", true, 2],
          ["Gateway timeout", true, 2],
          ["Retry later", true, 2],
        ] as const) {
          const { id } = yield* sessions.create({ location, model, title: text })
          const before = turns.length
          const opened = steer ? "Read pair" : text
          const continuation = [user(opened), ...pair, ...(steer ? [user(text)] : [])]
          if (steer) steerNext(id, text)
          yield* sessions.prompt({ sessionID: id, text: opened, resume: text === "Retry later" })
          if (text === "Retry later") {
            // Cancel the retry Core scheduled for the 503, as Stop does.
            yield* eventually(sessions.messages({ sessionID: id }), (ms) =>
              ms.some((m) => m.type === "assistant" && m.retry),
            )
            expect(yield* sessions.interrupt(id, { resume: true })).toBeTrue()
            yield* sessions.wait(id)
          } else if (text === "Retry once") yield* sessions.resume(id)
          else expect((yield* sessions.resume(id).pipe(Effect.result))._tag).toBe("Failure")
          onReply = undefined
          const made = turns.slice(before)
          expect(made).toHaveLength(requestsMade)
          expect(window(made[0])).toEqual([user(opened)])
          // A retry repeats the same prepared window.
          for (const turn of made.slice(1)) expect(window(turn)).toEqual(continuation)
          if (text === "Retry later") {
            // Titles and summaries use Core's transcript like any other provider.
            yield* title.generate(id)
            yield* sessions.compact({ sessionID: id })
            yield* sessions.wait(id)
            const background = turns.slice(before + requestsMade)
            expect(background).toHaveLength(2)
            for (const turn of background) expect(turn.tools).toEqual([])
          }
          if (text === "Token invalid" || text === "Forbidden") {
            const transcript = yield* sessions.messages({ sessionID: id })
            const error =
              text === "Token invalid"
                ? {
                    status: 401,
                    message: JSON.stringify({
                      error_code: "TOKEN_EXPIRED",
                      message: "The session expired for [REDACTED]",
                    }),
                  }
                : {
                    status: 403,
                    message: JSON.stringify({
                      error_code: "MODEL_NOT_ALLOWED",
                      message: "Your group may not use this model",
                      details: { input: "private document" },
                    }),
                  }
            expect(transcript.find((m) => m.type === "assistant" && m.error)).toMatchObject({ error })
            expect(JSON.stringify(transcript)).not.toContain("rotated-token")
          }
          if (text === "Tool invalid") yield* kv.set("tool-error", id)
          if (text === "Auth rejected") {
            yield* integrations.connection.remove(Installation.current()!.connection!.credentialID)
            yield* connect("cohere-north", "rotated-token", { authentication: "token" })
            yield* eventually(models.available(), (xs) => xs.length === 2)
          }
          const next = yield* ask(id, "New question")
          expect(next.made).toHaveLength(1)
          if (text === "Auth rejected") expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer rotated-token")
          if (text === "Retry later") {
            // Manual compaction replaced the prefix. The summary appears once, never the raw turns again.
            expect(next.last.filter((m) => m.role === "tool")).toEqual([])
            expect(JSON.stringify(next.last).split("Atlas checkpoint")).toHaveLength(2)
            expect(next.last.at(-1)).toEqual(user("New question"))
          } else
            expect(next.last).toEqual([
              ...continuation,
              ...(text === "Retry once" ? [assistant("Answer to Retry once")] : []),
              user("New question"),
            ])
          expect((yield* ask(id, "Continue")).last.slice(-2)).toEqual([
            assistant("Answer to New question"),
            user("Continue"),
          ])
          expect(reads(id)).toEqual(once)
        }

        // Replies without text become honest notices. The next question runs in a new Core process.
        steerNext(lead.id, "Document only")
        const noticed = yield* ask(lead.id, "Image only")
        expect(noticed.made).toHaveLength(2)
        expect(noticed.last).toEqual([
          ...inherited,
          user("Image only"),
          assistant(expect.stringMatching(/image.*display/i)),
          user("Document only"),
        ])
        yield* title.generate(lead.id)
        const background = turns.at(-1)!
        expect(background.tools).toEqual([])
        expect(JSON.stringify(background.messages)).toContain("Remember Atlas-17.")
        expect(yield* kv.get("north.session." + lead.id)).toEqual(legacy)
      }
      if (scenario === "north-restored") {
        // This process has a new recorder. Only OpenCode's own history can answer.
        const failed = Session.ID.make(String(yield* kv.get("tool-error")))
        const transcript = yield* sessions.messages({ sessionID: failed })
        expect(transcript.find((m) => m.type === "assistant" && m.error)).toMatchObject({
          error: { status: 400, message: JSON.stringify(toolError) },
        })
        expect(JSON.stringify(transcript)).not.toContain("rotated-token")
        const id = Session.ID.make(String(yield* kv.get("atlas")))
        const restoredReviewer = Session.ID.make(String(yield* kv.get("reviewer")))
        const restoredParent = Session.ID.make(String(yield* kv.get("parent")))
        expect((yield* sessions.get(restoredReviewer)).parentID).toBe(restoredParent)
        const restoredReview = yield* ask(restoredReviewer, "After restart")
        expect(restoredReview.last.slice(1, 4)).toEqual(pair)
        expect(reads(restoredReviewer)).toEqual({})
        yield* sessions.wait(restoredParent)
        const empty = Session.ID.make(String(yield* kv.get("empty")))
        const opened = yield* ask(empty, "Read arrival")
        expect(opened.last[0]).toEqual(user("Empty opening"))
        expect(opened.last.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("New arrival") })
        expect(reads(empty)).toEqual({ "Fees/new.txt": 1 })
        const notices = [
          user("Image only"),
          assistant(expect.stringMatching(/image.*display/i)),
          user("Document only"),
          assistant(expect.stringMatching(/document.*display/i)),
        ]
        const known = [user("Remember Atlas-17."), assistant("I will remember Atlas-17."), ...notices]
        const follow = yield* ask(id, "Which marker?")
        expect(follow.made).toHaveLength(1)
        expect(follow.last).toEqual([...known, user("Which marker?")])
        const compare = yield* ask(id, "Compare revenue in a.txt and b.txt.")
        expect(compare.made).toHaveLength(2)
        const compared = [
          ...known,
          user("Which marker?"),
          assistant("Atlas-17."),
          user("Compare revenue in a.txt and b.txt."),
        ]
        expect(window(compare.made[0])).toEqual(compared)
        expect(compare.last).toEqual([...compared, ...pair])
        // North's database IDs never leave the reply. Only its tool_call_id comes back.
        expect(JSON.stringify(compare.made[1])).not.toContain("database-")
        expect(reads(id)).toEqual(once)
        const further = yield* ask(id, "What is the difference?")
        expect(further.made).toHaveLength(1)
        expect(further.last).toEqual([...compared, ...pair, assistant(results), user("What is the difference?")])
        expect(reads(id)).toEqual(once)
        expect(yield* kv.get("north.session." + id)).toEqual(legacy)
        expect(yield* kv.get(JSON.stringify(["north.thread", base, legacy.id]))).toEqual(id)

        // A lost reply from the previous process left no lock behind.
        const lost = Session.ID.make(String(yield* kv.get("lost")))
        expect((yield* ask(lost, "After restart")).last.slice(-2)).toEqual([
          assistant("Answer to After loss"),
          user("After restart"),
        ])
        const branch = Session.ID.make(String(yield* kv.get("branch")))
        const restored = yield* ask(branch, "Restored branch")
        expect(restored.turn.model).toBe("second-chat")
        expect(restored.last.map((m) => m.content)).not.toContain("Discard tail")

        // Manual compaction: one summary request without tools, then the summary once in place of the prefix.
        yield* connect("cohere-north", "renewed-token", { authentication: "token" })
        yield* eventually(models.available(), (xs) => xs.length === 2)
        let start = turns.length
        yield* sessions.compact({ sessionID: id })
        yield* sessions.wait(id)
        expect(turns).toHaveLength(start + 1)
        const summary = turns[start]
        expect(summary.tools).toEqual([])
        expect(window(summary).filter((m) => m.role === "tool")).toHaveLength(2)
        expect(reads(id)).toEqual(once)
        expect(yield* sessions.context(id)).toContainEqual(
          expect.objectContaining({ type: "compaction", summary: expect.stringContaining("Atlas checkpoint") }),
        )
        yield* projects.update({
          projectID: atlas.id,
          selection: { files: ["b.txt", "a.txt"], folders: ["Fees", "VDR"] },
        })
        const after = yield* ask(id, "After compaction")
        expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer renewed-token")
        expect(after.last.at(-1)).toEqual(user("After compaction"))
        expect(after.last.filter((m) => m.role === "tool")).toEqual([])
        expect(JSON.stringify(after.last).split("Atlas checkpoint")).toHaveLength(2)
        expect(JSON.stringify(after.last)).not.toContain("Remember Atlas-17.")

        // A second project sees only its own input and its own tools.
        const beacon = yield* sessions.create({
          location: { directory: AbsolutePath.make(path.join(path.dirname(file), "Beacon")) },
          model,
          title: "Beacon",
        })
        // Hold the lead's next step and a real background reviewer in the transport together.
        const lead = yield* sessions.create({ location, model, title: "Stop review" })
        yield* ask(lead.id, "Checkpoint")
        yield* sessions.switchAgent({ sessionID: lead.id, agent: Agent.ID.make("plan") })
        const plan = yield* ask(lead.id, "Outline the review")
        expect(JSON.stringify(plan.turn)).toContain("Plan mode")
        expect(JSON.stringify(plan.turn)).not.toContain(".opencode")
        yield* sessions.switchAgent({ sessionID: lead.id, agent: Agent.defaultID })
        const gate = Promise.withResolvers<void>()
        const childReady = Promise.withResolvers<void>()
        const leadReady = Promise.withResolvers<void>()
        const review = "You are a subagent spawned by another session.\nCheck evidence"
        onReply = async (body) => {
          const last = body?.messages.at(-1)
          if (plain(last?.content) === review) childReady.resolve()
          else if (last?.role === "tool") leadReady.resolve()
          else return
          await gate.promise
        }
        yield* sessions.prompt({ sessionID: lead.id, text: "Start review" })
        yield* Effect.promise(() => Promise.all([childReady.promise, leadReady.promise]))
        const [reviewer] = (yield* sessions.list({ parentID: lead.id })).data
        expect((yield* sessions.active).has(reviewer.id)).toBeTrue()
        const queued = yield* sessions.create({ parentID: lead.id, model, agent: Agent.ID.make("general") })
        yield* sessions.synthetic({
          sessionID: lead.id,
          metadata: { source: "subagent", childID: queued.id, agent: "General", state: "completed" },
          text: "Pending reviewer report",
          resume: false,
        })
        const beforeStop = turns.length
        expect(yield* sessions.interrupt(lead.id, { resume: true })).toBeTrue()
        yield* sessions.wait(lead.id)
        expect(turns).toHaveLength(beforeStop)
        expect(yield* sessions.inbox(lead.id)).toEqual([])
        const parallel = yield* ask(beacon.id, "Beacon opening")
        const active = yield* sessions.active
        const count = turns.length
        onReply = undefined
        gate.resolve()
        yield* sessions.wait(reviewer.id)
        yield* sessions.wait(lead.id)
        expect(active.has(reviewer.id)).toBeFalse()
        expect(turns).toHaveLength(count)
        expect(yield* sessions.inbox(lead.id)).toEqual([])
        const resumed = yield* ask(lead.id, "Resume")
        checkDiligence(resumed.turn, "Analyze")
        expect(resumed.last).toContainEqual(assistant("Answer to Checkpoint"))
        expect(JSON.stringify(resumed.last)).not.toMatch(/Check evidence|Pending reviewer report/)
        expect(resumed.last.at(-4)).toMatchObject({
          role: "tool",
          content: expect.stringContaining("You will receive"),
        })
        const cancellations = resumed.last.slice(-3, -1)
        for (const [id, agent] of [
          [reviewer.id, "Research"],
          [queued.id, "General"],
        ]) {
          const notice = cancellations.find((m) => m.content?.includes(`sessionID="${id}" state="cancelled"`))
          expect(notice?.content).toContain(`${agent} will not report`)
        }
        expect(resumed.last.at(-1)).toEqual(user("Resume"))
        expect(yield* sessions.inbox(lead.id)).toEqual([])
        // A reviewer can still be active when the lead is idle. Rune expects false in
        // that case because no interrupted event will arrive for the lead.
        const idle = yield* sessions.create({ location, model, title: "Idle lead" })
        const waiting = hold(review)
        yield* sessions.prompt({ sessionID: idle.id, text: "Start review" })
        yield* waiting.arrived
        yield* sessions.wait(idle.id)
        const [background] = (yield* sessions.list({ parentID: idle.id })).data
        start = turns.length
        expect(yield* sessions.interrupt(idle.id, { resume: true })).toBeFalse()
        waiting.release()
        onReply = undefined
        yield* sessions.wait(background.id)
        yield* sessions.wait(idle.id)
        expect(turns).toHaveLength(start)
        expect(yield* sessions.inbox(idle.id)).toEqual([])
        const again = yield* ask(idle.id, "Resume")
        expect(again.last.slice(-2)).toEqual([
          user(expect.stringContaining(`sessionID="${background.id}" state="cancelled"`)),
          user("Resume"),
        ])
        expect(again.last.slice(0, -2)).toContainEqual(
          expect.objectContaining({ role: "tool", content: expect.stringContaining("You will receive") }),
        )
        expect(yield* sessions.inbox(idle.id)).toEqual([])
        // Stopping just one reviewer still sends OpenCode's ordinary report and wakes the lead.
        const parent = yield* sessions.create({ location, model, title: "Single reviewer" })
        const single = yield* sessions.create({ parentID: parent.id, model, agent: Agent.ID.make("general") })
        const direct = hold("Single review")
        yield* sessions.prompt({ sessionID: single.id, text: "Single review" })
        yield* direct.arrived
        start = turns.length
        expect(yield* sessions.interrupt(single.id, { resume: true })).toBeTrue()
        direct.release()
        onReply = undefined
        yield* sessions.wait(single.id)
        yield* sessions.wait(parent.id)
        expect(turns).toHaveLength(start + 1)
        expect(plain(turns.at(-1)?.messages.at(-1)?.content)).toContain("Subagent cancelled")

        const child = yield* sessions.create({ parentID: idle.id, model, agent: Agent.ID.make("general") })
        const pending = hold("Review while idle")
        yield* sessions.prompt({ sessionID: child.id, text: "Review while idle" })
        yield* pending.arrived
        // Hold the old reviewer in cleanup. A new lead request must be accepted, but
        // cannot run a second review until the first one's stopping mark is gone.
        yield* sessions.prompt({ sessionID: child.id, text: "Old work", resume: false })
        const inbox = yield* SessionInbox.Service
        const testScope = yield* Effect.scope
        const stopped = yield* inbox.serialized(
          child.id,
          Effect.gen(function* () {
            const stop = yield* sessions.interrupt(idle.id, { resume: true }).pipe(Effect.forkIn(testScope))
            yield* eventually(
              Effect.sync(() => CodeModeAgents.isStopping(child.id)),
              Boolean,
            )
            yield* sessions.prompt({ sessionID: idle.id, text: "New review" })
            yield* ask(beacon.id, "Beacon independent")
            expect((yield* sessions.inbox(idle.id)).map((item) => item.type)).toEqual(["user"])
            return stop
          }),
        )
        expect(yield* Fiber.join(stopped)).toBeFalse()
        pending.release()
        onReply = undefined
        yield* sessions.wait(idle.id)
        expect(window(turns.at(-1)!).slice(-2)).toEqual([
          user(expect.stringContaining(`sessionID="${child.id}" state="cancelled"`)),
          user("New review"),
        ])
        expect((yield* sessions.active).has(child.id)).toBeFalse()
        expect(parallel.last).toEqual([user("Beacon opening")])
        expect(names(parallel.turn)).toEqual(withoutFiles)
        expect(JSON.stringify(parallel.turn)).not.toMatch(/Atlas|First selection|Second selection/)
        start = turns.length
        yield* ask(beacon.id, "Beacon follow-up")
        // This input is admitted just before automatic compaction replaces the local transcript.
        const auto = yield* ask(beacon.id, "After auto compaction")
        expect(yield* sessions.context(beacon.id)).toContainEqual(
          expect.objectContaining({ type: "compaction", reason: "auto", status: "completed" }),
        )
        // One summary request without tools, whichever side of the new input Core places it.
        expect(turns.slice(start).filter((turn) => !turn.tools.length)).toHaveLength(1)
        expect(turns.slice(start)).toHaveLength(3)
        expect(JSON.stringify(auto.last).split("Atlas checkpoint")).toHaveLength(2)
        expect(JSON.stringify(auto.last).split("After auto compaction")).toHaveLength(2)
        expect(auto.last.filter((m) => m.content === "Beacon opening")).toEqual([])

        // Removing files from the deal stops neither the outstanding request nor its queue.
        const scoped = yield* sessions.create({ location, model, title: "Scope" })
        yield* ask(scoped.id, "Scoped opening")
        // `/btw` sees the chat and the deal's instructions, and leaves nothing in the chat.
        const opening = turns.at(-1)!
        const chat = yield* sessions.messages({ sessionID: scoped.id })
        yield* sessions.generate({ sessionID: scoped.id, prompt: "Side question" })
        const side = turns.at(-1)!
        expect(plain(side.messages.at(-1)!.content)).toBe("Side question")
        expect(side.tools).toEqual([])
        expect(opening.messages[0]).toEqual({
          ...side.messages[0],
          content:
            plain(side.messages[0].content) +
            "\n\nAdditional North integrations are off in Settings. Explain any material gaps.",
        })
        expect(plain(side.messages[0].content)).toContain("You assist the banker with deal diligence.")
        expect(JSON.stringify(side.messages)).toContain("Answer to Scoped opening")
        expect(yield* sessions.messages({ sessionID: scoped.id })).toEqual(chat)
        // A one-shot generation is independent of the chat's running turn.
        const held = hold("Pending summary")
        const generation = yield* sessions
          .generate({ sessionID: scoped.id, prompt: "Pending summary" })
          .pipe(Effect.forkScoped)
        yield* held.arrived
        onReply = async () => {
          onReply = undefined
          await Effect.runPromise(
            sessions.prompt({ sessionID: scoped.id, text: "Queued", delivery: "queue", resume: false }),
          )
          await Effect.runPromise(projects.update({ projectID: atlas.id, selection: { files: [], folders: [] } }))
        }
        yield* sessions.prompt({ sessionID: scoped.id, text: "Late Atlas", resume: false })
        yield* sessions.resume(scoped.id)
        const narrowed = yield* ask(scoped.id, "New Atlas")
        expect(names(narrowed.turn)).toEqual(withoutFiles)
        expect(narrowed.last).toContainEqual(assistant("Answer to Scoped opening"))
        expect(narrowed.last.at(-1)).toEqual(user("New Atlas"))
        expect(narrowed.last).toContainEqual(user("Queued"))
        const history = JSON.stringify(yield* sessions.messages({ sessionID: scoped.id }))
        expect(history).toContain("Answer to Scoped opening")
        expect(history).toContain("Answer to Late Atlas")
        expect(yield* sessions.inbox(scoped.id)).toEqual([])
        const beforeRegrant = turns.length
        yield* projects.update({
          projectID: atlas.id,
          selection: { files: ["a.txt", "b.txt"], folders: ["Fees", "VDR"] },
        })
        expect(turns).toHaveLength(beforeRegrant)
        const regranted = yield* ask(scoped.id, "Read again")
        expect(regranted.last).toContainEqual(assistant("Answer to New Atlas"))
        expect(reads(scoped.id)).toEqual({ "a.txt": 1 })

        // A deliberate page range is a temporary scan. Never reuse it as the complete document.
        const beforeScan = uploads.length
        yield* Effect.promise(() => Bun.write(path.join(location.directory, "scan.pdf"), pdfOf(1)))
        yield* projects.update({
          projectID: atlas.id,
          selection: { files: ["a.txt", "b.txt", "scan.pdf"], folders: ["Fees", "VDR"] },
        })
        const scan = yield* sessions.create({ location, model, title: "Scan" })
        for (const text of ["Read scan", "Read scan"])
          expect((yield* ask(scan.id, text)).last.at(-1)).toMatchObject({
            role: "tool",
            content: expect.stringMatching(/1: Page 1: \[Read from the page's image by AI] Signed by Ada$/),
          })
        expect(uploads.slice(beforeScan)).toEqual(["%PDF-", "file-" + files.length, "DELETE"])
        const beforeOCR = uploads.length
        const revenue = Bun.file(new URL("../fixture/revenue-scan.pdf", import.meta.url))
        yield* Effect.promise(() => Bun.write(path.join(location.directory, "scan.pdf"), revenue))
        const local = yield* ask(scan.id, "Read with OCR")
        expect(local.last.at(-1)?.content).toContain("Page 2: Revenue 84250")
        expect(local.made).toHaveLength(2)
        expect(local.made[1]).not.toHaveProperty("file_ids")
        expect(uploads).toHaveLength(beforeOCR)

        const full = pdfOf(13)
        yield* Effect.promise(() => Bun.write(path.join(location.directory, "scan.pdf"), full))
        const beforeFull = files.length
        const second = yield* sessions.create({ location, model, title: "Full scan" })
        for (const id of [scan.id, second.id]) {
          const result = yield* ask(id, "Read complete PDF")
          expect(result.made).toHaveLength(2)
          expect(result.turn).not.toHaveProperty("file_ids")
          expect(result.made[1]?.file_ids).toEqual(["file-" + (beforeFull + 1)])
          expect(result.last.at(-1)?.content).toContain("No readable text")
        }
        expect(files.length).toBe(beforeFull + 1)
        expect(Buffer.from(yield* Effect.promise(() => files[beforeFull]!.arrayBuffer()))).toEqual(full)
        held.release()
        expect((yield* Fiber.await(generation))._tag).toBe("Success")
      }
      // Every request stands alone, including retries, titles and summaries.
      expect(violations).toEqual([])
      // North answers only once its whole reply is ready, which can take far longer than five minutes.
      const [listed] = yield* models.available()
      expect((yield* resolver.resolveModel(listed)).model.options?.http?.timeout).toMatchObject({
        headers: 3_600_000,
        chunk: 3_600_000,
      })
      expect(turns.length).toBeGreaterThan(0)
      for (const body of turns) {
        expect(body).toMatchObject({ stream: false, visibility: "hidden" })
        expect(body).not.toHaveProperty("conversation")
        expect(body).not.toHaveProperty("conversation_id")
        expect(body).not.toHaveProperty("stateless")
        // Updated instructions travel as a user message after the initial system prompt.
        expect(body.messages.findLastIndex((message) => message.role === "system")).toBe(0)
        expect(Array.isArray(body.tools)).toBe(true)
        for (const tool of body.tools) {
          if (tool.type !== "function") continue
          const definition = decodeFunction(tool.function)
          for (const key of definition.parameters.required ?? []) {
            expect(Object.hasOwn(definition.parameters.properties, key), definition.name).toBe(true)
          }
        }
        const extras = ["Use prices", "Both enabled"].includes(plain(body.messages.at(-1)?.content)) ? [prices] : []
        const online = extras.length && names(body).includes("webfetch") ? [web] : []
        expect(body.tools.filter((t) => t.type !== "function")).toEqual(
          body.tools.length ? [...defaults, ...extras, ...online] : [],
        )
        expect(body).not.toHaveProperty("agent")
        if (body.file_ids) expect(body.messages.at(-1)?.role).toBe("tool")
      }
      const lookup = ["/v1/conversations/default-chat", "/v1/agents/default-agent"]
      const routes = [
        "/v1/users/me",
        "/v2/models",
        "/v1/chat",
        "/v1/files",
        ...files.map((_, i) => "/v1/files/file-" + (i + 1)),
        ...lookup,
      ].map((path) => base + path)
      expect(sent.every((r) => routes.includes(r.url))).toBe(true)
      return
    }
    if (scenario === "incomplete-north") {
      expect(Installation.current()).toBeUndefined()
      expect(yield* integrations.list()).toEqual([])
      expect(yield* models.available()).toEqual([])
      expect(sent).toHaveLength(0)
      return
    }
    const replaceKeys = Effect.fnUntraced(function* (provider: string) {
      const installed = Installation.current()!
      const saved = installed.connection!
      const ids = yield* ManualModels.list(kv)
      const prior = Installation.loginSignal()
      const original = yield* credentials.all()
      expect((yield* connect(provider, "invalid").pipe(Effect.result))._tag).toBe("Failure")
      expect(
        (yield* connect(provider, "redirect", { baseURL: "https://other.example" }).pipe(Effect.result))._tag,
      ).toBe("Failure")
      expect(yield* credentials.all()).toEqual(original)
      expect(yield* Effect.promise(Installation.verified)).toEqual(installed)
      expect(prior.aborted).toBeFalse()
      for (const key of ["first", "second", "third"]) {
        const old = Installation.loginSignal()
        yield* connect(provider, key)
        expect(old.aborted).toBeTrue()
        const current = yield* Effect.promise(Installation.verified)
        expect(current?.id).toBe(installed.id)
        expect(current?.connection).toMatchObject({
          baseURL: saved.baseURL,
          credentialID: saved.credentialID,
          providerID: provider,
          method: "key",
        })
        expect(current?.connection?.allowFreeModels).toBe(saved.allowFreeModels)
        const rows = yield* credentials.all()
        expect(rows).toMatchObject([{ id: saved.credentialID, value: { key } }])
        expect(Installation.matches(provider, saved.credentialID, rows[0].value)).toBeTrue()
        expect(Installation.matches(provider, saved.credentialID, original[0].value)).toBeFalse()
        expect(yield* ManualModels.list(kv)).toEqual(ids)
      }
    })
    if (scenario.startsWith("deepseek") || scenario.startsWith("custom")) {
      const provider = Integration.ID.make(scenario.split("-")[0])
      const custom = provider === "custom"
      if (!scenario.endsWith("-restart")) {
        const choices = yield* integrations.list()
        expect(choices.map((item) => item.id)).toContain(Integration.ID.make("custom"))
        // Every sign-in that isn't a key is one Connect can pin to an account.
        expect(
          choices
            .flatMap((item) =>
              item.methods.flatMap((m) => (m.type === "key" ? [] : [item.id + " " + ("id" in m ? m.id : m.type)])),
            )
            // Offered only where the Azure CLI is installed, as it is on GitHub's runners.
            .filter((method) => method !== "azure azure-cli")
            .toSorted(),
        ).toEqual([
          "amazon-bedrock aws-profile",
          "github-copilot device",
          "google-vertex google-adc",
          "openai chatgpt-token-sharing",
        ])
        expect((yield* Installation.authorize("openai", "oauth", gateway).pipe(Effect.result))._tag).toBe("Failure")
        for (const id of ["google", "groq", "deepseek", "openrouter", "opencode", "cohere-north"]) {
          expect(choices.find((item) => item.id === id)?.methods).toContainEqual(
            expect.objectContaining({ type: "key" }),
          )
        }
        expect((yield* integrations.get(Integration.ID.make("deepseek")))?.metadata?.installation).toMatchObject({
          baseURL: "https://api.deepseek.com",
        })
        for (const baseURL of [
          "https://user@host.example",
          "http://outside.example",
          "https://host.example/?key=test",
        ]) {
          expect((yield* connect(provider, "fixture-key", { baseURL }).pipe(Effect.result))._tag).toBe("Failure")
        }
        expect(sent).toHaveLength(0)
        yield* connect(provider, "fixture-key", { baseURL: gateway + "/" })
        yield* replaceKeys(provider)
      }
      const saved = Installation.current()!.connection!
      expect(saved).toMatchObject({ providerID: provider, baseURL: gateway, method: "key" })
      expect((yield* integrations.list()).map((item) => item.id)).toEqual([provider])
      const available = yield* eventually(models.available(), (rows) => rows.length > 0)
      const selected = available.find((row) => row.id === (custom ? "my-chat" : "deepseek-v4-pro"))!
      const resolved = yield* resolver.resolveModel(selected)
      expect(resolved.model.api.baseURL).toBe(gateway)
      const send = (key: string, baseURL = gateway) =>
        Effect.tryPromise(() =>
          resolved.fetch!(baseURL + "/chat/completions", {
            method: "POST",
            headers: { authorization: "Bearer " + key },
            body: JSON.stringify({ model: resolved.model.id }),
          }),
        )
      yield* send("third")
      const count = sent.length
      expect((yield* send("first").pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* send("third", "https://other.example").pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* connect("openai").pipe(Effect.result))._tag).toBe("Failure")
      expect(sent).toHaveLength(count)
      expect(sent.every((request) => request.url.startsWith(gateway + "/"))).toBeTrue()
      yield* integrations.connection.remove(saved.credentialID)
      expect((yield* integrations.get(provider))?.metadata?.installation).toMatchObject({
        state: "unavailable",
        baseURL: gateway,
      })
      expect((yield* send("third").pipe(Effect.result))._tag).toBe("Failure")
      const signedOut = yield* Effect.promise(Installation.verified)
      expect((yield* connect(provider, "invalid").pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* connect("openai").pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* connect(provider, "rotated", { baseURL: "https://other.example" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      expect(yield* Effect.promise(Installation.verified)).toEqual(signedOut)
      expect(yield* credentials.all()).toHaveLength(0)
      yield* connect(provider, "rotated")
      const restored = yield* Effect.promise(Installation.verified)
      expect(restored?.id).toBe(signedOut?.id)
      expect(restored?.connection).toMatchObject({
        credentialID: saved.credentialID,
        identity: saved.identity,
        baseURL: gateway,
        providerID: provider,
      })
      expect((yield* integrations.get(provider))?.metadata?.installation).toMatchObject({ state: "locked" })
      expect(yield* credentials.all()).toMatchObject([{ id: saved.credentialID, value: { key: "rotated" } }])
      expect((yield* send("third").pipe(Effect.result))._tag).toBe("Failure")
      yield* connect(provider, "third")
      return
    }
    if (scenario === "anthropic-restart" || scenario === "anthropic-denied") {
      if (scenario === "anthropic-restart") {
        expect(yield* credentials.all()).toMatchObject([{ value: { key: "third" } }])
        // A restart during the outage keeps both IDs without a new test.
        yield* eventually(models.available(), (xs) => typed(xs).length === 2)
        expect(sent.filter((r) => r.method === "POST")).toHaveLength(0)
        return
      }
      // The recovered list omits both saved IDs.
      const rows = yield* eventually(models.available(), (xs) => typed(xs).length === 2)
      expect(rows.length).toBeGreaterThan(2)
      expect(yield* ManualModels.list(kv)).toEqual(["claude-entered", "claude-second"])
      return
    }
    if (scenario !== "repair" && !(accepted && scenario.endsWith("-restart"))) {
      expect((yield* models.available()).length).toBe(0)
      expect(yield* resolver.resolve()).toBeUndefined()
      expect(yield* credentials.all()).toHaveLength(0)
      expect(yield* kv.get("prior-session")).toBeUndefined()
      expect(sent).toHaveLength(0)
      expect(yield* integrations.get(Integration.ID.make("opencode"))).toMatchObject({
        methods: [
          { type: "key", form: [{ default: false }, { key: "baseURL", default: "https://opencode.ai/inference" }] },
        ],
        metadata: { installation: { manualModels: true } },
      })
    }
    // Exercise the bundled transport's actual wire path. Stop at the recorder with a controlled rejection.
    const record = (model: Model.Info, prompt = "synthetic") =>
      resolver
        .resolveModel(model)
        .pipe(
          Effect.flatMap((resolved) =>
            ai
              .generate({ model: resolved.model, http: { fetch: resolved.fetch }, prompt })
              .pipe(Effect.provide(AI.layer), Effect.flip),
          ),
        )
    if (scenario === "cohere") {
      yield* connect("cohere", "fixture-key", { baseURL: cohere })
      const available = yield* eventually(models.available(), (rows) => rows.some((row) => row.id === command))
      const resolved = yield* resolver.resolveModel(available.find((row) => row.id === command)!)
      const reply = yield* ai
        .generate({ model: resolved.model, http: { fetch: resolved.fetch }, prompt: "Reply OK" })
        .pipe(Effect.provide(AI.layer))
      expect(Message.text(reply.message)).toBe("OK")
      yield* integrations.connection.addModel({
        integrationID: Integration.ID.make("cohere"),
        model: "command-a-03-2025",
      })
      expect(sent.every((entry) => entry.url.startsWith(cohere + "/"))).toBeTrue()
      expect(sent.filter((entry) => entry.method === "POST").map((entry) => entry.url)).toEqual([
        cohere + "/chat",
        cohere + "/chat",
      ])
      expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer fixture-key")
      expect(DiligenceSend.destinations("cohere", gateway, resolved.model)).toEqual([])
      expect(
        DiligenceSend.validBody(resolved.model, JSON.stringify({ model: command, connectors: [{ id: "web-search" }] })),
      ).toBeFalse()
      return
    }
    if (scenario === "google") {
      yield* connect("google", "fixture-key", { baseURL: google })
      const available = yield* eventually(models.available(), (rows) => rows.some((row) => row.id === gemini))
      const resolved = yield* resolver.resolveModel(available.find((row) => row.id === gemini)!)
      const endpoint = google + "/models/" + gemini + ":streamGenerateContent?alt=sse"
      const tools = [
        ToolDefinition.make({ name: "read", description: "Read a selected file", inputSchema: { type: "object" } }),
      ]
      const reply = yield* ai
        .generate({ model: resolved.model, http: { fetch: resolved.fetch }, prompt: "Reply OK", tools })
        .pipe(Effect.provide(AI.layer))
      expect(Message.text(reply.message)).toBe("OK")
      expect(sent.filter((entry) => entry.url === endpoint)).toHaveLength(2)
      const request = sent.at(-1)!
      expect(request.url).toBe(endpoint)
      expect(request.headers.get("x-goog-api-key")).toBe("fixture-key")
      expect(yield* Effect.promise(() => request.json())).toMatchObject({
        continuationToken: "checkpoint",
        tools: [{ functionDeclarations: [{ name: "read" }] }],
      })
      const send = (url: string, tool: object) =>
        Effect.tryPromise(() =>
          resolved.fetch!(url, {
            method: "POST",
            headers: { "x-goog-api-key": "fixture-key" },
            body: JSON.stringify({ contents: [], tools: [tool] }),
          }),
        )
      const local = { functionDeclarations: [{ name: "read" }] }
      const count = sent.length
      expect((yield* send(endpoint, { ...local, googleSearch: {} }).pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* send(endpoint, { functionDeclarations: [{ name: "shell" }] }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      expect((yield* send(endpoint.replace(gemini, "other"), local).pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* send(endpoint.replace(google, gateway), local).pipe(Effect.result))._tag).toBe("Failure")
      expect(sent).toHaveLength(count)
      return
    }
    if (scenario === "zenmux") {
      yield* connect("zenmux", "fixture-key", { baseURL: zenmux })
      const available = yield* eventually(models.available(), (rows) => rows.length >= 2)
      yield* record(available.find((model) => model.id === mini)!)
      yield* record(available.find((model) => model.id === glm)!)
      expect(sent.filter((request) => request.method === "POST").map((request) => request.url)).toEqual([
        "https://zenmux.ai/api/anthropic/v1/messages",
        zenmux + "/chat/completions",
      ])
      return
    }
    if (scenario === "go-routes") {
      yield* connect("opencode-go", "fixture-key", { baseURL: go })
      const offered = yield* eventually(models.available(), (rows) => rows.length >= 3)
      yield* Effect.forEach(Object.keys(goRoutes), (id) => record(offered.find((model) => model.id === id)!))
      expect(sent.filter((request) => request.method === "POST").map((request) => request.url)).toEqual(
        Object.values(goRoutes).map((route) => goRoot + route),
      )
      return
    }
    if (scenario === "copilot") {
      yield* connect("github-copilot", "fixture-key", { baseURL: copilot })
      const available = yield* eventually(models.available(), (rows) => rows.length >= 2)
      yield* record(available.find((model) => model.id === "claude-sonnet-4.6")!)
      yield* record(available.find((model) => model.id === "gpt-6-luna")!)
      // An unlisted catalog model takes the same native route for its one setup probe.
      yield* integrations.connection
        .addModel({ integrationID: Integration.ID.make("github-copilot"), model: "claude-haiku-4.5" })
        .pipe(Effect.flip)
      expect(sent.filter((request) => request.method === "POST").map((request) => request.url)).toEqual([
        copilot + "/v1/messages",
        copilot + "/responses",
        copilot + "/v1/messages",
      ])
      expect(sent.every((request) => request.url.startsWith(copilot + "/"))).toBeTrue()
      return
    }
    if (scenario === "chatgpt" || scenario === "chatgpt-manual") {
      const methodID = Integration.MethodID.make("chatgpt-token-sharing")
      const clientID = "oaiapp_issued"
      // A user ID is not a cloud account name, so it may hold characters a name can't.
      const email = "user@example.test"
      const subject = "sso|" + email
      const keys = yield* Effect.promise(() => generateKeyPair("RS256"))
      // This fixture runs in its own process. The browser callback uses fetch outside the HTTP layer.
      let nonce: string
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const target = input instanceof Request ? input.url : String(input)
          if (target === "https://auth.openai.com/.well-known/jwks.json")
            return Response.json({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: "fixture", alg: "RS256" }] })
          if (target !== "https://auth.openai.com/api/accounts/oauth/token") throw new Error("Unexpected request")
          const token = await new SignJWT({ sub: subject, email, nonce, chatgpt_account_id: "workspace-1" })
            .setProtectedHeader({ alg: "RS256", kid: "fixture" })
            .setIssuer("https://auth.openai.com")
            .setAudience(clientID)
            .setIssuedAt()
            .setExpirationTime("1h")
            .sign(keys.privateKey)
          return Response.json({
            token_type: "bearer",
            access_token: "synthetic-" + sent.length,
            refresh_token: "synthetic-refresh",
            expires_in: 3600,
            scope: "chatgpt.tokens.use.direct",
            id_token: token,
          })
        },
        { preconnect: () => {} },
      )
      if (scenario === "chatgpt-manual") {
        const signIn = (model?: string) =>
          Effect.gen(function* () {
            const attempt = yield* integrations.oauth.connect({ integrationID: openai, methodID, model })
            const params = new URL(attempt.url).searchParams
            nonce = params.get("nonce")!
            const callback = new URL(params.get("redirect_uri")!)
            callback.searchParams.set("state", params.get("state")!)
            callback.searchParams.set("code", "fixture")
            callback.searchParams.set("client_id", clientID)
            const target = { integrationID: openai, attemptID: attempt.attemptID }
            yield* integrations.oauth.complete({ ...target, code: callback.href })
            return yield* eventually(integrations.oauth.status(target), (value) => value.status !== "pending")
          })
        // The account grants only a model the catalog lacks. Its grants alone decide an entered ID: no test.
        entitlement = ["gpt-unbundled"]
        expect(yield* signIn()).toMatchObject({
          status: "failed",
          message: expect.stringContaining("No usable chat"),
          experimental: { entry: "connect" },
        })
        expect((yield* signIn("constructor")).status).toBe("failed")
        entitlement = ["text-embedding-3-small"]
        expect((yield* signIn("text-embedding-3-small")).status).toBe("failed")
        entitlement = ["gpt-unbundled"]
        expect(yield* signIn("gpt-other")).toMatchObject({
          status: "failed",
          message: expect.stringContaining("grant"),
        })
        expect(Installation.current()?.state).toBe("setup")
        expect((yield* signIn(" gpt-unbundled ")).status).toBe("complete")
        const [entered] = yield* eventually(models.available(), (xs) => xs.length === 1)
        expect(entered).toMatchObject({ id: "gpt-unbundled", experimental: { manual: true } })
        expect(sent.filter((r) => r.method === "POST")).toHaveLength(0)
        yield* record(entered)
        const posts = sent.filter((r) => r.method === "POST")
        expect(posts.map((r) => r.url)).toEqual([url])
        const body = yield* Effect.promise(async () => zstdDecompressSync(await posts[0].bytes()).toString())
        expect(JSON.parse(body).model).toBe("gpt-unbundled")
        const add = (model: string) => integrations.connection.addModel({ integrationID: openai, model })
        expect((yield* add("gpt-unbundled-fast").pipe(Effect.result))._tag).toBe("Failure")
        entitlement = ["gpt-second"]
        yield* add("gpt-second")
        const updated = yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "gpt-second"))
        expect(updated.map((m) => String(m.id))).toEqual(["gpt-second"])
        expect(yield* ManualModels.list(kv)).toEqual(["gpt-unbundled", "gpt-second"])
        expect(sent.filter((r) => r.method === "POST")).toHaveLength(1)
        return
      }
      // The last sign-in reconnects the same account.
      for (const ids of [[], ["unsupported"], ["gpt-5.5"], ["gpt-5.5"]]) {
        entitlement = ids
        const attempt = yield* integrations.oauth.connect({ integrationID: openai, methodID })
        const params = new URL(attempt.url).searchParams
        nonce = params.get("nonce")!
        const callback = new URL(params.get("redirect_uri")!)
        callback.searchParams.set("state", params.get("state")!)
        callback.searchParams.set("code", "fixture")
        callback.searchParams.set("client_id", clientID)
        const target = { integrationID: openai, attemptID: attempt.attemptID }
        yield* integrations.oauth.complete({ ...target, code: callback.href })
        const result = yield* eventually(integrations.oauth.status(target), (value) => value.status !== "pending")
        if (ids.includes("gpt-5.5")) expect(result.status).toBe("complete")
        else {
          expect(result).toMatchObject({ status: "failed", message: expect.stringContaining("No usable chat models") })
          expect(Installation.current()?.state).toBe("setup")
          expect(yield* credentials.all()).toHaveLength(0)
        }
      }
      const saved = Installation.current()!.connection!
      const [choice] = yield* eventually(models.available(), (xs) => xs.length === 1)
      expect(sent.filter((r) => r.url === list)).toHaveLength(4)
      const resolved = yield* resolver.resolveModel(choice)
      yield* record(choice, "x".repeat(2 ** 20))
      const post = sent.at(-1)!
      expect(post.url).toBe(url)
      expect(post.headers.get("content-encoding")).toBe("zstd")
      const json = yield* Effect.promise(async () => zstdDecompressSync(await post.bytes()).toString())
      expect(json.length).toBeGreaterThan(2 ** 20)
      expect(JSON.parse(json).model).toBe("gpt-5.5")
      const altered = yield* Effect.tryPromise(() =>
        resolved.fetch!(url, { method: "POST", headers: post.headers, body: zstdCompressSync('{"model":"other"}') }),
      ).pipe(Effect.result)
      expect(altered._tag).toBe("Failure")
      expect(sent.filter((r) => r.method === "POST")).toHaveLength(1)
      yield* credentials.remove(saved.credentialID)
      const attempt = yield* integrations.oauth.connect({ integrationID: openai, methodID })
      yield* integrations.oauth.cancel({ integrationID: openai, attemptID: attempt.attemptID })
      const params = new URL(attempt.url).searchParams
      expect(params.get("client_id")).toBe("oaiapp_issued")
      expect(params.has("agent_name_hint")).toBe(false)
      expect(sent.every((r) => r.url === list || r.url === url)).toBe(true)
      return
    }
    if (scenario === "key-manual") {
      const enter = (id: string, model: string) =>
        integrations.connection
          .key({ integrationID: Integration.ID.make(id), key: "fixture-key", model })
          .pipe(Effect.flip)
      const posts = () => sent.filter((r) => r.method === "POST")
      // OpenCode needs the catalog's routing, and consent for a free model.
      entitlement = ["unknown-model", free]
      expect((yield* enter("opencode", "unknown-model")).message).toContain("no known routing")
      expect((yield* enter("opencode", free)).message).toContain("Allow OpenCode free models")
      keyList = "mixed"
      expect((yield* enter("openai", "text-embedding-3-small")).message).toContain("chat model")
      // A refused or incomplete list allows a test. An invalid credential does not.
      keyList = "unbundled"
      const unusable = yield* connect("openai").pipe(Effect.flip)
      expect(unusable.message).toContain("No usable chat models")
      expect(ManualModels.entry(unusable.cause)).toBe("test")
      keyList = "expired"
      expect((yield* enter("openai", "gpt-other")).message).toContain("HTTP 401")
      expect(posts()).toHaveLength(0)
      for (const state of ["unbundled", "refused", "empty"] as const) {
        keyList = state
        const failure = yield* enter("openai", "gpt-other")
        expect(failure.message).toContain(state === "empty" ? "API key" : "did not return a complete reply")
        expect(failure.message).not.toContain("fixture-key")
      }
      expect(posts()).toHaveLength(3)
      sent.length = 0
      expect(Installation.current()?.state).toBe("setup")
      // A listed ID the catalog lacks connects without a test, using OpenCode's normal capabilities.
      keyList = "unbundled"
      yield* integrations.connection.key({ integrationID: openai, key: "fixture-key", model: " gpt-unbundled " })
      expect(posts()).toHaveLength(0)
      const [entered] = typed(yield* eventually(models.available(), (xs) => typed(xs).length === 1))
      expect(entered).toMatchObject({
        id: "gpt-unbundled",
        experimental: { manual: true },
        capabilities: Model.Capabilities.default(),
      })
      // OpenCode's own default stays, although this key lists only the entered ID.
      expect((yield* models.default())?.experimental?.manual).toBeUndefined()
      yield* record(entered)
      expect(posts().map((r) => r.url)).toEqual([url])
      expect(yield* Effect.promise(() => posts()[0].json())).toMatchObject({ model: "gpt-unbundled" })
      yield* integrations.connection.addModel({ integrationID: openai, model: "gpt-unbundled" })
      expect(yield* ManualModels.list(kv)).toEqual(["gpt-unbundled"])
      keyList = "mixed"
      yield* integrations.connection.addModel({ integrationID: openai, model: "gpt-5.4" })
      const mixed = yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "gpt-6-luna"))
      const session = yield* sessions.create({
        location,
        model: (yield* resolver.resolveModel(mixed.find((m) => m.id === entered.id)!)).ref,
      })
      expect(yield* (yield* SessionContext.Service).selectTitle(session)).toBeDefined()
      const add = (model: string) => integrations.connection.addModel({ integrationID: openai, model })
      keyList = "outage"
      yield* add("gpt-excluded")
      const fallback = yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "gpt-excluded"))
      expect(
        typed(fallback)
          .map((m) => String(m.id))
          .toSorted(),
      ).toEqual(["gpt-5.4", "gpt-excluded", "gpt-unbundled"])
      expect(fallback).toHaveLength(mixed.length + 1)
      expect(yield* Effect.promise(() => posts()[1].json())).toMatchObject({
        model: "gpt-excluded",
        max_output_tokens: 1024,
      })
      expect((yield* sessions.get(session.id)).model?.id).toBe(entered.id)
      expect((yield* models.default())?.enabled).toBe(true)
      keyList = "refused"
      expect((yield* add("gpt-unbundled").pipe(Effect.result))._tag).toBe("Failure")
      expect(posts()).toHaveLength(3)
      expect(yield* ManualModels.list(kv)).toEqual(["gpt-unbundled", "gpt-5.4", "gpt-excluded"])
      keyList = "outage"
      yield* add("gpt-unbundled")
      expect(posts()).toHaveLength(4)
      yield* add("gpt-6-luna")
      const small = yield* eventually(models.small(Provider.ID.openai), (m) => m?.experimental?.manual === true)
      expect(small?.id).toBe(Model.ID.make("gpt-6-luna"))
      expect(small?.capabilities).toEqual(mixed.find((m) => m.id === "gpt-6-luna")?.capabilities)
      keyList = "refused"
      const current = (yield* models.available()).find((m) => m.id === entered.id)!
      yield* record(current)
      expect(yield* Effect.promise(() => posts().at(-1)!.json())).toMatchObject({ model: "gpt-unbundled" })
      expect(yield* ManualModels.list(kv)).toContain("gpt-unbundled")
      keyList = "outage"
      yield* add("gpt-unbundled")
      expect((yield* models.available()).filter((m) => m.id === entered.id)).toHaveLength(1)
      const saved = yield* ManualModels.list(kv)
      yield* integrations.connection.remove(Installation.current()!.connection!.credentialID)
      yield* eventually(models.available(), (xs) => xs.length === 0)
      const count = posts().length
      keyList = "expired"
      expect((yield* connect("openai").pipe(Effect.flip)).message).toContain("401")
      expect(yield* ManualModels.list(kv)).toEqual(saved)
      keyList = "refused"
      yield* connect("openai")
      yield* eventually(models.available(), (xs) => typed(xs).length === saved.length)
      expect(posts()).toHaveLength(count)
      keyList = "mixed"
      yield* add("gpt-5.4")
      yield* integrations.connection.removeModel({ integrationID: openai, model: "gpt-5.4" })
      const listed = yield* eventually(models.available(), (xs) =>
        xs.some((m) => m.id === "gpt-5.4" && !m.experimental?.manual),
      )
      expect(listed.filter((m) => m.id === "gpt-5.4")).toHaveLength(1)
      keyList = "outage"
      expect((yield* connect("openai", "unverified").pipe(Effect.result))._tag).toBe("Failure")
      keyList = "unbundled"
      yield* replaceKeys("openai")
      yield* eventually(models.available(), (xs) => xs.some((m) => m.id === entered.id))
      expect((yield* sessions.get(session.id)).model?.id).toBe(entered.id)
      expect(posts()).toHaveLength(count)
      // Loss of the installation during discovery must prevent even a deliberate test message.
      loseReceipt = true
      expect((yield* add("test-blocked").pipe(Effect.result))._tag).toBe("Failure")
      expect(posts()).toHaveLength(count)
      return
    }
    if (scenario === "anthropic-rotation") {
      yield* connect("anthropic")
      const [choice] = yield* eventually(models.available(), (xs) => xs.length > 0)
      const model = Model.Ref.make({ providerID: choice.providerID, id: choice.id })
      const chat = yield* sessions.create({ location, model, title: "Rotation" })
      const previous = yield* resolver.resolveModel(choice)
      // Refuse only the final rename, after the credential store has accepted the new receipt.
      const installed = Installation.current()
      const original = yield* credentials.all()
      const fs = yield* Effect.promise(() => import("node:fs"))
      const rename = fs.renameSync
      const blocked = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === file) throw new Error("Installation file is busy")
        rename(from, to)
      })
      const failed = yield* connect("anthropic", "third").pipe(
        Effect.flip,
        Effect.ensuring(Effect.sync(() => blocked.mockRestore())),
      )
      expect(failed.message).toBe(
        "The new API key couldn’t be saved. Your connection settings are unchanged. Please try again.",
      )
      expect(yield* Effect.promise(Installation.verified)).toEqual(installed)
      expect(yield* credentials.all()).toEqual(original)

      // The old key still sends, and retrying the same replacement succeeds.
      const arrived = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      onReply = () => {
        arrived.resolve()
        return held.promise
      }
      const prompt = yield* sessions.prompt({ sessionID: chat.id, text: "Keep this question" })
      yield* Effect.promise(() => arrived.promise)
      expect(sent.at(-1)?.headers.get("x-api-key")).toBe("fixture-key")
      yield* connect("anthropic", "third")
      onReply = undefined
      held.resolve()
      yield* sessions.wait(chat.id)
      const recovered = yield* sessions.messages({ sessionID: chat.id })
      expect(recovered.filter((m) => m.type === "user").map((m) => m.id)).toEqual([prompt.id])
      const transcript = JSON.stringify(recovered)
      expect(transcript).toContain("New reply")
      expect(transcript).not.toContain(Installation.restore)
      expect(transcript).not.toContain('"text":"OK"')
      yield* Effect.promise(async () => {
        await expect(
          previous.fetch!("https://api.anthropic.com/v1/messages?beta=true", {
            method: "POST",
            headers: { "x-api-key": "fixture-key" },
            body: JSON.stringify({ model: previous.model.id }),
          }),
        ).rejects.toThrow("The API key was replaced")
      })
      expect((yield* sessions.get(chat.id)).model?.id).toBe(model.id)
      expect(sent.filter((r) => r.method === "POST").map((r) => r.headers.get("x-api-key"))).toEqual([
        "fixture-key",
        "third",
      ])
      return
    }
    if (scenario === "anthropic-manual") {
      const anthropic = Integration.ID.make("anthropic")
      const enter = (model?: string) =>
        integrations.connection.key({ integrationID: anthropic, key: "fixture-key", model })
      const posts = () => sent.filter((r) => r.method === "POST")
      // While the list is out, only a labelled test decides, and a blank reply leaves setup open.
      expect(ManualModels.entry((yield* enter().pipe(Effect.flip)).cause)).toBe("test")
      blankReply = true
      expect((yield* enter("claude-entered").pipe(Effect.flip)).message).toContain("did not return a complete reply")
      expect(Installation.current()?.state).toBe("setup")
      blankReply = false
      yield* enter("claude-entered")
      expect(Installation.current()?.state).toBe("locked")
      expect(posts()).toHaveLength(2)
      const body = yield* Effect.promise(() => posts()[1].text())
      expect(JSON.parse(body)).toMatchObject({
        model: "claude-entered",
        max_tokens: 1024,
        messages: [{ role: "user" }],
      })
      expect(JSON.parse(body).messages).toHaveLength(1)
      expect(body).toContain("Reply OK")
      expect(body).not.toContain('"tools"')
      const [entered] = typed(yield* eventually(models.available(), (xs) => typed(xs).length === 1))
      expect(entered).toMatchObject({ id: "claude-entered", experimental: { manual: true } })
      // A normal chat on the picked ID goes through the guarded send path.
      const resolved = yield* resolver.resolveModel(entered)
      const reply = yield* ai
        .generate({ model: resolved.model, http: { fetch: resolved.fetch }, prompt: "Hello" })
        .pipe(Effect.provide(AI.layer))
      expect(Message.text(reply.message)).toBe("OK")
      expect(posts().at(-1)?.url).toBe("https://api.anthropic.com/v1/messages?beta=true")
      expect(yield* Effect.promise(() => posts()[2].json())).toMatchObject({ model: "claude-entered" })
      // A second ID from Settings takes its own test. Partial text cannot confirm it.
      truncated = true
      expect(
        (yield* integrations.connection
          .addModel({ integrationID: anthropic, model: "claude-second" })
          .pipe(Effect.result))._tag,
      ).toBe("Failure")
      truncated = false
      yield* integrations.connection.addModel({ integrationID: anthropic, model: "claude-second" })
      expect(posts()).toHaveLength(5)
      yield* eventually(models.available(), (xs) => typed(xs).length === 2)
      yield* integrations.connection.key({ integrationID: anthropic, key: "checked", model: "claude-entered" })
      expect(posts().at(-1)?.headers.get("x-api-key")).toBe("checked")
      keyList = undefined
      yield* replaceKeys("anthropic")
      return
    }
    if (scenario === "anthropic") {
      yield* connect("anthropic")
      const [choice] = yield* eventually(models.available(), (xs) => xs.length > 0)
      expect(sent.filter((r) => r.method === "GET")).toHaveLength(1)
      yield* record(choice)
      expect(sent.filter((r) => r.method === "POST").map((r) => r.url)).toEqual([
        "https://api.anthropic.com/v1/messages?beta=true",
      ])
      return
    }
    if (scenario === "go" || scenario === "go-free-only") {
      const providers = yield* Provider.Service
      yield* connect("opencode-go")
      expect(Installation.current()?.connection).toMatchObject({ providerID: "opencode-go", allowFreeModels: false })
      yield* eventually(providers.available(), (xs) => xs.length === 1)
      // Setup consumed its only grant on these models, so the picker must offer them.
      const available = yield* models.available()
      expect(available.every((model) => model.providerID === "opencode-go")).toBe(true)
      const offered = available.filter((model) => goListed.includes(model.id))
      expect(offered.map((model) => String(model.id)).toSorted()).toEqual(goListed)
      const zenFree = Model.Ref.make({ providerID: Provider.ID.opencode, id: Model.ID.make(free) })
      expect(yield* resolver.resolve(zenFree)).toBeUndefined()
      yield* Effect.forEach(offered, (model) => record(model))
      expect(sent.filter((r) => r.method === "POST").map((r) => r.url)).toEqual(
        offered.map((model) => go + (model.id === "subq-savant-1.4-free" ? "/responses" : "/chat/completions")),
      )
      return
    }
    if (scenario === "free-only") {
      for (const id of ["openai", "anthropic", "cohere-north"]) {
        const result = yield* connect(id, "fixture-key", id === "cohere-north" ? { baseURL: base } : undefined).pipe(
          Effect.result,
        )
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure") expect(result.failure.message).toContain("policy")
        expect(Installation.current()?.state).toBe("setup")
        expect(yield* credentials.all()).toHaveLength(0)
      }
      const denied = integrations.connection.key({
        integrationID: Integration.ID.make("cohere-north"),
        key: "policy-test",
        model: "chat",
        answer: { baseURL: base },
      })
      expect((yield* denied.pipe(Effect.flip)).message).toContain("policy")
      expect(sent.filter((r) => r.url === base + "/v1/chat")).toHaveLength(0)
      for (const ids of [[free], ["gemini-3.1-pro"], ["unknown-model"], ["gemini-embedding-001"], []]) {
        entitlement = ids
        const result = yield* connect("opencode").pipe(Effect.result)
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure") expect(result.failure.message).toMatch(/no .*models?/i)
        expect(Installation.current()?.state).toBe("setup")
        expect(yield* credentials.all()).toHaveLength(0)
        expect(yield* models.available()).toHaveLength(0)
      }
      entitlement = [free]
      const integrationID = Integration.ID.make("opencode")
      yield* integrations.connection.key({
        integrationID,
        key: "fixture-key",
        answer: { allowFreeModels: true },
        model: free,
      })
      yield* integrations.connection.addModel({ integrationID, model: free })
      expect(yield* ManualModels.list(kv)).toEqual([free])
      const [choice] = typed(yield* eventually(models.available(), (xs) => typed(xs).length === 1))
      expect(choice.id).toBe(Model.ID.make(free))
      expect(Model.isFree((yield* resolver.fallback())!)).toBe(false)
      yield* record(choice)
      expect(sent.at(-1)?.method).toBe("POST")
      expect(yield* Effect.promise(() => sent.at(-1)!.json())).toMatchObject({ model: free })
      return
    }
    if (scenario === "mixed-routes") {
      const key = (id: string, model?: string) =>
        integrations.connection.key({
          integrationID: Integration.ID.make(id),
          key: "fixture-key",
          answer: { baseURL: gateway },
          model,
        })
      entitlement = ["sdk", "outside"]
      expect((yield* key("unsupported").pipe(Effect.flip)).message).toContain("Custom provider")
      for (const attempt of [key("decisions", "outside"), key("mixed"), key("mixed", "sdk"), key("mixed", "outside")]) {
        expect((yield* attempt.pipe(Effect.result))._tag).toBe("Failure")
        expect((yield* Effect.promise(Installation.verified))?.state).toBe("setup")
        expect(yield* credentials.all()).toHaveLength(0)
      }
      expect(sent.every((r) => r.url === gateway + "/models")).toBeTrue()
      entitlement.push("unpriced")
      yield* key("mixed")
      const choices = yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "unpriced"))
      yield* record(choices.find((m) => m.id === "unpriced")!)
      expect(sent.at(-1)?.url).toBe(gateway + "/responses")
      return
    }
    if (scenario === "unknown-price") {
      entitlement = ["unpriced", "unrouted"]
      yield* connect("opencode")
      const [choice] = yield* eventually(models.available(), (xs) => xs.length === 1)
      expect(choice.id).toBe(Model.ID.make("unpriced"))
      expect(choice.cost).toEqual([])
      expect(Model.isFree(choice)).toBe(false)
      expect(yield* resolver.fallback()).toEqual(choice)
      const add = (model: string) =>
        integrations.connection.addModel({ integrationID: Integration.ID.make("opencode"), model })
      yield* add("unpriced")
      expect((yield* add("unrouted").pipe(Effect.flip)).message).toContain("no known routing")
      expect(sent.every((r) => r.url === zen)).toBe(true)
      const [saved] = yield* eventually(models.available(), (xs) => xs[0]?.experimental?.manual === true)
      yield* record(saved)
      expect(sent.at(-1)?.url).toBe("https://opencode.ai/inference/openai/v1/responses")
      return
    }
    if (scenario === "off" || scenario === "opt-in") {
      const opted = scenario === "opt-in"
      yield* connect("opencode", "fixture-key", opted ? { allowFreeModels: true } : undefined)
      const choices = yield* eventually(models.available(), (xs) => xs.length > 0)
      expect(sent.filter((r) => r.url === zen)).toHaveLength(1)
      expect(choices.some(Model.isFree)).toBe(opted)
      expect(Model.isFree((yield* resolver.fallback())!)).toBe(false)
      const ref = Model.Ref.make({ providerID: Provider.ID.opencode, id: Model.ID.make(free) })
      expect(Boolean(yield* resolver.resolve(ref))).toBe(opted)
      // Reviewers can use any model on offer.
      expect((yield* SubagentTool.resolveModelRef(models, "opencode/" + free).pipe(Effect.result))._tag).toBe(
        opted ? "Success" : "Failure",
      )
      // Settings → Roles names the free model for helpers and titles. It counts only while free models are allowed.
      const agents = yield* Agent.Service
      expect((yield* agents.get(Agent.ID.make("general")))?.model).toEqual(ref)
      expect((yield* agents.get(Agent.ID.make("explore")))?.model).toBeUndefined()
      const session = yield* sessions.create({
        location,
        model: Model.Ref.make({ providerID: Provider.ID.opencode, id: Model.ID.make("mistral-large-4") }),
      })
      const title = yield* (yield* SessionContext.Service).selectTitle(session)
      expect(title?.selected.ref.id === ref.id).toBe(opted)
      expect((yield* integrations.get(Integration.ID.make("opencode")))?.metadata?.installation).toMatchObject({
        allowFreeModels: opted,
        manualModels: true,
      })
      expect((yield* connect("opencode", "fixture-key", { allowFreeModels: !opted }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      if (!opted) {
        // A stored key's metadata cannot opt in or trigger a test message for an unlisted free model.
        const saved = Installation.current()!.connection!
        yield* credentials.update(saved.credentialID, {
          value: Credential.Key.make({
            type: "key",
            key: "fixture-key",
            metadata: { baseURL: saved.baseURL, allowFreeModels: true },
          }),
        })
        entitlement = ["gpt-5.4"]
        const denied = yield* integrations.connection
          .addModel({ integrationID: Integration.ID.make("opencode"), model: free })
          .pipe(Effect.flip)
        expect(sent.filter((request) => request.method === "POST")).toHaveLength(0)
        expect(denied.message).toContain("Allow OpenCode free models")
        expect(yield* ManualModels.list(kv)).toEqual([])
      }
      expect(sent.every((r) => r.url === zen)).toBe(true)
      yield* record(choices.find((m) => m.id === "mistral-large-4")!)
      if (opted) yield* record(choices.find((m) => m.id === free)!)
      expect(sent.filter((r) => r.method === "POST").map((r) => r.url)).toEqual(
        Array(opted ? 2 : 1).fill("https://opencode.ai/inference/openai/v1/chat/completions"),
      )
      yield* replaceKeys("opencode")
      expect(Installation.free()).toBe(opted)
      if (opted) {
        keyList = "outage"
        yield* integrations.connection.addModel({ integrationID: Integration.ID.make("opencode"), model: "gpt-5.4" })
        expect(sent.at(-1)?.url).toBe("https://opencode.ai/inference/openai/v1/responses")
        expect(yield* Effect.promise(() => sent.at(-1)!.json())).toMatchObject({
          model: "gpt-5.4",
          max_output_tokens: 1024,
        })
      }
      return
    }
    if (accepted) {
      const north = Integration.ID.make("cohere-north")
      const addresses: Record<string, string> = split ? { baseURL: portal, apiURL: base + "/" } : { baseURL: base }
      const browser = (key: string) => connect(north, key, { ...addresses, authentication: "browser" })
      const expire = (next?: string) => {
        accepted.clear()
        if (next) accepted.add("Bearer " + next)
      }
      const decodeRenewal = Schema.decodeUnknownSync(
        Schema.Struct({ installation: Schema.Struct({ renewal: Schema.optional(Schema.String) }) }),
      )
      const renewal = integrations
        .get(north)
        .pipe(Effect.map((info) => decodeRenewal(info?.metadata).installation.renewal))
      const asked = eventually(renewal, (id) => id !== undefined)
      // The desktop reads the renewal again only when it hears that an integration changed.
      const bus = yield* Bus.Service
      const desktop: { renewal?: string } = {}
      yield* bus.subscribe(Integration.Event.Updated).pipe(
        Stream.runForEach(() => renewal.pipe(Effect.map((id) => void (desktop.renewal = id)))),
        Effect.forkScoped({ startImmediately: true }),
      )
      const hears = (id?: string) =>
        eventually(
          Effect.sync(() => desktop.renewal),
          (heard) => heard === id,
        )
      const chats = () =>
        sent.filter((r) => r.url === base + "/v1/chat").map((r) => r.headers.get("authorization")?.slice(7))
      const ask = Effect.gen(function* () {
        const [choice] = yield* eventually(models.available(), (xs) => xs.length > 0)
        const resolved = yield* resolver.resolveModel(choice)
        return yield* ai.generate({ model: resolved.model, http: { fetch: resolved.fetch }, prompt: "synthetic" }).pipe(
          Effect.provide(AI.layer),
          Effect.map((response) => Message.text(response.message)),
        )
      })

      if (scenario.endsWith("-restart")) {
        // The token expired while the app was closed. The saved chat keeps its model, and a message waits.
        expect(yield* models.available()).toHaveLength(2)
        const held = yield* asked
        const waiting = yield* ask.pipe(Effect.forkChild({ startImmediately: true }))
        yield* eventually(Effect.sync(chats), (xs) => xs.length === 1)
        expect(yield* renewal).toBe(held)
        expire("after-restart")
        yield* browser("after-restart")
        expect(yield* Fiber.join(waiting)).toBe("done")
        expect(chats()).toEqual(["last", "after-restart"])
        return
      }

      expire("first")
      yield* browser("first")
      const installed = yield* Effect.promise(() => Bun.file(file).text())
      const connection = Installation.current()!.connection!
      expect(connection.northAccount).toBe(connection.identity)
      if (split) {
        expect(connection.northPortal).toBe(portal)
        const info = yield* integrations.get(north)
        expect(info?.metadata).toMatchObject({ installation: { baseURL: base, northPortal: portal } })
        const before = sent.length
        for (const key of ["baseURL", "apiURL"]) {
          const answer = { ...addresses, [key]: "https://other.example", authentication: "browser" }
          expect((yield* connect(north, "first", answer).pipe(Effect.result))._tag).toBe("Failure")
        }
        expect(sent.length).toBe(before)
      }
      expect(yield* credentials.all()).toMatchObject([
        { value: { key: "first", metadata: { baseURL: base, authentication: "browser" } } },
      ])
      expect(yield* ask).toBe("done")
      expect(yield* renewal).toBeUndefined()

      // Two messages meet the same expired token. They share one sign-in and are each sent once more.
      const login = Installation.loginSignal()
      expire("second")
      const waiting = yield* Effect.all([ask, ask], { concurrency: 2 }).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      const id = yield* asked
      yield* eventually(Effect.sync(chats), (xs) => xs.length === 3)
      expect(yield* models.available()).toHaveLength(2)
      // Another person's North account can't take over, and doesn't end the wait.
      accepted.add("Bearer other-token")
      expect((yield* browser("other-token").pipe(Effect.result))._tag).toBe("Failure")
      expect(yield* renewal).toBe(id)
      yield* browser("second")
      expect(yield* Fiber.join(waiting)).toEqual(["done", "done"])
      expect(chats()).toEqual(["first", "first", "first", "second", "second"])
      expect(yield* renewal).toBeUndefined()

      // A reply that is still on its way when the token changes arrives as usual.
      const arrived = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      onReply = () => {
        arrived.resolve()
        return release.promise
      }
      const running = yield* ask.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.promise(() => arrived.promise)
      onReply = undefined
      expire("third")
      yield* browser("third")
      expect(yield* models.available()).toHaveLength(2)
      release.resolve()
      expect(yield* Fiber.join(running)).toBe("done")
      expect(login.aborted).toBeFalse()

      // A scan's upload meets the expired token first. It is sent once more, with the file.
      expire("scan")
      const [reader] = yield* models.available()
      const scanned = yield* resolver.resolveModel(reader)
      const media = Media.bytes(pdfOf(1), "application/pdf")
      const scan = ai
        .generate({
          model: scanned.model,
          http: { fetch: scanned.fetch },
          messages: [
            Message.user([
              { type: "text", text: "synthetic" },
              { type: "media", media },
            ]),
          ],
        })
        .pipe(Effect.provide(AI.layer))
      const copying = yield* scan.pipe(Effect.forkChild({ startImmediately: true }))
      yield* asked
      yield* browser("scan")
      expect(Message.text((yield* Fiber.join(copying)).message)).toBe("done")
      expect(uploads).toEqual(["%PDF-", "DELETE"])

      // The renewed token starts with the original one. An HTTP 200 error can echo both.
      expire("scan-renewed")
      const rejected = yield* ask.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
      yield* asked
      yield* browser("scan-renewed")
      const error = yield* Fiber.join(rejected)
      expect(chats().slice(-2)).toEqual(["scan", "scan-renewed"])
      expect(JSON.stringify(error)).not.toContain("scan-renewed")
      expect(error.message).toBe(
        JSON.stringify({
          conversation_id: "hidden",
          messages: [{ role: "assistant", error: "Rejected [REDACTED] after [REDACTED]" }],
          error: {
            error_code: "INVALID_FUNCTION_TOOL",
            message: "Bad request for Bearer [REDACTED]",
            context: { field_errors: [{ field: "tools[0]", message: "Invalid [REDACTED]" }] },
          },
        }),
      )
      expect(error).toHaveProperty("isRetryable", false)

      // A file rejection through an older transport also retains the request ID and redacts the current key.
      const denied = yield* scan.pipe(Effect.flip)
      expect(denied.message).toContain("North file upload failed (HTTP 403). FILE_REJECTED: Rejected [redacted]")
      expect(denied.message).toContain("Request ID: file-request")
      expect(JSON.stringify(denied)).not.toContain("scan-renewed")

      // A message prepared with the old token is sent with the new one.
      const [choice] = yield* models.available()
      const prepared = yield* resolver.resolveModel(choice)
      expire("fourth")
      yield* browser("fourth")
      yield* ai
        .generate({ model: prepared.model, http: { fetch: prepared.fetch }, prompt: "synthetic" })
        .pipe(Effect.provide(AI.layer))
      expect(chats().at(-1)).toBe("fourth")

      // Closing the sign-in fails the message at once. Only another message asks again, not a background refresh.
      expire()
      const closed = yield* ask.pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
      const attemptID = Integration.AttemptID.make((yield* asked)!)
      yield* hears(attemptID)
      yield* integrations.oauth.cancel({ integrationID: north, attemptID })
      expect((yield* Fiber.join(closed))._tag).toBe("Failure")
      yield* hears(undefined)
      const credentialID = Installation.current()!.connection!.credentialID
      yield* integrations.renew({ credentialID, rejected: "fourth", background: true })
      expect(yield* renewal).toBeUndefined()
      const again = yield* ask.pipe(Effect.forkChild({ startImmediately: true }))
      expect(yield* asked).not.toBe(attemptID)
      expire("last")
      yield* browser("last")
      expect(yield* Fiber.join(again)).toBe("done")

      // A pasted token has no browser sign-in to repeat, so it fails as before.
      expire("pasted")
      yield* connect(north, "pasted", { authentication: "token" })
      expect(yield* ask).toBe("done")
      expire()
      expect((yield* ask.pipe(Effect.result))._tag).toBe("Failure")
      expect(yield* renewal).toBeUndefined()

      expire("last")
      yield* browser("last")
      expect(yield* ask).toBe("done")
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(installed)
      expire()
      return
    }
    if (scenario === "north") {
      const north = "cohere-north"
      const password = " synthetic password "
      const login = { authentication: "password", email: "user@example.test" }
      const failed = yield* connect(north, "incorrect", { baseURL: base, ...login }).pipe(Effect.result)
      expect(failed._tag).toBe("Failure")
      expect(JSON.stringify(failed)).not.toContain("incorrect")
      expect(Installation.current()?.state).toBe("setup")
      expect(yield* credentials.all()).toHaveLength(0)
      expect(sent.map((r) => r.url)).toEqual([base + "/v1/signin"])
      for (const apiURL of ["http://localhost", base + "/api", base + "/developer", base + "/v1/chat", base + "?key=x"])
        expect((yield* connect(north, password, { baseURL: portal, apiURL, ...login }).pipe(Effect.result))._tag).toBe(
          "Failure",
        )
      for (const baseURL of [base + "/api", base + "/developer", base + "/v1/chat"])
        expect((yield* connect(north, password, { baseURL, ...login }).pipe(Effect.result))._tag).toBe("Failure")
      expect(sent).toHaveLength(1)
      expect((yield* connect(north, "empty", { baseURL: base }).pipe(Effect.result))._tag).toBe("Failure")
      expect(Installation.current()?.state).toBe("setup")
      expect(yield* credentials.all()).toHaveLength(0)
      // A previous service may have stopped between writing the staging file and renaming it.
      const abandoned = file + "." + Installation.current()!.id
      yield* Effect.promise(() => Bun.write(abandoned, "incomplete"))
      yield* connect(north, "fixture-key", { baseURL: "https://north.example/deployment///", authentication: "token" })
      expect(Installation.current()?.connection?.baseURL).toBe(base)
      expect(sent.slice(1).map((r) => r.url)).toEqual([
        base + "/v1/users/me",
        base + "/v2/models",
        base + "/v1/users/me",
        base + "/v2/models",
      ])
      const [choice] = yield* eventually(models.available(), (xs) => xs.length > 0)
      const resolved = yield* resolver.resolveModel(choice)
      expect(
        sent.filter((r) => r.url === base + "/v2/models" && r.headers.get("authorization") !== "Bearer empty"),
      ).toHaveLength(1)
      const context = yield* SessionContext.Service
      const session = yield* sessions.create({ location, model: resolved.ref })
      const selection = yield* context.select(session.id)
      expect(selection.tools.definitions.length).toBeGreaterThan(0)
      for (const kind of ["title", "compaction", "generate"] as const) {
        const prepared = yield* context.request[kind]({
          model: resolved,
          session,
          agent: selection.agent.id,
          system: [],
          messages: [Message.user("summary")],
          tools: selection.tools,
        })
        const response = yield* ai.generate(prepared.request).pipe(Effect.provide(AI.layer))
        expect(Message.text(response.message)).toBe("done")
        expect(yield* Effect.promise(() => sent.at(-1)!.json())).toMatchObject({ model: "chat", tools: [] })
      }
      expect((yield* connect(north, "fixture-key", { baseURL: base + "-other" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      const id = Installation.current()!.connection!.credentialID
      onReply = () => Effect.runPromise(integrations.connection.remove(id))
      const result = yield* ai
        .generate({
          model: resolved.model,
          http: { fetch: resolved.fetch },
          prompt: "late result",
        })
        .pipe(Effect.provide(AI.layer), Effect.result)
      expect(result._tag).toBe("Failure")
      expect(sent.at(-1)?.signal.aborted).toBe(true)
      onReply = undefined
      const before = sent.length
      expect(
        (yield* connect(north, password, { ...login, baseURL: "https://elsewhere.example" }).pipe(Effect.result))._tag,
      ).toBe("Failure")
      expect(sent.length).toBe(before)
      expect(
        (yield* connect(north, password, { ...login, email: "other@example.test" }).pipe(Effect.result))._tag,
      ).toBe("Failure")
      expect((yield* connect(north, "other-token", { authentication: "token" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      expect(yield* credentials.all()).toHaveLength(0)
      yield* connect(north, password, login)
      const all = yield* credentials.all()
      expect(all).toHaveLength(1)
      expect(all[0]).toMatchObject({ id, value: { type: "key", key: "rotated-token", metadata: { baseURL: base } } })
      const marker = yield* Effect.promise(() => Bun.file(file).text())
      expect(marker).not.toContain("rotated-token")
      for (const secret of [password.trim(), login.email]) expect(JSON.stringify(all) + marker).not.toContain(secret)
      const [restored] = yield* eventually(models.available(), (xs) => xs.length > 0)
      expect(
        sent.filter((r) => r.url === base + "/v2/models" && r.headers.get("authorization") !== "Bearer empty"),
      ).toHaveLength(2)
      const next = yield* resolver.resolveModel(restored)
      yield* ai
        .generate({ model: next.model, http: { fetch: next.fetch }, prompt: "synthetic" })
        .pipe(Effect.provide(AI.layer))
      expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer rotated-token")
      // Settings can also renew a live connection without an intervening sign-out. Connect answers the pinned
      // deployment from its hidden default.
      expect((yield* integrations.get(Integration.ID.make(north)))?.methods).toMatchObject([
        {
          type: "key",
          form: [
            { key: "baseURL", hidden: true, required: false, default: base },
            { key: "apiURL", hidden: true, required: false, default: base },
            { key: "authentication", options: [{ value: "token" }, { value: "browser" }, { value: "password" }] },
            { key: "email" },
          ],
        },
      ])
      yield* connect(north, "renewed-token", { baseURL: base, authentication: "token" })
      expect(yield* Effect.promise(() => Bun.file(abandoned).text())).toBe("incomplete")
      expect(yield* credentials.all()).toMatchObject([{ id, value: { key: "renewed-token" } }])
      expect((yield* connect(north, "other-token", { authentication: "token" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      expect((yield* credentials.get(id))?.value).toMatchObject({ key: "renewed-token" })
      // A slow password response may finish after a newer token has already won.
      const rotate = (key: string) => connect(north, key, { authentication: "token" })
      onReply = () => Effect.runPromise(rotate("latest"))
      expect((yield* connect(north, password, login).pipe(Effect.result))._tag).toBe("Failure")
      onReply = undefined
      expect(yield* credentials.all()).toMatchObject([{ id, value: { key: "latest" } }])
      const beforeFailure = Installation.current()
      const signal = Installation.loginSignal()
      expect((yield* rotate("empty").pipe(Effect.result))._tag).toBe("Failure")
      const db = (yield* Database.Service).db
      yield* db.run("CREATE TRIGGER refuse BEFORE UPDATE ON credential BEGIN SELECT RAISE(ABORT, 'full'); END")
      expect((yield* rotate("failed").pipe(Effect.exit))._tag).toBe("Failure")
      yield* db.run("DROP TRIGGER refuse")
      expect(yield* Effect.promise(Installation.verified)).toEqual(beforeFailure)
      expect(signal.aborted).toBeFalse()
      expect(yield* credentials.all()).toMatchObject([{ id, value: { key: "latest" } }])
      const [available] = yield* eventually(models.available(), (xs) => xs.length > 0)
      const usable = yield* resolver.resolveModel(available)
      yield* ai
        .generate({ model: usable.model, http: { fetch: usable.fetch }, prompt: "synthetic" })
        .pipe(Effect.provide(AI.layer))
      expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer latest")
      for (let index = 0; index < 12; index++) {
        const token = "replacement-" + index
        const old = Installation.loginSignal()
        yield* rotate(token)
        expect(old.aborted).toBeTrue()
        const rows = yield* credentials.all()
        expect(rows).toMatchObject([{ id, value: { key: token } }])
        expect(Installation.matches(north, id, rows[0].value)).toBeTrue()
        // The installation names the account, not its token, so signing in again leaves it alone.
        expect(yield* Effect.promise(Installation.verified)).toEqual(beforeFailure)
      }
      expect(
        sent.every((r) =>
          ["/v1/signin", "/v1/users/me", "/v2/models", "/v1/chat"].some((path) => r.url === base + path),
        ),
      ).toBe(true)
      return
    }
    if (scenario === "north-split") {
      const north = Integration.ID.make("cohere-north")
      const login = { authentication: "password", email: "user@example.test" }
      expect(Installation.northBase(portal + "/login/", base, "browser")).toEqual({
        baseURL: base,
        northPortal: portal + "/login",
      })
      expect(Installation.northBase(portal + "/login/", undefined, "browser")).toEqual({ baseURL: portal + "/api" })
      expect(Installation.northBase(portal + "/login/", base + "/api/")).toEqual({
        baseURL: base + "/api",
        northPortal: portal,
      })
      yield* connect(north, " synthetic password ", { ...login, baseURL: portal + "/login/", apiURL: base })
      expect(sent.map((r) => r.url)).toEqual([base + "/v1/signin", base + "/v1/users/me", base + "/v2/models"])
      const saved = Installation.current()!.connection!
      expect(saved).toMatchObject({ baseURL: base, northPortal: portal })
      const [entry] = yield* credentials.all()
      expect(entry.value.metadata).toMatchObject({ baseURL: base, northPortal: portal })
      expect(
        Installation.matches(north, saved.credentialID, { ...entry.value, metadata: { baseURL: base } }),
      ).toBeFalse()
      yield* integrations.connection.remove(saved.credentialID)
      const info = yield* integrations.get(north)
      expect(info?.methods).toMatchObject([
        {
          form: [
            { key: "baseURL", hidden: true, default: portal },
            { key: "apiURL", hidden: true, default: base },
            { key: "authentication" },
            { key: "email" },
          ],
        },
      ])
      yield* connect(north, "renewed-token", { authentication: "token" })
      expect((yield* credentials.get(saved.credentialID))?.value).toMatchObject({ key: "renewed-token" })
      expect(sent.every((r) => r.url.startsWith(base + "/"))).toBeTrue()
      return
    }
    if (scenario === "north-manual") {
      const north = Integration.ID.make("cohere-north")
      const manual = (model?: string) =>
        integrations.connection.key({ integrationID: north, key: "fixture-key", answer: { baseURL: base }, model })
      const chats = () => sent.filter((r) => r.url === base + "/v1/chat")
      // An unavailable list alone never connects, and a blank test reply leaves setup open.
      expect(ManualModels.entry((yield* manual().pipe(Effect.flip)).cause)).toBe("test")
      blankReply = true
      expect((yield* manual(" Team/Trial:V2 ").pipe(Effect.result))._tag).toBe("Failure")
      expect(Installation.current()?.state).toBe("setup")
      blankReply = false
      yield* manual(" Team/Trial:V2 ")
      expect(Installation.current()?.state).toBe("locked")
      expect(chats()).toHaveLength(2)
      expect(yield* Effect.promise(() => chats()[1].json())).toEqual({
        model: "Team/Trial:V2",
        messages: [{ role: "user", content: "Reply OK" }],
        tools: [],
        stream: false,
        visibility: "hidden",
      })
      const [entered] = yield* eventually(models.available(), (xs) => xs.length === 1)
      expect(entered).toMatchObject({
        modelID: "Team/Trial:V2",
        experimental: { manual: true },
        capabilities: Model.Capabilities.default(),
      })
      // A saved ID can supply the default, an agent's model and the session title.
      expect(yield* models.default()).toEqual(entered)
      expect((yield* SubagentTool.resolveModelRef(models, "cohere-north/Team/Trial:V2")).id).toBe(entered.id)
      const session = yield* sessions.create({ location, model: (yield* resolver.resolveModel(entered)).ref })
      expect(yield* (yield* SessionContext.Service).selectTitle(session)).toBeDefined()
      // A second ID from Settings: a blank reply is refused, an explicit retry adds it.
      const add = (model: string) => integrations.connection.addModel({ integrationID: north, model })
      blankReply = true
      expect((yield* add("synthetic-model-id").pipe(Effect.result))._tag).toBe("Failure")
      blankReply = false
      echo = true
      expect((yield* add("synthetic-model-id").pipe(Effect.result))._tag).toBe("Failure")
      expect(yield* ManualModels.list(kv)).toEqual(["Team/Trial:V2"])
      echo = false
      yield* add("synthetic-model-id")
      yield* eventually(models.available(), (xs) => xs.length === 2)
      // Sign-out keeps the IDs. The same login signs back in during the outage without retyping.
      yield* integrations.connection.remove(Installation.current()!.connection!.credentialID)
      yield* eventually(models.available(), (xs) => xs.length === 0)
      const before = chats().length
      yield* manual()
      expect(chats()).toHaveLength(before)
      yield* eventually(models.available(), (xs) => xs.length === 2)
      // Recovery changes the display name, but a previous explicit selection must still resolve.
      northList = "recovered"
      yield* add("synthetic-model-id")
      const recovered = yield* eventually(models.available(), (xs) => xs.some((m) => m.name.startsWith("Recovered")))
      expect(recovered.map((m) => String(m.id)).toSorted()).toEqual(["Team/Trial:V2", "synthetic-model-id"])
      expect(chats()).toHaveLength(before)
      // Discovery is additive. Saving a listed ID preserves its catalog key.
      northList = "listed"
      yield* add("second-chat")
      const listed = yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "record"))
      expect(listed.map((m) => String(m.modelID)).toSorted()).toEqual([
        "Team/Trial:V2",
        "chat",
        "second-chat",
        "synthetic-model-id",
      ])
      expect(listed.find((m) => m.id === "second")?.experimental?.manual).toBe(true)
      const ids = ["Team/Trial:V2", "synthetic-model-id", "second-chat"]
      northList = "expired"
      expect((yield* add("Team/Trial:V2").pipe(Effect.flip)).message).toContain("401")
      expect(chats()).toHaveLength(before)
      expect(yield* ManualModels.list(kv)).toEqual(ids)
      for (const state of ["empty", "refused", "outage", "listed"] as const) {
        northList = state
        const prior = chats().length
        yield* add("Team/Trial:V2")
        expect(chats()).toHaveLength(prior + 1)
        expect(yield* ManualModels.list(kv)).toEqual(ids)
      }
      yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "second"))
      // A previously listed model retains its picker identity if it is saved while absent.
      northList = "outage"
      yield* add("chat")
      yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "record" && !!m.experimental?.manual))
      northList = "listed"
      yield* add("chat")
      yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "record" && m.name.startsWith("Chat")))
      // A new Chat name can equal an existing row ID. Never redirect a remembered pick.
      yield* add("record")
      const collision = yield* eventually(models.available(), (xs) => xs.some((m) => m.modelID === "record"))
      expect(collision.find((m) => m.id === "record")?.modelID).toBe(Model.ID.make("chat"))
      const key = collision.find((m) => m.modelID === "record")!.id
      expect(key).not.toBe(Model.ID.make("record"))
      expect(Model.Ref.parse(`cohere-north/${key}`).id).toBe(key)
      yield* integrations.connection.removeModel({ integrationID: north, model: "record" })
      yield* integrations.connection.removeModel({ integrationID: north, model: "chat" })
      // A renewed token for the same account restores the same IDs, even with an empty list.
      northList = "empty"
      yield* connect(north, "renewed-token", { authentication: "token" })
      expect(yield* ManualModels.list(kv)).toEqual(ids)
      yield* eventually(models.available(), (xs) => xs.length === 3)
      northList = "listed"
      yield* add("second-chat")
      yield* integrations.connection.removeModel({ integrationID: north, model: "second-chat" })
      expect(yield* ManualModels.list(kv)).toEqual(ids.slice(0, 2))
      yield* eventually(models.available(), (xs) => xs.some((m) => m.id === "second" && !m.experimental?.manual))
      const final = chats().length
      // Loss of the installation during discovery must prevent even a deliberate test message.
      loseReceipt = true
      expect((yield* add("test-blocked").pipe(Effect.result))._tag).toBe("Failure")
      expect(chats()).toHaveLength(final)
      return
    }
    if (scenario === "setup") {
      const attempt = yield* integrations.oauth.connect({
        integrationID: openai,
        methodID: Integration.MethodID.make("chatgpt-token-sharing"),
      })
      yield* integrations.oauth.cancel({ integrationID: openai, attemptID: attempt.attemptID })
      const params = new URL(attempt.url).searchParams
      expect(params.get("agent_name_hint")).toBe("OpenDiligence")
      expect(params.get("client_id")).toBe("dynamic_agent_client")
      expect((yield* connect("openai", "invalid").pipe(Effect.result))._tag).toBe("Failure")
      expect(Installation.current()?.state).toBe("setup")
      yield* connect("openai")
    }
    const choices = yield* eventually(models.available(), (xs) => xs.length >= 2)
    expect(choices.every((m) => m.providerID === "openai")).toBe(true)
    expect((yield* integrations.list()).map((i) => i.id)).toEqual([openai])
    expect((yield* connect("openai", "invalid").pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* connect("opencode").pipe(Effect.result))._tag).toBe("Failure")
    const saved = Installation.current()!.connection!
    const send = (
      resolved: ModelResolver.Resolved,
      target = url,
      key = "fixture-key",
      model: string = resolved.model.id,
      redirect = false,
    ) =>
      Effect.tryPromise(() =>
        resolved.fetch!(target, {
          method: "POST",
          headers: { authorization: "Bearer " + key, ...(redirect ? { "redirect-test": "yes" } : {}) },
          body: JSON.stringify({ model }),
        }),
      )
    const prior = yield* kv.get("prior-session")
    const session = prior ? yield* sessions.get(Session.ID.make(String(prior))) : yield* sessions.create({ location })
    yield* kv.set("prior-session", session.id)
    for (const model of choices.slice(0, 2)) {
      yield* sessions.switchModel({
        sessionID: session.id,
        model: Model.Ref.make({ providerID: model.providerID, id: model.id }),
      })
      const chat = yield* sessions.get(session.id)
      const resolved = yield* runner.resolve(chat, models.available, {
        kind: "primary",
        agent: chat.agent ?? Agent.defaultID,
      })
      yield* send(resolved)
    }
    const priorChild = yield* kv.get("prior-child")
    const child = priorChild
      ? yield* sessions.get(Session.ID.make(String(priorChild)))
      : yield* sessions.create({ parentID: session.id, model: (yield* sessions.get(session.id)).model })
    yield* kv.set("prior-child", child.id)
    expect(child.parentID).toBe(session.id)
    yield* send(
      yield* runner.resolve(child, models.available, { kind: "primary", agent: child.agent ?? Agent.defaultID }),
    )
    const resolved = yield* resolver.resolveModel(choices[0])
    // A tool of an MCP server that the user added runs in the app, like the app's own.
    Diligence.mcpTools.add("files_echo")
    const body = JSON.stringify({ model: resolved.model.id, tools: [{ type: "function", name: "files_echo" }] })
    expect(DiligenceSend.validBody(resolved.model, body)).toBe(true)
    const beforeTools = sent.length
    for (const tool of [{ type: "web_search" }, { type: "mcp" }, { type: "function", name: "browser" }]) {
      const result = yield* Effect.tryPromise(() =>
        resolved.fetch!(url, {
          method: "POST",
          headers: { authorization: "Bearer fixture-key" },
          body: JSON.stringify({ model: resolved.model.id, tools: [tool] }),
        }),
      ).pipe(Effect.result)
      expect(result._tag).toBe("Failure")
    }
    expect(sent).toHaveLength(beforeTools)
    const rejected = yield* Effect.promise(() =>
      resolved.fetch!(url, {
        method: "POST",
        headers: { authorization: "Bearer fixture-key", "echo-error": "yes" },
        body: JSON.stringify({ model: resolved.model.id }),
      }),
    )
    expect(rejected.status).toBe(401)
    expect(yield* Effect.promise(() => rejected.json())).toEqual({
      error: { message: Installation.replaceKey },
    })
    // Only the provider's own message says that the key works but not for this model.
    const refused = yield* Effect.promise(() =>
      resolved.fetch!(url, {
        method: "POST",
        headers: { authorization: "Bearer fixture-key", "model-refused": "yes" },
        body: JSON.stringify({ model: resolved.model.id }),
      }),
    )
    expect(refused.status).toBe(403)
    expect(yield* Effect.promise(() => refused.json())).toEqual({
      error: { message: "[redacted] has no access to this model" },
    })
    const altered = { ...choices[0], settings: { baseURL: "https://elsewhere.example" } }
    expect((yield* resolver.resolveModel(altered).pipe(Effect.result))._tag).toBe("Failure")
    for (const bad of [
      send(resolved, url + "/other"),
      send(resolved, url, "alternate"),
      send(resolved, url, "fixture-key", choices[1].id),
    ])
      expect((yield* bad.pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* send(resolved, url, "fixture-key", resolved.model.id, true).pipe(Effect.result))._tag).toBe(
      "Failure",
    )
    const alternate = yield* credentials.create({
      integrationID: openai,
      value: Credential.Key.make({ type: "key", key: "other" }),
    })
    expect((yield* send(resolved).pipe(Effect.result))._tag).toBe("Failure")
    const beforeAdd = sent.length
    expect(
      (yield* integrations.connection.addModel({ integrationID: openai, model: "gpt-5.4" }).pipe(Effect.result))._tag,
    ).toBe("Failure")
    expect(sent).toHaveLength(beforeAdd)
    yield* connect("openai")
    expect(yield* integrations.connection.active(openai)).toMatchObject({ id: saved.credentialID })
    yield* credentials.remove(alternate.id)
    yield* integrations.connection.remove(saved.credentialID)
    expect((yield* send(resolved).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* integrations.get(openai))?.metadata?.installation).toMatchObject({ state: "unavailable" })
    yield* eventually(models.available(), (xs) => !xs.length)
    const beforeRestore = sent.length
    restoring = true
    yield* connect("openai")
    const restored = yield* eventually(models.available(), (xs) => xs.length > 0)
    expect(sent.slice(beforeRestore).map((r) => r.url)).toEqual([list])
    // The key now lists only gpt-5.4. OpenCode's list stands all the same.
    expect(restored.map((model) => model.id)).toEqual(choices.map((model) => model.id))
    const current = yield* resolver.resolveModel(restored[0])
    const locked = yield* Effect.promise(() => Bun.file(file).text())
    expect(locked).not.toContain("fixture-key")
    expect(yield* Effect.promise(Installation.verified)).toBeDefined()
    const authorize = (base: string, key: string) =>
      Installation.authorize("openai", "key", base, key).pipe(Effect.result)
    expect((yield* authorize(saved.baseURL, "fixture-key"))._tag).toBe("Success")
    expect((yield* authorize(saved.baseURL, "other"))._tag).toBe("Failure")
    expect((yield* authorize("https://example.invalid/v1", "fixture-key"))._tag).toBe("Failure")
    // A syntactically valid new marker still lacks the original receipt.
    yield* Effect.promise(() => Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" })))
    expect(Installation.active()).toBeUndefined()
    expect(yield* Effect.promise(Installation.verified)).toBeUndefined()
    expect((yield* authorize(saved.baseURL, "fixture-key"))._tag).toBe("Failure")
    yield* Effect.promise(() => Bun.write(file, "{}"))
    expect((yield* send(current).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* connect("openai").pipe(Effect.result))._tag).toBe("Failure")
    yield* Effect.promise(() => Bun.write(file, locked))
    const posts = sent.filter((r) => r.method === "POST")
    expect(posts).toHaveLength(6)
    expect(
      posts.every(
        (r) => r.url === url && r.redirect === "error" && r.headers.get("authorization") === "Bearer fixture-key",
      ),
    ).toBe(true)
    expect(sent.every((r) => r.url === url || r.url === list)).toBe(true)
  }),
)

interface NorthRequest {
  model?: string
  file_ids?: string[]
  tools: { type: string; function?: { name: string } }[]
  messages: {
    role: string
    content?: string | { type: string; text?: string }[]
    tool_call_id?: string
    tool_calls?: { tool_call_id: string }[]
  }[]
}

function checkDiligence(request: NorthRequest, agent: string) {
  const system = plain(request.messages[0].content)
  expect(system).toContain(`You are the ${agent} agent`)
  expect(system).toContain("<system-update>")
  expect(system).toContain("<background-result>")
  expect(system).toMatch(/financial_model .*cross-check material .*missing.*app.*saved/i)
  expect(system).toMatch(/`read`.*`outputs`.*do not run macros.*change inputs.*reset the working copy/i)
  expect(system).toMatch(/`saved`.*`calculated`.*baseline.*`value`.*what-if/i)
  expect(system).toMatch(/missing or null baseline.*unverified/i)
  expect(system).toMatch(/My Files.*clause.*chart.*cite/i)
  expect(system).toMatch(/North Python.*CSV.*workbook/i)
  expect(system).toMatch(/calculator.*debt service.*IRR.*no file/i)
  expect(system).toMatch(/Excel.*cells.*formulas.*assumptions/i)
  expect(system).toMatch(/financial_model.*sensitivity.*LibreOffice.*private/i)
  expect(system).toMatch(/withhold.*never.*Python/i)
  const body = JSON.stringify(request)
  expect(body.match(/# Deal diligence/g)).toHaveLength(1)
  expect(body).not.toMatch(/codebase|coding agent|specific code|\*\.tsx?|shell commands|OPENCODE_TOOL_GUIDANCE/i)
}

const turns: NorthRequest[] = []
// What happened to an uploaded file, in order: how it starts, its ID when a question names it, and other calls on it.
const uploads: string[] = []
const files: Blob[] = []
const lookups: unknown[] = []
const defaults = [
  { type: "north_tool", north_tool: { name: "my_drive", options: { limit: 2 } } },
  { type: "north_tool", north_tool: { name: "python_interpreter" } },
]
const web = { type: "north_tool", north_tool: { name: "web_tools" } }
// A tool that North runs for the account's default agent.
const prices = { type: "north_tool", north_tool: { name: "mcp.example/prices" } }
// The tools of a lead whose deal has no selected files.
const withoutFiles = [
  "automation_create",
  "automation_delete",
  "automation_list",
  "automation_pause",
  "automation_resume",
  "automation_update",
  "calculator",
  "question",
  "read",
  "skill",
  "subagent",
]
const names = (turn: NorthRequest) => turn.tools.flatMap((tool) => tool.function?.name ?? [])
// North /v1/chat accepts a name, optional description and optional parameter map.
// These built-ins supply all three and describe object inputs, including tools with no arguments.
const decodeFunction = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.NonEmptyString,
    description: Schema.NonEmptyString,
    parameters: Schema.Struct({
      type: Schema.Literal("object"),
      properties: Schema.Record(Schema.String, Schema.Json),
      required: Schema.optional(Schema.Array(Schema.String)),
    }),
  }),
)
const parameters = (turn: NorthRequest, name: string) =>
  decodeFunction(turn.tools.find((tool) => tool.function?.name === name)?.function).parameters

function checkTypes(turn: NorthRequest) {
  function visit(node: unknown, path: string) {
    if (!isRecord(node)) return
    if (isRecord(node.properties)) {
      for (const [name, property] of Object.entries(node.properties)) {
        expect(property, path + "." + name).toHaveProperty("type")
        visit(property, path + "." + name)
      }
    }
    if (Array.isArray(node.anyOf)) node.anyOf.forEach((branch, i) => visit(branch, path + ".anyOf." + i))
    if (node.items) visit(node.items, path + ".items")
  }
  for (const name of names(turn)) visit(parameters(turn, name), name)
}

const violations: string[] = []
const plain = (content: NorthRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("")

// What one request carries after the instructions, without North's field names.
function window(turn: NorthRequest) {
  return turn.messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role,
      ...(message.tool_call_id ? { id: message.tool_call_id } : {}),
      ...(message.tool_calls ? { calls: message.tool_calls.map((call) => call.tool_call_id) } : {}),
      ...(message.content === undefined ? {} : { content: plain(message.content) }),
    }))
}

// A North deployment with no memory. It returns a new ID each time, refuses any reference to an earlier
// request, and can answer only from the messages in the request it is given.
async function chat(req: Request, init?: BunFetchRequestInit) {
  const body: NorthRequest = JSON.parse(await req.text())
  const start = body.file_ids && /<<<\w+ Page/.exec(JSON.stringify(body.messages))?.[0]
  if (body.file_ids && start) {
    uploads.push(...body.file_ids)
    if (JSON.stringify(body.tools) !== JSON.stringify(defaults)) violations.push("Unexpected scan tools")
    const content = `${start} 1>>>\nSigned by Ada`
    return Response.json({ conversation_id: "file", finish_reason: "COMPLETE", messages: [{ content }] })
  }
  // The app's lookup of the account's default agent: no agent, no model and nothing from a chat.
  if (body.model === undefined) {
    lookups.push(body)
    return Response.json({
      conversation_id: "default-chat",
      finish_reason: "COMPLETE",
      messages: [{ role: "assistant", content: "OK" }],
    })
  }
  turns.push(body)
  // Without this, Bun ends a request after five quiet minutes, whatever OpenCode allows.
  if (init?.timeout !== false) violations.push("request " + turns.length + " kept Bun's own timeout")
  await onReply?.(body)
  const references = ["conversation", "conversation_id", "stateless"].filter((key) => key in body)
  if (references.length) {
    violations.push("request " + turns.length + " sent " + references.join(", "))
    return Response.json({ message: "Unexpected " + references.join(", ") }, { status: 400 })
  }
  const conversation_id = "ignored-" + scenario + "-" + turns.length
  const reply = (message: object, finish_reason = "COMPLETE", usage?: object) =>
    Response.json({ conversation_id, finish_reason, messages: [{ role: "assistant", ...message }], usage })
  const final = body.messages.at(-1)
  const asked = body.messages.filter((message) => message.role === "user").map((message) => plain(message.content))
  const text = final?.role === "tool" ? asked.at(-1) + " results" : plain(final?.content)
  if (text === "Document only")
    return reply({ content: [{ type: "document", document: { data: { title: "Example" } } }] })
  if (text === "Image only")
    return reply({ content: [{ type: "image_url", image_url: { url: "https://example.invalid/omitted" } }] })
  if (text === "Lost reply") throw new DOMException("Timed out after sending", "TimeoutError")
  // A lost 200 body is uncertain, whereas a 401 status alone confirms rejection.
  if (text === "Lost body" || text === "Auth rejected")
    return new Response(
      new ReadableStream({ start: (controller) => controller.error(new Error("Connection reset")) }),
      { status: text === "Lost body" ? 200 : 401 },
    )
  if (text === "Token invalid")
    return Response.json(
      { error_code: "TOKEN_EXPIRED", message: "The session expired for rotated-token" },
      { status: 401 },
    )
  if (text === "Tool invalid") return Response.json(toolError, { status: 400 })
  if (text === "Forbidden")
    return Response.json(
      {
        error_code: "MODEL_NOT_ALLOWED",
        message: "Your group may not use this model",
        details: { input: "private document" },
      },
      { status: 403, headers: { "x-request-id": "denied-123" } },
    )
  if (text === "Read pair then forbidden results") return new Response(null, { status: 403 })
  if (text === "Bad gateway") return new Response(null, { status: 502 })
  if (text === "Gateway timeout") return new Response(null, { status: 504 })
  if (text === "Retry once" && turns.filter((turn) => plain(turn.messages.at(-1)?.content) === text).length === 1)
    return Response.json({ is_retryable: true, details: { retry_after_seconds: 0 } }, { status: 429 })
  if (text === "Retry later")
    return Response.json({ is_retryable: true, details: { retry_after_seconds: 60 } }, { status: 503 })
  if (text === "Switch rejected" || text === "Read pair then unprocessable results")
    return Response.json(
      {
        error_type: "invalid_request_error",
        error_code: "VALIDATION_ERROR",
        message: "Model unavailable",
        request_id: "fixture",
        status_code: 422,
        is_retryable: false,
        details: { field_errors: [{ field: "model", message: "Model unavailable", code: "unsupported" }] },
      },
      { status: 422 },
    )
  if (final?.role === "tool") {
    const settled = body.messages.slice(body.messages.findLastIndex((message) => message.role !== "tool") + 1)
    return reply({
      content: "Results " + settled.map((message) => plain(message.content).split("\n").at(-1)).join(" | "),
    })
  }
  if (!body.tools.length) return reply({ content: "## Objective\n- Atlas checkpoint" })
  if (["Read pair", "Child read", "Compare revenue in a.txt and b.txt."].includes(text) || /^Read pair then/.test(text))
    return reply(
      {
        tool_calls: ["a", "b"].map((name) => ({
          id: "database-" + name,
          tool_call_id: "read-" + name,
          state: "pending",
          function: {
            name: "read",
            arguments: JSON.stringify({ path: text === "Child read" && name === "a" ? "Fees/a.txt" : name + ".txt" }),
          },
        })),
      },
      "TOOL_CALL",
    )
  if (text === "You are a subagent spawned by another session.\nCheck arithmetic")
    return reply(
      {
        tool_calls: ["inline", "private"].map((id) => ({
          id: "database-" + id,
          tool_call_id: id,
          state: "pending",
          function: {
            name: "calculator",
            arguments: JSON.stringify(
              id === "inline" ? { code: "return 120 * 0.075" } : { code: "return input", source: "a.txt" },
            ),
          },
        })),
      },
      "TOOL_CALL",
    )
  if (text === "Start review" || text === "Delegate arithmetic")
    return reply(
      {
        tool_calls: [
          {
            id: "database-review",
            tool_call_id: "review-1",
            state: "pending",
            function: {
              name: "subagent",
              arguments: JSON.stringify({
                agent: "explore",
                description: "Trace the sources",
                prompt: text === "Delegate arithmetic" ? "Check arithmetic" : "Check evidence",
              }),
            },
          },
        ],
      },
      "TOOL_CALL",
    )
  if (text === "Ask first")
    return reply(
      {
        tool_calls: [
          {
            id: "database-ask",
            tool_call_id: "ask-1",
            state: "pending",
            function: {
              name: "question",
              arguments: JSON.stringify({
                questions: [
                  { question: "Which file?", header: "File", options: [{ label: "a.txt", description: "First" }] },
                ],
              }),
            },
          },
        ],
      },
      "TOOL_CALL",
    )
  if (["Read again", "Reuse call", "Read arrival", "Read scan", "Read complete PDF", "Read with OCR"].includes(text))
    return reply(
      {
        tool_calls: [
          {
            id: "database-again",
            tool_call_id: text === "Read again" ? "read-a-2" : "read-a",
            state: "pending",
            function: {
              name: "read",
              arguments: JSON.stringify({
                ...(text === "Read scan" && { pages: "1" }),
                ...(text === "Read with OCR" && { ocr: true }),
                path:
                  text === "Read scan" || text === "Read complete PDF" || text === "Read with OCR"
                    ? "scan.pdf"
                    : text === "Read arrival"
                      ? "Fees/new.txt"
                      : "a.txt",
              }),
            },
          },
        ],
      },
      "TOOL_CALL",
    )
  if (text === "Use prices")
    return Response.json({
      conversation_id,
      finish_reason: "COMPLETE",
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: "database-price",
              tool_call_id: "price-1",
              tool_id: prices.north_tool.name,
              function: { name: "prices", arguments: '{"ticker":"ATLS"}' },
              state: "result",
            },
          ],
        },
        { role: "tool", tool_call_id: "price-1", content: [{ type: "document", document: { data: { price: 42 } } }] },
        { role: "assistant", content: "Atlas trades at 42." },
      ],
    })
  const marker = /^Remember (.+)\.$/.exec(text)?.[1]
  if (marker) return reply({ content: "I will remember " + marker + "." })
  if (text === "Which marker?")
    return reply({
      content: (asked.map((item) => /^Remember (.+)\.$/.exec(item)?.[1]).find(Boolean) ?? "Unknown") + ".",
    })
  return reply(
    { content: "Answer to " + text },
    "COMPLETE",
    text === "Beacon follow-up" ? { tokens: { input_tokens: 51_000, output_tokens: 2 } } : undefined,
  )
}
