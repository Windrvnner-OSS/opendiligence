import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SharedCache } from "../../shared-cache.js"
import { Effect, Result, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { ManualModels } from "../../diligence/manual-models.js"
import { connectionError } from "./cohere-north-auth.js"
import { normalizeNorthURL } from "./cohere-north-url.js"

export const northModelsKey = (baseURL: string, id: string, key: string) =>
  `cohere-north:${baseURL}:${id}:${SharedCache.fingerprint(key)}`

export const providerID = Provider.ID.make("cohere-north")
const Summary = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  display_name: Schema.String,
  provider: Schema.Struct({ name: Schema.String, instance: Schema.String }),
  context_length: Schema.optional(Schema.NullOr(Schema.Int)),
  max_tokens: Schema.optional(Schema.NullOr(Schema.Int)),
  supported_parameters: Schema.optional(Schema.Array(Schema.String)),
})
const Page = Schema.Struct({ data: Schema.Array(Summary), next_token: Schema.optional(Schema.NullOr(Schema.String)) })

export const discover = Effect.fn("North.discover")(
  function* (input: string, key: string) {
    const baseURL = normalizeNorthURL(input)
    if (!baseURL || !key)
      return yield* Effect.fail(new Error("Enter the North HTTPS deployment base and bearer token."))
    const request = HttpClientRequest.get(`${baseURL}/v2/models`).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeader("Content-Type", "application/json"),
      HttpClientRequest.bearerToken(key),
    )
    const seen = new Set<string>()
    const all: (typeof Summary.Type)[] = []
    let cursor: string | null | undefined
    do {
      const response = yield* HttpClient.execute(
        cursor ? HttpClientRequest.setUrlParam(request, "next_token", cursor) : request,
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError(() => new Error("Cannot reach Cohere North. Check the HTTPS deployment base.")),
      )
      if (response.status !== 200) return yield* Effect.fail(connectionError("model discovery", response.status))
      const page = yield* HttpClientResponse.schemaBodyJson(Page)(response).pipe(
        Effect.mapError(() => new Error("Invalid North model list.")),
      )
      all.push(...page.data)
      cursor = page.next_token
      if (cursor && seen.has(cursor)) return yield* Effect.fail(new Error("North repeated a model list page."))
      if (cursor) seen.add(cursor)
    } while (cursor)

    // ModelSummary.id is unique, but Chat takes the model name and has no provider-instance selector.
    const names = Object.groupBy(all, (item) => item.name)
    const ids = Object.groupBy(all, (item) => item.id)
    const unique = all.filter((item) => names[item.name]?.length === 1 && ids[item.id]?.length === 1)
    if (all.length && !unique.length)
      return yield* Effect.fail(new Error("No unambiguous North Chat models are available."))
    return unique.map((item): Model.Info => {
      const model = Model.Info.default(providerID, Model.ID.make(item.id))
      return {
        ...model,
        modelID: Model.ID.make(item.name),
        name: `${item.display_name || item.name} (${item.provider.instance || item.provider.name})`,
        limit: { context: item.context_length || model.limit.context, output: item.max_tokens || model.limit.output },
        // strict_tools is the optional strict mode, not a flag for ordinary function calling.
        capabilities: {
          tools: true,
          input: item.supported_parameters?.includes("vision") ? ["text", "image"] : ["text"],
          output: ["text"],
        },
      }
    })
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(new Error("North model discovery timed out.")),
  }),
)

const Text = Schema.Union([
  Schema.String,
  Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
])
const Reply = Schema.Struct({
  finish_reason: Schema.optional(Schema.String),
  messages: Schema.Array(Schema.Struct({ role: Schema.optional(Schema.String), content: Schema.optional(Schema.NullOr(Text)) })),
  error: Schema.optional(Schema.NullOr(Schema.Unknown)),
})

/**
 * Checks a model ID the list could not confirm with one hidden, non-streaming `Reply OK`: no
 * history, files, tools, conversation reference or retry. Only a complete, nonblank answer passes.
 */
export const probe = Effect.fn("North.probe")(
  function* (baseURL: string, key: string, model: string) {
    const response = yield* HttpClientRequest.post(`${baseURL}/v1/chat`).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.bearerToken(key),
      HttpClientRequest.bodyJsonUnsafe({
        model,
        messages: [{ role: "user", content: "Reply OK" }],
        tools: [],
        stream: false,
        visibility: "hidden",
        max_tokens: 16,
      }),
      HttpClient.execute,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.mapError(() => new Error("Cannot reach Cohere North. Check the HTTPS deployment base.")),
    )
    if (response.status !== 200) return yield* Effect.fail(connectionError("test message", response.status))
    const reply = yield* HttpClientResponse.schemaBodyJson(Reply)(response).pipe(
      Effect.mapError(() => new Error("Invalid North test reply.")),
    )
    const text = reply.messages
      .filter((message) => message.role !== "tool")
      .flatMap((message) =>
        typeof message.content === "string" ? [message.content] : (message.content ?? []).map((part) => part.text ?? ""),
      )
      .join("")
    if (reply.finish_reason !== "COMPLETE" || reply.error || !text.trim())
      return yield* Effect.fail(new Error(`${model} did not return a complete reply. Check the model ID and try again.`))
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(new Error("The North test message timed out.")),
  }),
)

/**
 * Confirms `model` for this login: a complete list must name it, a refusal stands, and only when
 * the list is unavailable does a test message decide. Without a model, a login that already
 * confirmed IDs (`saved`) may sign in during an outage. Returns the list when North sent one.
 */
export const confirm = Effect.fnUntraced(function* (
  baseURL: string,
  key: string,
  model: string | undefined,
  saved: boolean,
) {
  const listed = yield* Effect.result(discover(baseURL, key))
  if (Result.isSuccess(listed)) {
    if (model !== undefined && !listed.success.some((item) => item.modelID === model))
      return yield* Effect.fail(new Error(`North does not list ${model} for this login.`))
    return listed.success
  }
  if (ManualModels.refused(listed.failure)) return yield* Effect.fail(listed.failure)
  // Without its list, a login can still be used through a tested model ID.
  if (model === undefined && !saved) return yield* Effect.fail(ManualModels.offer(listed.failure, "test"))
  if (model !== undefined) yield* probe(baseURL, key, model)
})
