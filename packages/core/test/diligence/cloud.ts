import { afterAll, expect } from "bun:test"
import path from "node:path"
import { crc32 } from "node:zlib"
import { AI, ai, Message, ToolDefinition } from "@opencode/ai/effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Layer } from "effect"
import { App } from "@opencode/core/app"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { DiligenceSend } from "@opencode/core/diligence/send"
import { Installation } from "@opencode/core/diligence/installation"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Agent } from "@opencode/core/agent"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"

/** One connection each: what Connect is given, and the exact requests that may follow. No real account or key is used. */
type Scenario = {
  provider: string
  method: "key" | "device" | (string & {})
  answer?: Record<string, string>
  /** The model that confirms the sign-in, then another that must work without a further check. */
  models: [entered: string, other: string]
  /** Where each of those two is sent. */
  urls: [string, string]
  /** The only login each request may carry. */
  login: string | RegExp
  account: Record<string, string>
  /** An answer that names another account, which must never replace this one. */
  other?: Record<string, string>
  /** Setup lookups other than chat requests. */
  lookups?: string[]
}

const bedrock = "https://bedrock-runtime.eu-west-2.amazonaws.com"
const vertex = "https://europe-west4-aiplatform.googleapis.com/v1"
const sapChat = "https://api.ai.eu.example/v2/inference/deployments/d123/v2/completion"
const scenarios: Record<string, Scenario> = {
  "bedrock-key": {
    provider: "amazon-bedrock",
    method: "key",
    answer: { region: "eu-west-2" },
    models: ["global.anthropic.claude-haiku-4-5-20251001-v1:0", "openai.gpt-oss-120b"],
    urls: [
      `${bedrock}/model/global.anthropic.claude-haiku-4-5-20251001-v1%3A0/converse-stream`,
      "https://bedrock-mantle.eu-west-2.api.aws/v1/responses",
    ],
    login: "fixture-key",
    account: { region: "eu-west-2" },
    other: { region: "us-east-1" },
  },
  "bedrock-profile": {
    provider: "amazon-bedrock",
    method: "aws-profile",
    answer: { profile: "deals", region: "eu-west-2" },
    models: ["global.anthropic.claude-haiku-4-5-20251001-v1:0", "openai.gpt-oss-120b"],
    urls: [
      `${bedrock}/model/global.anthropic.claude-haiku-4-5-20251001-v1%3A0/converse-stream`,
      "https://bedrock-mantle.eu-west-2.api.aws/v1/responses",
    ],
    login: /^AWS4-HMAC-SHA256 Credential=AKIAFIXTURE\/\d{8}\/eu-west-2\/[\w-]+\/aws4_request, /,
    account: { profile: "deals", region: "eu-west-2" },
    other: { profile: "personal", region: "eu-west-2" },
  },
  "azure-key": {
    provider: "azure",
    method: "key",
    // People paste the address; only the resource name is kept.
    answer: { resourceName: "acme-deals" },
    models: ["my-deployment", "claude-opus-5-5"],
    urls: [
      "https://acme-deals.openai.azure.com/openai/v1/responses?api-version=v1",
      "https://acme-deals.services.ai.azure.com/anthropic/v1/messages",
    ],
    login: "fixture-key",
    account: { resourceName: "acme-deals" },
    other: { resourceName: "someone-else" },
    lookups: ["https://acme-deals.openai.azure.com/openai/deployments?api-version=2022-12-01"],
  },
  "azure-cli": {
    provider: "azure",
    method: "azure-cli",
    answer: { resourceName: "acme-deals" },
    models: ["my-deployment", "claude-opus-5-5"],
    urls: [
      "https://acme-deals.openai.azure.com/openai/v1/responses?api-version=v1",
      "https://acme-deals.services.ai.azure.com/anthropic/v1/messages",
    ],
    login: /^https:\/\/(cognitiveservices|ai)\.azure\.com\/\.default-token$/,
    account: { resourceName: "acme-deals" },
    other: { resourceName: "someone-else" },
    lookups: [
      "https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01",
      "https://acme-deals.openai.azure.com/openai/deployments?api-version=2022-12-01",
    ],
  },
  "vertex-key": {
    provider: "google-vertex",
    method: "key",
    models: ["gemini-4-carbon", "gemini-4-neon"],
    urls: [
      "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-4-carbon:streamGenerateContent?alt=sse",
      "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-4-neon:streamGenerateContent?alt=sse",
    ],
    login: "fixture-key",
    account: {},
  },
  "vertex-adc": {
    provider: "google-vertex",
    method: "google-adc",
    answer: { project: "acme-deals", location: "europe-west4" },
    models: ["gemini-4-carbon", "claude-opus-5@default"],
    urls: [
      `${vertex}beta1/projects/acme-deals/locations/europe-west4/publishers/google/models/gemini-4-carbon:streamGenerateContent?alt=sse`,
      `${vertex}/projects/acme-deals/locations/europe-west4/publishers/anthropic/models/claude-opus-5@default:streamRawPredict`,
    ],
    login: "google-token",
    account: { project: "acme-deals", location: "europe-west4" },
    other: { project: "someone-else", location: "europe-west4" },
  },
  databricks: {
    provider: "databricks",
    method: "key",
    answer: { DATABRICKS_HOST: "https://acme.cloud.databricks.com/" },
    models: ["databricks-gpt-5-2", "databricks-claude-opus-5-5"],
    urls: [
      "https://acme.cloud.databricks.com/ai-gateway/mlflow/v1/chat/completions",
      "https://acme.cloud.databricks.com/serving-endpoints/anthropic/v1/messages",
    ],
    login: "fixture-key",
    account: { DATABRICKS_HOST: "acme.cloud.databricks.com" },
    other: { DATABRICKS_HOST: "other.cloud.databricks.com" },
  },
  gitlab: {
    provider: "gitlab",
    method: "key",
    answer: { GITLAB_HOST: "https://gitlab.acme.example/" },
    models: ["claude-opus-5-5", "gpt-5.6-sol"],
    urls: [
      "https://cloud.gitlab.com/ai/v1/proxy/anthropic/v1/messages",
      "https://cloud.gitlab.com/ai/v1/proxy/openai/v1/responses",
    ],
    login: "short-lived",
    account: { GITLAB_HOST: "gitlab.acme.example" },
    other: { GITLAB_HOST: "gitlab.com" },
    lookups: ["https://gitlab.acme.example/api/v4/ai/third_party_agents/direct_access"],
  },
  watsonx: {
    provider: "watsonx",
    method: "key",
    answer: { WATSONX_REGION: "eu-de", WATSONX_PROJECT_ID: "deals" },
    models: ["openai/gpt-oss-120b", "ibm/granite-4-h-small"],
    urls: [
      "https://eu-de.ml.cloud.ibm.com/ml/v1/text/chat_stream?version=2026-04-20",
      "https://eu-de.ml.cloud.ibm.com/ml/v1/text/chat_stream?version=2026-04-20",
    ],
    login: "short-lived",
    account: { WATSONX_REGION: "eu-de", WATSONX_PROJECT_ID: "deals" },
    other: { WATSONX_REGION: "eu-de", WATSONX_PROJECT_ID: "other" },
    lookups: ["https://iam.cloud.ibm.com/identity/token"],
  },
  sap: {
    provider: "sap-ai-core",
    method: "key",
    answer: {
      AICORE_API_HOST: "https://api.ai.eu.example",
      AICORE_AUTH_HOST: "https://acme.authentication.example/",
      AICORE_CLIENT_ID: "sb-acme!b1|aicore!b2",
      AICORE_DEPLOYMENT_ID: "d123",
      AICORE_RESOURCE_GROUP: "deals",
    },
    models: ["anthropic--claude-4.6-opus", "gpt-5.5"],
    urls: [sapChat, sapChat],
    login: "short-lived",
    account: {
      AICORE_API_HOST: "api.ai.eu.example",
      AICORE_AUTH_HOST: "acme.authentication.example",
      AICORE_CLIENT_ID: "sb-acme!b1|aicore!b2",
      AICORE_DEPLOYMENT_ID: "d123",
      AICORE_RESOURCE_GROUP: "deals",
    },
    other: {
      AICORE_API_HOST: "api.ai.us.example",
      AICORE_AUTH_HOST: "acme.authentication.example",
      AICORE_CLIENT_ID: "sb-acme!b1|aicore!b2",
      AICORE_DEPLOYMENT_ID: "d123",
      AICORE_RESOURCE_GROUP: "deals",
    },
    lookups: ["https://acme.authentication.example/oauth/token"],
  },
  copilot: {
    provider: "github-copilot",
    method: "device",
    answer: { deploymentType: "github.com" },
    models: ["claude-sonnet-4.6", "gpt-5.4"],
    urls: ["https://api.business.githubcopilot.com/v1/messages", "https://api.business.githubcopilot.com/responses"],
    login: "github-token",
    account: {},
  },
}

