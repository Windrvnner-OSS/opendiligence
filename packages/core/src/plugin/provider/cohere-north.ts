import { define } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Integration } from "@opencode/schema/integration"
import { Effect, Result } from "effect"
import { HttpClient } from "effect/http"
import { Installation } from "../../diligence/installation.js"
import { ManualModels } from "../../diligence/manual-models.js"
import { KV } from "../../kv.js"
import { SharedCache } from "../../shared-cache.js"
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
    yield* ctx.integration.transform((editor) => {
      editor.update(integrationID, (item) => {
        item.name = name
      })
      editor.method.update({
        integrationID,
        method: {
          type: "key",
          label: "API token",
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
                ...(Installation.desktop ? [{ value: "browser", label: "Sign in with the integrated browser" }] : []),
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
            keys?: ReadonlyMap<string, string>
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
        const answer = Result.isSuccess(listed) ? listed.success : listed.failure
        const manual = Installation.desktop ? yield* ManualModels.list(kv) : []
        if (answer instanceof Error && (!manual.length || ManualModels.unauthenticated(answer)))
          return { connection, value: undefined }
        const keys = Installation.desktop ? yield* ManualModels.northKeys(kv, answer, manual) : undefined
        const models =
          answer instanceof Error
            ? []
            : answer.map((model) => {
                const id = keys?.get(model.modelID ?? model.id)
                return id && id !== model.id ? { ...model, id: Model.ID.make(id) } : model
              })
        return { connection, value: { baseURL, models, manual, keys, connection } }
      }),
    })
    if (Installation.desktop) yield* ProviderRefresh.onModelEdit(inventory.refresh)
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
        models: state.models,
        sourceConnection: state.connection,
      })
      ManualModels.include(editor, providerID, state.manual, state.keys)
    })
  }),
})
