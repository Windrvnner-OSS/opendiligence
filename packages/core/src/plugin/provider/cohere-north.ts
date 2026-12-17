import { define } from "@opencode/plugin/effect/plugin"
import { Integration } from "@opencode/schema/integration"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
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
            connection: NonNullable<Effect.Success<typeof active>>
          }
        | undefined,
      reload: ctx.provider.reload(),
      load: Effect.fn("North.refresh")(function* (_, options) {
        const { connection, credential } = yield* activeCredential(ctx, integrationID)
        const baseURL = normalizeNorthURL(credential?.metadata?.baseURL)
        if (connection?.type !== "credential" || credential?.type !== "key" || !baseURL)
          return { connection, value: undefined }
        const models = yield* cache
          .get({
            key: northModelsKey(baseURL, connection.id, credential.key),
            ...options,
            load: discover(baseURL, credential.key).pipe(Effect.provideService(HttpClient.HttpClient, client)),
            keep: () => false,
          })
          .pipe(Effect.orElseSucceed(() => undefined))
        return { connection, value: models && { baseURL, models, connection } }
      }),
    })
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
    })
  }),
})
