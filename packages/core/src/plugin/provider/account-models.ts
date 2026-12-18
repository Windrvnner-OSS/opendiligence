import { define } from "@opencode/plugin/effect/plugin"
import { AI, ai } from "@opencode/ai/effect"
import { Effect, Result, Stream } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { Credential } from "../../credential.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { Installation, keyBases } from "../../diligence/installation.js"
import { ManualModels } from "../../diligence/manual-models.js"
import { Integration } from "../../integration.js"
import { KV } from "../../kv.js"
import { ModelResolver } from "../../model-resolver.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { setupModels } from "../models-dev.js"
import { SharedCache } from "../../shared-cache.js"
import type { PluginInternal } from "../internal.js"
import { accountModels, accountModelsKey } from "./account-model-discovery.js"
import { ProviderRefresh } from "./refresh.js"

// A bundled model definition describes the protocol. Only the provider can say which models this key may use.
export const AccountModelsPlugin = define({
  id: "opencode.provider.account-models",
  effect: Effect.fn(function* (ctx) {
    const cache = yield* SharedCache.Service
    const http = yield* HttpClient.HttpClient
    const send = yield* FetchHttpClient.Fetch
    const kv = yield* KV.Service
    const bus = yield* Bus.Service
    // Each provider's catalog definition, as the provider fold last saw it, routes a test message.
    const routes = new Map<string, { readonly provider: Provider.Info; readonly models: readonly Model.Info[] }>()
    // One deliberate `Reply OK` on the model's own route: no history, files, tools, retry or fallback.
    const test = (provider: string, key: string, model: string) =>
      Effect.gen(function* () {
        const item = routes.get(provider)
        const info =
          item?.models.find((entry) => (entry.modelID ?? entry.id) === model) ??
          ManualModels.record(provider, model)
        const language = yield* ModelResolver.fromCatalogModel(
          {
            ...info,
            package: info.package ?? item?.provider.package,
            settings: Provider.mergeOverlay(item?.provider.settings, Provider.modelSettings(info.settings)),
          },
          Credential.Key.make({ type: "key", key }),
        )
        const fetch: typeof globalThis.fetch = Object.assign(
          (input: Request | URL | string, init?: RequestInit) => send(input, { ...init, redirect: "error" }),
          { preconnect: send.preconnect },
        )
        const reply = yield* ai
          .text({ model: language, prompt: "Reply OK", maxTokens: 16, http: { fetch } })
          .pipe(Effect.provide(AI.layer))
        if (!reply.trim()) return yield* Effect.fail(new Error())
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.timeout("20 seconds"),
        // A provider's error can echo the key; say only what the user can act on.
        Effect.mapError(
          () => new Error(`${model} did not return a complete reply. Check the model ID and try again.`),
        ),
      )
    if (Installation.desktop) {
      const usable = yield* setupModels
      const config = yield* Config.Service
      const integrations = yield* Integration.Service
      yield* integrations.transform((editor) =>
        editor.checkSetup(
          Effect.fnUntraced(function* (provider, value, ids, model) {
            // Match the proposed account before activation. decision() also checks the
            // installation, which cannot allow use until the setup grant is consumed.
            const policies = ManagedPolicy.statements(yield* config.entries())
            const account = ManagedPolicy.integrationResource(provider, ManagedPolicy.account(value))
            const denied = [
              ManagedPolicy.match(policies, "provider.use", provider),
              ManagedPolicy.match(policies, "integration.use", account),
            ].find((policy) => policy?.effect === "deny")
            if (denied) return yield* Effect.fail(new Error(denied.message))
            const free = value.metadata?.allowFreeModels === true || Installation.free()
            if (model !== undefined) {
              // Unknown cost never implies free: an OpenCode ID needs the catalog's routing and pricing.
              if (provider === "opencode" && !usable(provider, (item) => (item.modelID ?? item.id) === model, free))
                return yield* Effect.fail(
                  new Error(
                    `OpenCode has no known routing and pricing for ${model}.` +
                      (free ? "" : " Free models need “Allow OpenCode free models”."),
                  ),
                )
              // A listed ID is confirmed. North and ChatGPT confirm their own.
              if (ids || value.type !== "key" || !Object.hasOwn(keyBases, provider)) return
              return yield* test(provider, value.key, model)
            }
            // North and ChatGPT validate their own native model lists.
            if (!ids) return
            if (usable(provider, (model) => ids.has(model.id), free)) return
            const hint =
              provider === "opencode" && !free
                ? "Check model access or select “Allow OpenCode free models”."
                : "Check model access or choose another connection."
            const error = new Error("No usable chat models are available. " + hint)
            // The key lists models the catalog lacks. OpenCode needs the catalog's routing and pricing.
            return yield* Effect.fail(provider === "opencode" ? error : ManualModels.offer(error, "connect"))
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
          | {
              connection: NonNullable<Effect.Success<typeof active>>
              ids?: ReadonlySet<string>
              manual: readonly string[]
            }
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
              key: accountModelsKey(integrationID, connection.id, credential.key),
              ...options,
              keep: () => false,
              load: accountModels(integrationID, credential.key).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            })
            .pipe(Effect.result)
          const manual = yield* ManualModels.settle(
            kv,
            Result.isSuccess(ids) ? (id) => ids.success.has(id) : ids.failure,
          )
          if (Result.isSuccess(ids)) return { connection, value: { connection, ids: ids.success, manual } }
          // During an outage the entered IDs are all there is.
          if (ManualModels.refused(ids.failure) || !manual.length) return { connection, value: undefined }
          return { connection, value: { connection, manual } }
        }),
      })
      // An entered ID added or removed in Settings reaches every Location.
      yield* bus.subscribe(Integration.Event.Updated).pipe(
        Stream.runForEach(() => listed.refresh),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* ctx.provider.transform((providers) => {
        const item = providers.get(integrationID)
        // ChatGPT sign-in already supplies an account-bound model list.
        if (!item || item.sourceConnection) return
        const current = listed.current
        const catalog = Array.from(item.models.values())
        routes.set(integrationID, { provider: item.provider, models: catalog })
        const shown = catalog.filter((model) => current?.ids?.has(model.modelID ?? model.id))
        const entered = (current?.manual ?? []).flatMap((id) => {
          if (shown.some((model) => (model.modelID ?? model.id) === id)) return []
          const known = catalog.find((model) => (model.modelID ?? model.id) === id)
          if (known) return [ManualModels.mark(known)]
          return integrationID === "opencode" ? [] : [ManualModels.record(integrationID, id)]
        })
        providers.add({
          info: item.provider,
          models: [...shown, ...entered],
          sourceConnection: current?.connection,
        })
      })
    }
  }),
} satisfies PluginInternal.InternalPlugin)
