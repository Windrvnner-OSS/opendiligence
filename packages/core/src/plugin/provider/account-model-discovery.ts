import { keyBases } from "../../diligence/installation.js"
import { SharedCache } from "../../shared-cache.js"
import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

export const accountModelsKey = (provider: string, id: string, key: string) =>
  `account-models:${provider}:${id}:${SharedCache.fingerprint(key)}`

/**
 * The list could not be read at all: the provider was unreachable, timed out, answered with an outage status or sent
 * something that is not a list. Unlike a refusal or a valid empty list, it says nothing about what the login may use.
 */
export class DiscoveryUnavailable extends Error {}

/** Statuses that report an outage or a missing list route, never a decision about the login. */
export const unavailableStatus = (status: number) => [404, 408, 429].includes(status) || status >= 500

const Page = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString })),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
})

// The authenticated OpenCode inference list excludes the workspace's other connected providers.
export const accountModels = Effect.fn("AccountModels.list")(
  function* (providerID: string, key: string) {
    if (!Object.hasOwn(keyBases, providerID) || !key.trim())
      return yield* Effect.fail(new Error("Select a supported provider and enter an API key."))
    const base = keyBases[providerID as keyof typeof keyBases]
    const request =
      providerID === "anthropic"
        ? HttpClientRequest.get(base + "/models").pipe(
            HttpClientRequest.setHeaders({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
          )
        : HttpClientRequest.get(base + (providerID === "opencode" ? "/v1/models" : "/models")).pipe(
            HttpClientRequest.bearerToken(key),
          )
    const ids = new Set<string>()
    let cursor: string | undefined
    do {
      const response = yield* HttpClient.execute(
        cursor ? HttpClientRequest.setUrlParam(request, "after_id", cursor) : request,
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError(
          () => new DiscoveryUnavailable("Could not reach this provider. Check the connection and try again."),
        ),
      )
      if (response.status !== 200) {
        const message = `Could not list models (HTTP ${response.status}). Check the API key and its model access.`
        return yield* Effect.fail(
          unavailableStatus(response.status) ? new DiscoveryUnavailable(message) : new Error(message),
        )
      }
      const page = yield* HttpClientResponse.schemaBodyJson(Page)(response).pipe(
        Effect.mapError(() => new DiscoveryUnavailable("Invalid model list.")),
      )
      const before = ids.size
      page.data.forEach((model) => ids.add(model.id))
      if (!page.has_more) break
      if (providerID !== "anthropic" || !page.last_id || ids.size === before)
        return yield* Effect.fail(new Error("Incomplete model list."))
      cursor = page.last_id
    } while (cursor)
    if (!ids.size) return yield* Effect.fail(new Error("No models available for this API key. Check its model access."))
    return ids
  },
  Effect.timeout("15 seconds"),
  Effect.catchTag("TimeoutError", () => Effect.fail(new DiscoveryUnavailable("Model discovery timed out."))),
)
