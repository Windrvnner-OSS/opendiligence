export * as DiligenceSend from "./send.js"
import { Zstd } from "#zstd"
import type { LanguageModel } from "@opencode/ai/effect"
import { Effect, Option, Schema } from "effect"
import { Integration } from "../integration.js"
import type { Credential } from "../credential.js"
import type { Model } from "../model.js"
import { Installation } from "./installation.js"
import { toolNames } from "./scope.js"

// Keep only local function definitions in every wire format, including
// definitions recovered from history. Hosted search and remote MCP run at
// the provider, outside the local tool permission loop.
const name = Schema.Literals(toolNames)
const tool = Schema.Union([
  Schema.Struct({ type: Schema.Literal("function"), function: Schema.Struct({ name }) }),
  Schema.Struct({ type: Schema.Literal("function"), name }),
  Schema.Struct({ type: Schema.optionalKey(Schema.Never), name, input_schema: Schema.Unknown }),
])
const absent = Schema.optionalKey(Schema.Never)
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.String,
      tools: Schema.optional(Schema.Array(tool)),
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

export function validBody(model: LanguageModel, body: string) {
  if (model.api.name === "generate-content") return Option.isSome(gemini(body))
  return Option.getOrUndefined(decode(body))?.model === model.id
}

// These gateways have two API roots on the same deployment. A custom base stays literal.
const gateways = new Map([
  ["zenmux", "https://zenmux.ai/api"],
  ["dothoosh", "https://gateway.dothoosh.com"],
  ["ofox", "https://api.ofox.ai"],
])

export function gatewayMessages(provider: string, base: string) {
  const root = gateways.get(provider)
  if (root && base === root + "/v1") return root + "/anthropic/v1"
}

export function destinations(connection: { providerID: string; baseURL: string }, model: LanguageModel) {
  const base = connection.baseURL
  const url = model.api.baseURL
  const api = model.api.name
  if (connection.providerID === "cohere-north") return url === base && api === "cohere-north" ? [base + "/v1/chat"] : []
  if (api === "cohere-chat") return connection.providerID === "cohere" && url === base ? [base + "/chat"] : []
  if (
    api === "generate-content" &&
    connection.providerID === "google" &&
    url === base &&
    /^[\w-][\w.-]*$/.test(model.id)
  )
    return [url + "/models/" + model.id + ":streamGenerateContent?alt=sse"]
  const zen = connection.providerID === "opencode"
  if (url === (zen ? base + "/openai/v1" : base)) {
    if (api === "responses") return [url + "/responses", url + "/responses/compact"]
    if (api === "chat-completions" || api === "mistral-chat") return [url + "/chat/completions"]
  }
  if (api === "messages" && zen && url === base + "/anthropic/v1") return [url + "/messages"]
  if (api === "messages" && connection.providerID === "github-copilot")
    return url === base + "/v1" ? [url + "/messages"] : []
  if (api === "messages" && connection.providerID === "anthropic" && url === base) return [url + "/messages?beta=true"]
  if (api === "messages" && !zen && url === (gatewayMessages(connection.providerID, base) ?? base))
    return [url + "/messages"]
  if (api === "interactions" && !zen && url === base) return [url + "/interactions"]
  if (api === "interactions" && zen && url === base + "/google/v1beta") return [url + "/interactions"]
  return []
}

// Both session preparation and direct generation pass Resolved.fetch to the HTTP executor.
// Re-read authorization here: a prepared background request can outlive its login or entitlement.
export function guarded(
  model: LanguageModel,
  selected: Model.Info,
  id: Credential.ID | undefined,
  credential: Credential.Value | undefined,
  integrations: Integration.Interface,
  models: Model.Interface,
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
  const urls = destinations(saved, model)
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
  })
  const authorized = Effect.gen(function* () {
    const token = yield* current
    if (token && (yield* Effect.promise(Installation.verified))) return token
  })
  // Renewal replaces the installation marker, then the token. A request that lands in between waits for both.
  const read = <A, E>(check: Effect.Effect<A | undefined, E>, signal: AbortSignal) =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (let tries = renewable ? 20 : 0; ; tries--) {
          const value = yield* check
          if (value || !tries || login.aborted) return value
          yield* Effect.sleep("50 millis")
        }
      }),
      { signal },
    )
  const guarded: typeof globalThis.fetch = Object.assign(
    async (input: Request | URL | string, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
      if (request.method !== "POST" || !urls.includes(request.url)) throw new Error(Installation.restore)
      // Inspect a decoded copy and forward the AI transport's original compressed bytes.
      const encoding = request.headers.get("content-encoding")
      if (encoding && (encoding !== "zstd" || saved.method !== "oauth")) throw new Error(Installation.restore)
      const body = encoding
        ? new TextDecoder().decode(await Zstd.decompress(await request.clone().bytes()))
        : await request.clone().text()
      if (!validBody(model, body)) throw new Error("Choose a model available on the saved connection.")
      const exchange = async (request: Request) => {
        login.throwIfAborted()
        const token = await read(authorized, request.signal)
        login.throwIfAborted()
        const headers = request.headers
        // A renewal can replace the token this request was prepared with.
        if (renewable && token && issued.has(headers.get("authorization") ?? ""))
          headers.set("authorization", "Bearer " + token)
        const auth = headers.get("authorization")
        const key = headers.get("x-api-key") ?? headers.get("x-goog-api-key")
        if (
          !token ||
          (auth ? auth !== "Bearer " + token || key !== null : key !== token) ||
          headers.has("openai-organization") ||
          headers.has("openai-project") ||
          headers.has("chatgpt-account-id")
        )
          throw new Error(Installation.restore)
        issued.add("Bearer " + token)
        const signal = AbortSignal.any([login, request.signal])
        const response = await send(request, { redirect: "error", signal }).catch((error: unknown) => {
          login.throwIfAborted()
          throw error
        })
        const verified =
          !login.aborted &&
          !request.signal.aborted &&
          (await read(Effect.promise(Installation.verified), request.signal))
        login.throwIfAborted()
        if (request.signal.aborted || !verified) throw new Error(Installation.restore)
        return { token, response }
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
              body,
              signal: request.signal,
            }),
          )
        : first
      if (response.status >= 300 && response.status < 400)
        throw new Error("The installed provider cannot redirect a request.")
      if (response.ok) return response
      // Provider errors can echo credentials and become persisted session diagnostics.
      const headersOut = new Headers()
      for (const name of ["content-type", "retry-after", "retry-after-ms", "x-should-retry"]) {
        const value = response.headers.get(name)
        if (value && !value.includes(token)) headersOut.set(name, value)
      }
      const status = response.status
      // A broken diagnostic body must not turn a definite rejection into uncertain delivery.
      if (status === 401 || status === 403) {
        await response.body?.cancel().catch(() => undefined)
        return Response.json(
          { error: { message: Installation.credentialRecovery(saved) } },
          { status, headers: headersOut },
        )
      }
      const message = await response.text().catch(() => "")
      return new Response(message.replaceAll(token, "[redacted]"), { status, headers: headersOut })
    },
    { preconnect: send.preconnect },
  )
  return guarded
}
