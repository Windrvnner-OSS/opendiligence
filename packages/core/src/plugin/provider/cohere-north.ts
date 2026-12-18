import { define } from "@opencode/plugin/effect/plugin"
import { Integration } from "@opencode/schema/integration"
import { Model } from "@opencode/schema/model"
import { Effect, Result, Stream } from "effect"
import { HttpClient } from "effect/http"
import { Bus } from "../../bus.js"
import { ManualModels } from "../../diligence/manual-models.js"
import { KV } from "../../kv.js"
import { SharedCache } from "../../shared-cache.js"
import { refused } from "./cohere-north-auth.js"
import { discover, providerID, northModelsKey } from "./cohere-north-discovery.js"
import { normalizeNorthURL } from "./cohere-north-url.js"
import { activeCredential } from "./credential-settings.js"
import { ProviderRefresh } from "./refresh.js"

export { model } from "./cohere-north-chat.js"

const integrationID = Integration.ID.make(providerID)
const name = "Cohere North"

export const CohereNorthPlugin = define({
  id: "opencode.provider.cohere-north",
  effect: Effect.fn(function* (ctx) {
    const client = yield* HttpClient.HttpClient
    const cache = yield* SharedCache.Service
    const kv = yield* KV.Service
    const bus = yield* Bus.Service
    yield* ctx.integration.transform((editor) => {
      editor.update(integrationID, (item) => {
        item.name = name
      })
      editor.method.update({
        integrationID,
        method: {
          type: "key",
          label: "Bearer token",
          form: [
            {
              key: "baseURL",
              title: "North instance URL",
              description:
                "Enter the HTTPS deployment URL, including any prefix. A final /api is optional. Do not use the /developer page or an operation URL such as /v1/chat.",
              type: "string",
              format: "uri",
              pattern: "^https://\\S+$",
              required: true,
            },
            {
              type: "string",
              key: "authentication",
              title: "How would you like to connect?",
              required: true,
              options: [
                { value: "token", label: "Paste API token" },
                { value: "password", label: "Email and password (requires basic authentication)" },
              ],
            },
            {
              type: "string",
              key: "email",
              title: "Email",
              format: "email",
              required: true,
              when: [{ key: "authentication", op: "eq", value: "password" }],
            },
          ],
        },
      })
    })

    const active = ctx.integration.connection.active(integrationID)
    const inventory = yield* ProviderRefresh.start({
      integrationID,
      active,
      initial: undefined as
        | {
            baseURL: string
            models: Effect.Success<ReturnType<typeof discover>>
            manual: readonly string[]
            connection: NonNullable<Effect.Success<typeof active>>
          }
        | undefined,
      reload: ctx.provider.reload(),
      load: Effect.fn("North.refresh")(function* (_, options) {
        const { connection, credential } = yield* activeCredential(ctx, integrationID)
        const baseURL = normalizeNorthURL(credential?.metadata?.baseURL)
        if (connection?.type !== "credential" || credential?.type !== "key" || !baseURL)
          return { connection, value: undefined }
        const listed = yield* cache
          .get({
            key: northModelsKey(baseURL, connection.id, credential.key),
            ...options,
            load: discover(baseURL, credential.key).pipe(Effect.provideService(HttpClient.HttpClient, client)),
            keep: () => false,
          })
          .pipe(Effect.result)
        const saved = yield* ManualModels.list(kv)
        // A complete list or a refusal settles which entered IDs this login may use, and stays
        // settled through a later outage. During an outage the entered IDs are all there is.
        const manual = Result.isSuccess(listed)
          ? saved.filter((id) => listed.success.some((model) => model.modelID === id))
          : refused(listed.failure) && listed.failure.status === 403
            ? []
            : saved
        if (manual.length !== saved.length) yield* ManualModels.save(kv, manual)
        if (Result.isSuccess(listed)) return { connection, value: { baseURL, models: listed.success, manual, connection } }
        if (refused(listed.failure) || !manual.length) return { connection, value: undefined }
        return { connection, value: { baseURL, models: [], manual, connection } }
      }),
    })
    // An entered ID added or removed in Settings reaches every Location.
    yield* bus.subscribe(Integration.Event.Updated).pipe(
      Stream.runForEach(() => inventory.refresh),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* ctx.provider.transform((editor) => {
      const state = inventory.current
      if (!state) return
      editor.add({
        info: {
          id: providerID,
          integrationID,
          name,
          activation: "auto",
          package: "@opencode/core/plugin/provider/cohere-north",
          settings: { baseURL: state.baseURL },
        },
        models: [
          ...state.models,
          ...state.manual.filter((id) => !state.models.some((model) => model.modelID === id)).map(entered),
        ],
        sourceConnection: state.connection,
      })
    })
  }),
})

// Only the provider can establish an entered ID's limits, price and tools: keep it to plain text.
function entered(id: string): Model.Info {
  return {
    ...Model.Info.default(providerID, Model.ID.make(id)),
    capabilities: { tools: false, input: ["text"], output: ["text"] },
    experimental: { manual: true },
  }
}
