export * as DiligenceSend from "./send.js"
import { Zstd } from "#zstd"
import type { LanguageModel } from "@opencode/ai/effect"
import { Effect, Option, Schema } from "effect"
import { Integration } from "../integration.js"
import type { Credential } from "../credential.js"
import type { Model } from "../model.js"
import type { Provider } from "../provider.js"
import { NorthTools } from "./north-tools.js"
import { Installation } from "./installation.js"
import { mcpTools, toolNames } from "./scope.js"

// Keep only local function definitions in every wire format, including
// definitions recovered from history. Hosted search and remote MCP run at
// the provider, outside the local tool permission loop. North is the exception:
// only permitted definitions from the account’s agent may accompany local functions.
const local = new Set<string>(toolNames)
const name = Schema.String.check(Schema.makeFilter((name) => local.has(name) || mcpTools.has(name)))
const tool = Schema.Union([
  Schema.Struct({ type: Schema.Literal("function"), function: Schema.Struct({ name }) }),
  Schema.Struct({ type: Schema.Literal("function"), name }),
  Schema.Struct({ type: Schema.optionalKey(Schema.Never), name, input_schema: Schema.Unknown }),
])
const absent = Schema.optionalKey(Schema.Never)
const request = <S extends Schema.Decoder<unknown>>(tool: S) =>
  Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        model: Schema.optionalKey(Schema.String),
        tools: Schema.optional(Schema.Array(tool)),
        web_search_options: absent,
        mcp_servers: absent,
        connectors: absent,
        computer_use: absent,
      }),
    ),
  )
const decode = request(tool)
// North inherits the entire default agent if tools is absent, even when the request carries file IDs.
const north = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.String,
      file_ids: Schema.optionalKey(Schema.Array(Schema.NonEmptyString.check(Schema.isTrimmed()))),
      tools: Schema.Array(
        Schema.Union([
          Schema.Struct({ type: Schema.Literal("function"), function: Schema.Struct({ name }) }),
          Schema.Struct({
            type: Schema.Literal("north_tool"),
            north_tool: Schema.Struct({ name: Schema.NonEmptyString }),
          }),
        ]),
      ),
      agent: absent,
      agent_id: absent,
      web_search_options: absent,
      mcp_servers: absent,
      connectors: absent,
      computer_use: absent,
    }),
  ),
)

// GenerateContent puts the model in the URL. Accept the native function declaration
// format, rejecting hosted tools even when mixed into a local declaration group.
const gemini = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      contents: Schema.Array(Schema.Unknown),
      continuationToken: Schema.optionalKey(Schema.String),
      systemInstruction: Schema.optionalKey(Schema.Unknown),
      generationConfig: Schema.optionalKey(Schema.Unknown),
      safetySettings: Schema.optionalKey(Schema.Unknown),
      serviceTier: Schema.optionalKey(Schema.String),
      toolConfig: Schema.optionalKey(
        Schema.Struct({
          functionCallingConfig: Schema.Struct({
            mode: Schema.Literals(["AUTO", "NONE", "ANY"]),
            allowedFunctionNames: Schema.optionalKey(Schema.Array(name)),
          }),
        }),
      ),
      tools: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            functionDeclarations: Schema.Array(
              Schema.Struct({
                name,
                description: Schema.optionalKey(Schema.String),
                parametersJsonSchema: Schema.optionalKey(Schema.Unknown),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  { onExcessProperty: "error" },
)

// Converse also puts the model in the URL. Its hosted tools are `systemTool` entries, which match neither shape.
const converse = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      messages: Schema.Array(Schema.Unknown),
      toolConfig: Schema.optionalKey(
        Schema.Struct({
          tools: Schema.Array(
            Schema.Union([
              Schema.Struct({ toolSpec: Schema.Struct({ name }) }),
              Schema.Struct({ cachePoint: Schema.Unknown }),
            ]),
          ),
        }),
      ),
    }),
  ),
)

