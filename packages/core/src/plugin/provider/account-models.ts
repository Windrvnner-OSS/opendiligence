import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { Config } from "../../config.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { Installation } from "../../diligence/installation.js"
import { ManualModels } from "../../diligence/manual-models.js"
import { Integration } from "../../integration.js"
import { setupModels } from "../models-dev.js"
import { SharedCache } from "../../shared-cache.js"
import type { PluginInternal } from "../internal.js"
import { accountModels, accountModelsKey, DiscoveryUnavailable } from "./account-model-discovery.js"
import { ProviderRefresh } from "./refresh.js"

// A bundled model definition describes the protocol. Only the provider can say which models this key may use.
export const AccountModelsPlugin = define({
  id: "opencode.provider.account-models",
  effect: Effect.fn(function* (ctx) {
    const cache = yield* SharedCache.Service
    const http = yield* HttpClient.HttpClient
    const integrations = yield* Integration.Service
    if (Installation.desktop) {
      const usable = yield* setupModels
      const config = yield* Config.Service
      yield* integrations.transform((editor) =>
        editor.checkSetup(
          Effect.fnUntraced(function* (provider, value, ids) {
            // Match the proposed account before activation. decision() also checks the
            // installation, which cannot allow use until the setup grant is consumed.
            const policies = ManagedPolicy.statements(yield* config.entries())
            const account = ManagedPolicy.integrationResource(provider, ManagedPolicy.account(value))
            const denied = [
              ManagedPolicy.match(policies, "provider.use", provider),
              ManagedPolicy.match(policies, "integration.use", account),
            ].find((policy) => policy?.effect === "deny")
            if (denied) return yield* Effect.fail(new Error(denied.message))
            // North and ChatGPT validate their own native model lists.
            if (!ids) return
            const free = value.metadata?.allowFreeModels === true
            if (usable(provider, (model) => ids.has(model.id), free)) return
            const hint =
              provider === "opencode" && !free
                ? "Check model access or select “Allow OpenCode free models”."
                : "Check model access or choose another connection."
            return yield* Effect.fail(new Error("No usable chat models are available. " + hint))
          }),
        ),
      )
    }
    for (const integrationID of Object.keys(Installation.keyBases)) {
      const active = ctx.integration.connection.active(integrationID)
      const listed = yield* ProviderRefresh.start({
        integrationID,
        active,
        initial: undefined as
          | { connection: NonNullable<Effect.Success<typeof active>>; ids: ReadonlySet<string>; manual: boolean }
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
          const saved = Installation.desktop ? ManualModels.read(credential) : []
          const listed = yield* cache
            .get({
              key: accountModelsKey(integrationID, connection.id, credential.key),
              ...options,
              keep: () => false,
              load: accountModels(integrationID, credential.key).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            })
            .pipe(
              // A healthy list is the account's answer, so an ID saved by hand that it leaves out is dropped.
              Effect.tap((ids) =>
                saved.every((id) => ids.has(id))
                  ? Effect.void
                  : integrations.retainModels({
                      integrationID: Integration.ID.make(integrationID),
                      keep: (id) => ids.has(id),
                    }),
              ),
              // Any other failure is the account's answer too, a refusal or an empty grant, and ends them all.
              Effect.catch((error) => {
                if (error instanceof DiscoveryUnavailable) return Effect.succeed(error)
                if (!saved.length) return Effect.succeed(undefined)
                return integrations
                  .retainModels({ integrationID: Integration.ID.make(integrationID), keep: () => false })
                  .pipe(Effect.as(undefined))
              }),
            )
          // Only while the list cannot be read do the IDs tested on this login stand in for it.
          const ids = listed instanceof DiscoveryUnavailable ? (saved.length ? new Set(saved) : undefined) : listed
          return { connection, value: ids && { connection, ids, manual: ids !== listed } }
        }),
      })
      if (Installation.desktop) yield* ProviderRefresh.onUpdate(integrationID, listed.refresh)
      yield* ctx.provider.transform((providers) => {
        const current = listed.current
        ManualModels.standing.delete(integrationID)
        if (current?.manual) ManualModels.standing.add(integrationID)
        const item = providers.get(integrationID)
        // ChatGPT sign-in already supplies an account-bound model list.
        if (!item || item.sourceConnection) return
        providers.add({
          info: item.provider,
          models: Array.from(item.models.values()).filter((model) => current?.ids.has(model.modelID ?? model.id)),
          sourceConnection: current?.connection,
        })
      })
    }
  }),
} satisfies PluginInternal.InternalPlugin)
