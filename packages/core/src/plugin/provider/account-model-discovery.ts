import { App } from "../../app.js"
import { Installation, keyBases } from "../../diligence/installation.js"
import { SharedCache } from "../../shared-cache.js"
import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

export const accountModelsKey = (provider: string, id: string, key: string) =>
  `account-models:${provider}:${id}:${SharedCache.fingerprint(key)}`

// An overloaded provider or one with an outage says nothing about the key.
const rejected = (status: number) =>
  Object.assign(
    new Error(
      `Could not list models (HTTP ${status}).` +
        (status === 429 || status >= 500 ? "" : " Check the API key and its model access."),
    ),
    { status },
  )

const GooglePage = Schema.Struct({
  models: Schema.Array(Schema.Struct({ name: Schema.NonEmptyString })),
  nextPageToken: Schema.optional(Schema.String),
})

const CoherePage = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      endpoints: Schema.optional(Schema.Array(Schema.String)),
      is_deprecated: Schema.optional(Schema.Boolean),
    }),
  ),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
})

// https://docs.merge.dev/merge-gateway/api-overview/models/list
const MergePage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      model: Schema.NonEmptyString,
      aliases: Schema.optional(Schema.Array(Schema.Struct({ model: Schema.String }))),
      access_required: Schema.optional(Schema.Boolean),
    }),
  ),
  next_cursor: Schema.optional(Schema.NullOr(Schema.String)),
})

const Page = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString })),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
})

// The authenticated OpenCode inference list excludes the workspace's other connected providers.
export const accountModels = Effect.fn("AccountModels.list")(
  function* (providerID: string, key: string, candidate?: Installation.Connection, app = App.make()) {
    const selected = candidate ?? Installation.current()?.connection
    const base =
      selected?.providerID === providerID
        ? selected.baseURL
        : Object.hasOwn(keyBases, providerID)
          ? keyBases[providerID as keyof typeof keyBases]
          : undefined
    if (!base || !key.trim()) return yield* Effect.fail(new Error("Select a supported provider and enter an API key."))
    const merge = providerID === "merge-gateway"
    if (!Object.hasOwn(keyBases, providerID) && !merge && providerID !== "google" && providerID !== "cohere") {
      // Use the same pagination and catalog decoders as a configured OpenCode gateway.
      // Load after service activation to avoid a cycle through Integration.
      const { fetchModels, Rejected } = yield* Effect.promise(() => import("./discovery.js"))
      const router = providerID === "openrouter"
      const target = {
        baseURL: new URL(base),
        source: { format: router ? ("openrouter" as const) : ("openai" as const) },
        // MiniMax lists models for a Bearer key only at its OpenAI-style address, not beside its chat address.
        url: providerID.startsWith("minimax")
          ? base.replace(/(?:\/anthropic)?(?:\/v1)?$/, "/v1/models")
          : base + (router ? "/models/user?output_modalities=all" : "/models"),
      }
      const listed = yield* fetchModels(
        yield* HttpClient.HttpClient,
        target,
        { authorization: "Bearer " + key },
        app,
        Installation.authorize(providerID, "key", base, key, candidate),
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError((error) =>
          error instanceof Rejected
            ? rejected(error.status)
            : Installation.unreachable(error, "Could not list models. Check the API base URL and try again."),
        ),
      )
      return new Set(listed.filter((model) => model.chat !== false).map((model) => model.id))
    }
    const request =
      providerID === "google"
        ? HttpClientRequest.get(base + "/models").pipe(HttpClientRequest.setHeader("x-goog-api-key", key))
        : providerID === "anthropic"
          ? HttpClientRequest.get(base + "/models").pipe(
              HttpClientRequest.setHeaders({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
            )
          : HttpClientRequest.get(
              base + (providerID === "opencode" ? "/v1/models" : merge ? "/models?limit=500" : "/models"),
            ).pipe(HttpClientRequest.bearerToken(key))
    const ids = new Set<string>()
    const parameter =
      providerID === "google" ? "pageToken" : providerID === "cohere" ? "page_token" : merge ? "cursor" : "after_id"
    const pages = new Set<string>()
    let cursor: string | undefined
    do {
      yield* Installation.authorize(providerID, "key", base, key, candidate)
      const response = yield* HttpClient.execute(
        cursor ? HttpClientRequest.setUrlParam(request, parameter, cursor) : request,
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError((error) =>
          Installation.unreachable(error, "Could not reach this provider. Check the connection and try again."),
        ),
      )
      if (response.status !== 200) return yield* Effect.fail(rejected(response.status))
      if (providerID === "cohere") {
        const page = yield* HttpClientResponse.schemaBodyJson(CoherePage)(response).pipe(
          Effect.mapError(() => new Error("Invalid model list.")),
        )
        for (const model of page.models)
          if (!model.is_deprecated && (!model.endpoints || model.endpoints.includes("chat"))) ids.add(model.name)
        // A page of embedding models can precede the first chat model.
        cursor = page.next_page_token ?? undefined
        if (cursor && pages.has(cursor)) return yield* Effect.fail(new Error("Incomplete model list."))
        if (cursor) pages.add(cursor)
        continue
      }
      if (merge) {
        const page = yield* HttpClientResponse.schemaBodyJson(MergePage)(response).pipe(
          Effect.mapError(() => new Error("Invalid model list.")),
        )
        for (const item of page.data)
          if (!item.access_required) [item, ...(item.aliases ?? [])].forEach((entry) => ids.add(entry.model))
        cursor = page.next_cursor ?? undefined
        if (cursor && pages.has(cursor)) return yield* Effect.fail(new Error("Incomplete model list."))
        if (cursor) pages.add(cursor)
        continue
      }
      if (providerID === "google") {
        const page = yield* HttpClientResponse.schemaBodyJson(GooglePage)(response).pipe(
          Effect.mapError(() => new Error("Invalid model list.")),
        )
        const before = ids.size
        for (const model of page.models) ids.add(model.name.replace(/^models\//, ""))
        cursor = page.nextPageToken
        if (cursor && ids.size === before) return yield* Effect.fail(new Error("Incomplete model list."))
        continue
      }
      const page = yield* HttpClientResponse.schemaBodyJson(Page)(response).pipe(
        Effect.mapError(() => new Error("Invalid model list.")),
      )
      const before = ids.size
      page.data.forEach((model) => ids.add(model.id))
      if (!page.has_more) break
      if (providerID !== "anthropic" || !page.last_id || ids.size === before)
        return yield* Effect.fail(new Error("Incomplete model list."))
      cursor = page.last_id
    } while (cursor)
    return ids
  },
  Effect.timeout("15 seconds"),
  Effect.catchTag("TimeoutError", () => Effect.fail(new Error("Model discovery timed out."))),
)