const name = process.env.SCENARIO!
const scenario = scenarios[name]
const file = process.env.OPENDILIGENCE_INSTALLATION!
const providerID = Integration.ID.make(scenario.provider)
const sent: Request[] = []
const signIn = [
  "https://github.com/login/device/code",
  "https://github.com/login/oauth/access_token",
  "https://api.github.com/copilot_internal/user",
  "https://api.business.githubcopilot.com/models",
  "https://api.business.githubcopilot.com/meta",
]
const chats = () => sent.filter((request) => scenario.urls.includes(request.url))
afterAll(() => {
  // The stand-in answers every address, so anything sent elsewhere would otherwise pass unnoticed.
  const allowed = [...scenario.urls, ...(scenario.lookups ?? []), ...(name === "copilot" ? signIn : [])]
  expect(sent.map((request) => request.url).filter((url) => !allowed.includes(url))).toEqual([])
})

const events = (rows: readonly { type?: string; [key: string]: unknown }[]) =>
  new Response(
    rows.map((row) => `${row.type ? `event: ${row.type}\n` : ""}data: ${JSON.stringify(row)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  )
// AWS's binary event stream: lengths and their checksum, headers, the JSON body, then a checksum of it all.
function frame(type: string, body: object) {
  const headers = Buffer.concat(
    Object.entries({ ":message-type": "event", ":event-type": type, ":content-type": "application/json" }).map(
      ([name, value]) =>
        Buffer.concat([
          Buffer.from([name.length]),
          Buffer.from(name),
          Buffer.from([7, 0, value.length]),
          Buffer.from(value),
        ]),
    ),
  )
  const payload = Buffer.from(JSON.stringify(body))
  const number = (value: number) => {
    const out = Buffer.alloc(4)
    out.writeUInt32BE(value)
    return out
  }
  const lengths = Buffer.concat([number(headers.length + payload.length + 16), number(headers.length)])
  const message = Buffer.concat([lengths, number(crc32(lengths)), headers, payload])
  return Buffer.concat([message, number(crc32(message))])
}

/** "OK" in whichever format the address speaks. */
function reply(url: string) {
  if (url.endsWith("/converse-stream"))
    return new Response(
      Buffer.concat([
        frame("messageStart", { role: "assistant" }),
        frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "OK" } }),
        frame("contentBlockStop", { contentBlockIndex: 0 }),
        frame("messageStop", { stopReason: "end_turn" }),
      ]),
      { headers: { "content-type": "application/vnd.amazon.eventstream" } },
    )
  if (url.includes(":streamGenerateContent"))
    return events([{ candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }] }])
  if (url.endsWith("/messages") || url.endsWith(":streamRawPredict"))
    return events([
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], usage: {} } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ])
  if (url === sapChat)
    return events([
      {
        request_id: "1",
        final_result: { id: "1", choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] },
      },
    ])
  if (url.includes("/chat/completions") || url.includes("/chat_stream"))
    return events([{ id: "1", choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }])
  return events([
    { type: "response.output_item.added", item: { type: "message", id: "msg_1" } },
    { type: "response.output_text.delta", item_id: "msg_1", delta: "OK" },
    { type: "response.output_item.done", item: { type: "message", id: "msg_1" } },
    { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1 } } },
  ])
}

const copilotModel = (id: string, endpoint: string) => ({
  model_picker_enabled: true,
  id,
  name: id,
  version: id + "-2026-01-01",
  supported_endpoints: [endpoint],
  policy: { state: "enabled" },
  capabilities: {
    family: id,
    limits: { max_context_window_tokens: 200000, max_output_tokens: 16000, max_prompt_tokens: 100000 },
    supports: { streaming: true, tool_calls: true },
  },
})

function answer(url: string) {
  if (scenario.urls.includes(url)) return reply(url)
  if (url.endsWith("/direct_access"))
    return Response.json({ token: "short-lived", headers: { "x-gitlab-realm": "saas", "x-api-key": "from-reply" } })
  if (url.endsWith("/identity/token") || url.endsWith("/oauth/token"))
    return Response.json({ access_token: "short-lived", expires_in: 3600 })
  if (url.includes("/openai/deployments"))
    return Response.json({ data: [{ id: "claude-opus-5-5", model: "claude-opus-5-5", status: "succeeded" }] })
  if (url.endsWith("/login/device/code"))
    return Response.json({
      verification_uri: "https://github.com/login/device",
      user_code: "ABCD-1234",
      device_code: "fixture-device",
      interval: 1,
    })
  if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "github-token" })
  if (url.endsWith("/copilot_internal/user"))
    return Response.json({ chat_enabled: true, endpoints: { api: "https://api.business.githubcopilot.com" } })
  if (url.endsWith("githubcopilot.com/models"))
    return Response.json({
      data: [copilotModel("claude-sonnet-4.6", "/v1/messages"), copilotModel("gpt-5.4", "/responses")],
    })
  return new Response(null, { status: 404 })
}

const network = { down: false }
const record = async (input: Request | URL | string, init?: RequestInit) => {
  if (network.down) throw new TypeError("Unable to connect")
  const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
  sent.push(request)
  return answer(request.url)
}
// Copilot's sign-in uses fetch outside the HTTP layer. This file runs in its own process.
if (name === "copilot") globalThis.fetch = Object.assign(record, { preconnect: () => {} })

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      LayerNodePlatform.httpClient,
      Credential.node,
      Integration.node,
      Location.node,
      Model.node,
      ModelResolver.node,
      Plugin.node,
      PluginHooks.node,
      PluginSupervisor.node,
      Provider.node,
    ]),
    [
      App.node.replace(App.configured({ channel: "latest" })),
      Config.node.replace(Config.testLayer([])),
      Database.node.replace(Database.configured({ path: "shared.db" })),
      Global.node.replace(Global.layerWith({ data: path.dirname(file) })),
      Location.node.replace(tempLocationLayer),
      // The signed-in Azure CLI, which holds the login this app never sees.
      AppProcess.node.replace(
        Layer.effect(
          AppProcess.Service,
          Effect.gen(function* () {
            const processes = yield* AppProcess.Service
            return AppProcess.Service.of({
              ...processes,
              run: (command, options) => {
                if (command._tag !== "StandardCommand" || command.command !== "az")
                  return processes.run(command, options)
                const scope = command.args[command.args.indexOf("--scope") + 1]
                const token = { accessToken: `${scope}-token`, expires_on: Math.floor(Date.now() / 1000) + 3600 }
                return Effect.succeed({
                  command: "az",
                  exitCode: 0,
                  stdout: Buffer.from(JSON.stringify(token)),
                  stderr: Buffer.alloc(0),
                  stdoutTruncated: false,
                  stderrTruncated: false,
                })
              },
            })
          }),
        ).pipe(Layer.provide(AppNodeBuilder.build(AppProcess.node))),
      ),
      LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(record)),
    ],
  ),
)

// A signed-in gcloud: Google's own library exchanges the saved file for a token, here at a local stand-in.
const googleLogin = Effect.gen(function* () {
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        fetch: () =>
          Response.json({
            access_token: "google-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
          }),
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const directory = process.env.CLOUDSDK_CONFIG!
  yield* Effect.promise(() => Bun.write(path.join(directory, "subject"), "fixture"))
  yield* Effect.promise(() =>
    Bun.write(
      path.join(directory, "application_default_credentials.json"),
      JSON.stringify({
        type: "external_account",
        audience: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/fixture/providers/fixture",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: server.url.href + "token",
        credential_source: { file: path.join(directory, "subject") },
      }),
    ),
  )
})

const loginNames = ["authorization", "api-key", "x-api-key", "x-goog-api-key"]
const logins = (headers: Headers) => loginNames.filter((name) => headers.has(name))

it.live(name, () =>
  Effect.gen(function* () {
    yield* Plugin.awaitActivation
    if (scenario.method === "google-adc") yield* googleLogin
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const models = yield* Model.Service
    const resolver = yield* ModelResolver.Service
    const hooks = yield* PluginHooks.Service

    const connect = (input: { key?: string; answer?: Record<string, string> }) =>
      scenario.method === "key"
        ? integrations.connection.key({
            integrationID: providerID,
            key: input.key ?? "fixture-key",
            answer: input.answer,
          })
        : integrations.connection.external({
            integrationID: providerID,
            methodID: Integration.MethodID.make(scenario.method),
            answer: input.answer,
          })
    const device = Effect.gen(function* () {
      const attempt = yield* integrations.oauth.connect({
        integrationID: providerID,
        methodID: Integration.MethodID.make("device"),
        answer: scenario.answer,
      })
      return yield* eventually(
        integrations.oauth.status({ integrationID: providerID, attemptID: attempt.attemptID }),
        (value) => value.status !== "pending",
      )
    })

    expect((yield* integrations.get(providerID))?.methods.map((method) => method.type)).toContain(
      scenario.method === "key" ? "key" : scenario.method === "device" ? "oauth" : "external",
    )
    const [entered, second] = scenario.models
    if (scenario.method === "device") expect(yield* device).toMatchObject({ status: "complete" })
    if (scenario.method !== "device") {
      // Nothing is sent, or saved, until the person names a model to check with.
      expect((yield* connect({ answer: scenario.answer }).pipe(Effect.flip)).cause).toMatchObject({
        message: expect.stringMatching(/model/i),
      })
      expect(sent).toEqual([])
      network.down = true
      expect(
        (yield* connect({ answer: { ...scenario.answer, model: entered } }).pipe(Effect.flip)).cause,
      ).toMatchObject({
        message: expect.stringContaining("Couldn't reach"),
      })
      network.down = false
      expect(yield* credentials.all()).toEqual([])
      yield* connect({ answer: { ...scenario.answer, model: entered } })
      expect(chats().map((request) => request.url)).toEqual([scenario.urls[0]])
    }
    const saved = (yield* Effect.promise(Installation.verified))!.connection!
    expect(saved).toMatchObject({ providerID: scenario.provider, account: scenario.account })
    expect(scenario.urls[0].startsWith(saved.baseURL) || scenario.urls[1].startsWith(saved.baseURL)).toBeTrue()
    expect(yield* credentials.all()).toHaveLength(1)

    // Models this sign-in can't use are named, with the reason, both in Settings and when one is added by hand.
    const notice = integrations
      .get(providerID)
      .pipe(Effect.map((info) => (info?.metadata?.installation as { modelList?: string } | undefined)?.modelList))
    if (name === "vertex-key") {
      const text = yield* eventually(notice, (text) => text !== undefined)
      expect(text).toContain("need a Google sign-in")
      expect(text).toContain("Claude")
      expect(text).not.toContain("couldn't be loaded")
      const count = sent.length
      const refused = yield* integrations.connection
        .addModel({ integrationID: providerID, model: "claude-opus-5@default" })
        .pipe(Effect.flip)
      expect(refused.message).toContain("needs a Google sign-in")
      expect(sent).toHaveLength(count)
    }
    if (name === "vertex-adc")
      expect(yield* eventually(notice, (text) => text !== undefined)).toContain("not from europe-west4")

    const tools = [
      ToolDefinition.make({ name: "read", description: "Read a selected file", inputSchema: { type: "object" } }),
    ]
    const send = Effect.fnUntraced(function* (id: string) {
      const rows = yield* eventually(models.available(), (rows) => rows.some((row) => (row.modelID ?? row.id) === id))
      const resolved = yield* resolver.resolveModel(rows.find((row) => (row.modelID ?? row.id) === id)!)
      // As in a chat: OpenCode's plugins see each request before the check on where it goes.
      const hooked: typeof fetch = Object.assign(
        async (input: Request | URL | string, init?: RequestInit) => {
          const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
          const event = await Effect.runPromise(
            hooks.trigger("session", "http.request", {
              sessionID: Session.ID.make("ses_fixture"),
              agent: Agent.ID.make("build"),
              model: resolved.ref,
              kind: "primary",
              request,
              response: undefined,
            }),
          )
          return resolved.fetch!(event.request)
        },
        { preconnect: () => {} },
      )
      const reply = yield* ai
        .generate({ model: resolved.model, http: { fetch: hooked }, prompt: "synthetic", tools })
        .pipe(Effect.provide(AI.layer))
      expect(Message.text(reply.message)).toBe("OK")
      return resolved
    })
    const before = chats().length
    const resolved = yield* send(entered)
    yield* send(second)
    expect(
      chats()
        .slice(before)
        .map((request) => request.url),
    ).toEqual(scenario.urls)
    for (const request of chats())
      expect(logins(request.headers).map((name) => request.headers.get(name)!.replace("Bearer ", ""))).toEqual([
        typeof scenario.login === "string" ? scenario.login : expect.stringMatching(scenario.login),
      ])

    if (scenario.login === "short-lived") {
      // The saved key goes only to the sign-in address, and the question never does.
      for (const request of sent) {
        const chat = scenario.urls.includes(request.url)
        const body = yield* Effect.promise(() => request.clone().text())
        const all = JSON.stringify([...request.headers]) + body
        expect(all.includes("fixture-key")).toBe(!chat)
        expect(all.includes("synthetic") || all.includes("Reply OK")).toBe(chat)
      }
      // One sign-in serves every chat until its token expires.
      expect(sent.filter((request) => !scenario.urls.includes(request.url))).toHaveLength(1)
    }
    if (name === "gitlab") {
      expect(chats()[0].headers.get("anthropic-beta")).toContain("context-1m-2025-08-07")
      expect(chats()[0].headers.get("x-gitlab-realm")).toBe("saas")
    }
    if (name === "sap") {
      expect(chats()[0].headers.get("ai-resource-group")).toBe("deals")
      const body = yield* Effect.promise(() => chats().at(-1)!.clone().json())
      expect(body).toMatchObject({
        config: {
          stream: { enabled: true },
          modules: {
            prompt_templating: {
              model: { name: second },
              prompt: { tools: [{ function: { name: "read" } }] },
            },
          },
        },
      })
    }
    if (name === "watsonx") {
      const body = yield* Effect.promise(() => chats().at(-1)!.clone().json())
      expect(body).toMatchObject({ model_id: second, project_id: "deals", tools: [{ function: { name: "read" } }] })
      for (const field of ["model", "stream", "stream_options", "tool_choice"]) expect(body).not.toHaveProperty(field)
    }

    // Another address, another login, a hosted tool: none of them leave.
    const count = sent.length
    const good = chats().at(-2)!
    const body = yield* Effect.promise(() => good.clone().text())
    const attempt = (url: string, headers: Headers, body: string) =>
      Effect.tryPromise(() => resolved.fetch!(url, { method: "POST", headers, body })).pipe(Effect.flip)
    const swapped = new Headers(good.headers)
    swapped.set(logins(good.headers)[0], "Bearer another-login")
    if (scenario.method === "key" || scenario.method === "device") yield* attempt(good.url, swapped, body)
    const extra = new Headers(good.headers)
    extra.set(loginNames.find((name) => !good.headers.has(name))!, "Bearer another-login")
    yield* attempt(good.url, extra, body)
    yield* attempt(good.url.replace(new URL(good.url).host, "attacker.example"), good.headers, body)
    yield* attempt(good.url + "x", good.headers, body)
    expect(
      DiligenceSend.validBody(
        resolved.model,
        JSON.stringify({
          ...JSON.parse(body),
          tools: [{ type: "web_search" }],
          toolConfig: { tools: [{ systemTool: { name: "nova_grounding" } }] },
        }),
      ),
    ).toBeFalse()
    expect(sent).toHaveLength(count)

    // Only the same account can sign in again, and doing so keeps the saved connection.
    if (scenario.other) {
      yield* connect({ answer: { ...scenario.other, model: entered } }).pipe(Effect.flip)
      expect(sent).toHaveLength(count)
    }
    yield* integrations.connection.remove(saved.credentialID)
    if (scenario.method === "device") expect(yield* device).toMatchObject({ status: "complete" })
    if (scenario.method !== "device") yield* connect({ answer: { model: entered } })
    const again = (yield* Effect.promise(Installation.verified))!.connection!
    expect(again).toMatchObject({ credentialID: saved.credentialID, baseURL: saved.baseURL, account: scenario.account })
    yield* send(second)
  }),
)
