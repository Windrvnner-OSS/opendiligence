import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { Installation } from "../../diligence/installation.js"
import { Integration } from "../../integration.js"
import { setupModels } from "../models-dev.js"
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
    const usable = Installation.desktop ? yield* setupModels : undefined
    const integrations = yield* Integration.Service
    for (const integrationID of Object.keys(keyBases)) {
      if (usable)
        yield* integrations.transform((editor) =>
          editor.method.update({
            integrationID: Integration.ID.make(integrationID),
            method: { type: "key" },
            hasChatModel: (ids, free) => usable(integrationID, (model) => ids.has(model.id), free),
          }),
        )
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