type Catalog = { readonly info: Provider.Info; readonly models: readonly Model.Info[] } | undefined

export function validBody(model: LanguageModel, body: string, northIntegrations = false) {
  if (model.api.name === "cohere-north") {
    const request = Option.getOrUndefined(north(body))
    if (!request || request.model !== model.id) return false
    const web = request.tools.some((tool) => tool.type === "function" && tool.function.name === "webfetch")
    return request.tools.every(
      (tool) => tool.type === "function" || NorthTools.permitted(tool.north_tool.name, northIntegrations, web),
    )
  }
  if (model.api.name === "generate-content") return Option.isSome(gemini(body))
  if (model.api.name === "converse") return Option.isSome(converse(body))
  const request = Option.getOrUndefined(decode(body))
  if (request && inPath(model)) return request.model === undefined || request.model === model.id
  return request?.model === model.id
}

// Vertex serves partner models at `…/models/<model>:streamRawPredict`.
const inPath = (model: LanguageModel) =>
  model.provider === "google-vertex" && (model.api.name === "messages" || model.api.name === "mistral-chat")

/**
 * Where a model is served. OpenCode's catalog gives a model its own address when it differs from its provider's, so the
 * default connection uses the catalog as it is. A custom address replaces the provider's API root.
 */
export function modelBase(connection: { providerID: string; baseURL: string }, provider: unknown, model?: unknown) {
  if (connection.providerID === "cohere-north") return connection.baseURL
  const root = Installation.defaultBase(connection.providerID, provider)
  const address = Installation.base(connection.providerID, model ?? provider)
  if (!root || !address) return connection.baseURL
  if (connection.baseURL === root) return address
  return address.startsWith(root + "/") ? connection.baseURL + address.slice(root.length) : connection.baseURL
}

/** The exact requests a model may send, given its address from `modelBase`. */
export function destinations(providerID: string, base: string, model: LanguageModel) {
  if (model.api.baseURL !== base) return []
  const api = model.api.name
  if (inPath(model)) return [base + "/" + model.id + ":streamRawPredict"]
  if (api === "converse") return [base + "/model/" + encodeURIComponent(model.id) + "/converse-stream"]
  // Azure OpenAI takes its API version on every request.
  const query = providerID === "azure" && new URL(base).hostname.endsWith(".openai.azure.com") ? "?api-version=v1" : ""
  if (providerID === "cohere-north") return api === "cohere-north" ? [base + "/v1/chat"] : []
  if (api === "cohere-chat") return [base + "/chat"]
  if (api === "generate-content" && /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(model.id))
    return [base + "/models/" + model.id + ":streamGenerateContent?alt=sse"]
  if (api === "responses") return [base + "/responses" + query, base + "/responses/compact" + query]
  if (api === "chat-completions" || api === "mistral-chat") return [base + "/chat/completions" + query]
  if (api === "messages") return [base + "/messages" + (providerID === "anthropic" ? "?beta=true" : "")]
  if (api === "interactions") return [base + "/interactions"]
  return []
}

/** Whether a request uploads a scan to North, checks on it or deletes it. A question then names it by its ID. */
const northFile = (base: string, request: Request) =>
  request.method === "POST"
    ? request.url === base + "/v1/files"
    : ["GET", "DELETE"].includes(request.method) && request.url.startsWith(base + "/v1/files/")

const external = "external"
const bearer = (headers: Headers) => (headers.get("authorization") ?? external).replace(/^Bearer /, "")

/** Whether a request carries the saved login and no other. */
function signed(headers: Headers, token: string, region?: string) {
  const auth = headers.get("authorization")
  const keys = ["x-api-key", "x-goog-api-key", "api-key"].flatMap((name) => headers.get(name) ?? [])
  if (token !== external)
    return auth ? auth === "Bearer " + token && !keys.length : keys.length === 1 && keys[0] === token
  // AWS, Azure or Google issued this for the saved profile, resource or project; OpenCode never holds the secret.
  if (!auth || keys.length) return false
  return region ? auth.startsWith("AWS4-HMAC-SHA256 ") && auth.includes(`/${region}/`) : /^Bearer \S/.test(auth)
}

