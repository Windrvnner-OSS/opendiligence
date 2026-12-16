import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { SharedCache } from "../../shared-cache.js"
import type { PluginInternal } from "../internal.js"
import { accountModels, keyBases } from "./account-model-discovery.js"
import { ProviderRefresh } from "./refresh.js"

// A bundled model definition describes the protocol. Only the provider can say which models this key may use.
export const AccountModelsPlugin = define({
  id: "opencode.provider.account-models",
  effect: Effect.fn(function* (ctx) {
    const cache = yield* SharedCache.Service
    const http = yield* HttpClient.HttpClient
    for (const integrationID of Object.keys(keyBases)) {
      const active = ctx.integration.connection.active(integrationID)
      const listed = yield* ProviderRefresh.start({
        integrationID,
        active,
        initial: undefined as
          | { connection: NonNullable<Effect.Success<typeof active>>; ids: ReadonlySet<string> }
          | undefined,
        reload: ctx.provider.reload(),
        load: Effect.fnUntraced(function* (_, options) {
          const connection = yield* active
          if (connection?.type !== "credential" || connection.method !== "key")
            return { connection, value: undefined, poll: false }
          const credential = yield* ctx.integration.connection
            .resolve(connection)
            .pipe(Effect.orElseSucceed(() => undefined))
          if (credential?.type !== "key") return { connection, value: undefined }
          const ids = yield* cache
            .get({
              key: `account-models:${integrationID}:${connection.id}:${SharedCache.fingerprint(credential.key)}`,
              ...options,
              keep: () => false,
              load: accountModels(integrationID, credential.key).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            })
            .pipe(Effect.orElseSucceed(() => undefined))
          return { connection, value: ids && { connection, ids } }
        }),
      })
      yield* ctx.provider.transform((providers) => {
        const item = providers.get(integrationID)
        // ChatGPT sign-in already supplies an account-bound model list.
        if (!item || item.sourceConnection) return
        const current = listed.current
        providers.add({
          info: item.provider,
          models: Array.from(item.models.values()).filter((model) => current?.ids.has(model.id)),
          sourceConnection: current?.connection,
        })
      })
    }
  }),
} satisfies PluginInternal.InternalPlugin)