export type GuardedFetch = typeof globalThis.fetch & { redactNorth?: (message: string, replacement?: string) => string }

// Both session preparation and direct generation pass Resolved.fetch to the HTTP executor.
// Re-read authorization here: a prepared background request can outlive its login or entitlement.
export function guarded(
  model: LanguageModel,
  selected: Model.Info,
  id: Credential.ID | undefined,
  credential: Credential.Value | undefined,
  integrations: Integration.Interface,
  models: Model.Interface,
  item: Catalog,
  roots: ReadonlySet<string> | undefined,
  send: typeof globalThis.fetch,
) {
  const saved = Installation.current()?.connection
  if (
    !saved ||
    saved.providerID !== selected.providerID ||
    saved.credentialID !== id ||
    model.provider !== saved.providerID ||
    String(model.id) !== (selected.modelID ?? selected.id)
  )
    return
  const login = Installation.loginSignal()
  // A North token from the desktop's browser can expire at any time and be replaced for the same account.
  const renewable = Installation.renewable(credential)
  const issued = new Set(credential?.type === "key" ? ["Bearer " + credential.key] : [])
  // Checked against the bundled catalog, not the address the model was prepared with.
  const known =
    item?.models.find((entry) => entry.id === selected.id) ??
    item?.models.find((entry) => (entry.modelID ?? entry.id) === String(model.id))
  // An account can serve models from more than one address, all worked out from what Connect saved.
  const base = roots
    ? [...roots].find((root) => root === model.api.baseURL)
    : modelBase(saved, item?.info.settings?.baseURL, known?.settings?.baseURL)
  const urls = base ? destinations(saved.providerID, base, model) : []
  if (!urls.length) return
  const current = Effect.gen(function* () {
    const latest = yield* models.get(selected.providerID, selected.id)
    if (!latest?.enabled || (latest.modelID ?? latest.id) !== String(model.id)) return
    const entry = yield* integrations.connection.active(Integration.ID.make(selected.providerID))
    if (entry?.type !== "credential" || entry.id !== id) return
    const value = yield* integrations.connection.resolve(entry)
    if (!value || !Installation.matches(selected.providerID, entry.id, value)) return
    if (value.type === "key") return value.key
    if (value.type === "oauth" && (!value.expires || value.expires > Date.now())) return value.access
    if (value.type === "external") return external
  })
  const authorized = Effect.gen(function* () {
    const token = yield* current
    if (!token || !(yield* Effect.promise(Installation.verified))) return
    return { token, additional: saved.providerID === "cohere-north" && (yield* integrations.northIntegrations) }
  })
  const guarded: GuardedFetch = Object.assign(
    async (input: Request | URL | string, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
      const file = saved.providerID === "cohere-north" && northFile(saved.baseURL, request)
      if (!file && (request.method !== "POST" || !urls.includes(request.url))) throw new Error(Installation.restore)
      // Inspect a decoded copy and forward the AI transport's original compressed bytes.
      const encoding = request.headers.get("content-encoding")
      if (encoding && (encoding !== "zstd" || saved.method !== "oauth")) throw new Error(Installation.restore)
      const body = encoding
        ? new TextDecoder().decode(await Zstd.decompress(await request.clone().bytes()))
        : file
          ? await request.clone().arrayBuffer()
          : await request.clone().text()
      if (typeof body === "string" && model.api.name !== "cohere-north" && !validBody(model, body))
        throw new Error("Choose a model available on the saved connection.")
      const exchange = async (request: Request) => {
        login.throwIfAborted()
        const auth = await Effect.runPromise(authorized, { signal: request.signal })
        const token = auth?.token
        login.throwIfAborted()
        const headers = request.headers
        // A renewal can replace the token this request was prepared with.
        if (renewable && token && issued.has(headers.get("authorization") ?? ""))
          headers.set("authorization", "Bearer " + token)
        if (
          !token ||
          !signed(headers, token, saved.account?.region) ||
          headers.has("openai-organization") ||
          headers.has("openai-project") ||
          headers.has("chatgpt-account-id")
        )
          throw new Error(Installation.restore)
        if (typeof body === "string" && model.api.name === "cohere-north" && !validBody(model, body, auth?.additional))
          throw new Error("Check the available North tools in Settings.")
        issued.add("Bearer " + token)
        const signal = AbortSignal.any([login, request.signal])
        // Bun ends a request after five quiet minutes. OpenCode's own header and chunk timeouts decide instead.
        const init: BunFetchRequestInit = { redirect: "error", signal, timeout: false }
        const response = await send(request, init).catch((error: unknown) => {
          login.throwIfAborted()
          throw error
        })
        const verified =
          !login.aborted &&
          !request.signal.aborted &&
          (await Effect.runPromise(Effect.promise(Installation.verified), { signal: request.signal }))
        login.throwIfAborted()
        if (request.signal.aborted || !verified) throw new Error(Installation.restore)
        return { token: token === external ? bearer(headers) : token, response }
      }
      const first = await exchange(request)
      // North rejects an expired token before it reads the question, so sending it again can't run it twice.
      const renewed =
        renewable && id && first.response.status === 401
          ? await Effect.runPromise(integrations.renew({ credentialID: id, rejected: first.token }), {
              signal: AbortSignal.any([login, request.signal]),
            }).catch((error: unknown) => {
              login.throwIfAborted()
              throw error
            })
          : undefined
      if (renewed) await first.response.body?.cancel().catch(() => undefined)
      const { token, response } = renewed
        ? await exchange(
            new Request(request.url, {
              method: request.method,
              headers: request.headers,
              body: request.method === "POST" ? body : undefined,
              signal: request.signal,
            }),
          )
        : first
      if (response.status >= 300 && response.status < 400)
        throw new Error("The installed provider cannot redirect a request.")
      if (response.ok) return response
      // Provider errors can echo credentials and become persisted session diagnostics.
      const headersOut = new Headers()
      const north = saved.providerID === "cohere-north"
      const names = ["content-type", "retry-after", "retry-after-ms", "x-should-retry"]
      if (north) names.push("x-request-id", "x-north-error-code")
      for (const name of names) {
        const value = response.headers.get(name)
        if (value && !value.includes(token)) headersOut.set(name, value)
      }
      const status = response.status
      // A broken diagnostic body must not turn a definite rejection into uncertain delivery.
      // A 403 can mean that the cloud account or API key may not use this model, and only the provider's message says so.
      const key = saved.method === "key" && saved.providerID !== "cohere-north"
      if (!north && (status === 401 || (status === 403 && !saved.account && !key))) {
        await response.body?.cancel().catch(() => undefined)
        return Response.json(
          { error: { message: Installation.credentialRecovery(saved) } },
          { status, headers: headersOut },
        )
      }
      const message = await response.text().catch(() => "")
      const text =
        !file && guarded.redactNorth
          ? guarded.redactNorth(message, "[REDACTED]")
          : message.replaceAll(token, "[redacted]")
      return new Response(text, { status, headers: headersOut })
    },
    { preconnect: send.preconnect },
  )
  // The model still holds its original key after renewal. A successful HTTP response can carry a North error.
  if (saved.providerID === "cohere-north")
    guarded.redactNorth = (message, replacement = "[redacted]") => {
      // A renewed token can contain the previous token.
      for (const auth of [...issued].sort((a, b) => b.length - a.length))
        message = message.replaceAll(auth.slice("Bearer ".length), replacement)
      return message
    }
  return guarded
}
