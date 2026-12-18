import { define } from "@opencode/plugin/effect/plugin"
import { AI, ai } from "@opencode/ai/effect"
import { Effect, Result } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Config } from "../../config.js"
import { Credential } from "../../credential.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { Installation, keyBases } from "../../diligence/installation.js"
import { DiligenceSend } from "../../diligence/send.js"
import { Flag } from "../../flag.js"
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
    const enabled = Installation.desktop && (yield* Flag.enabled("manual_models"))
    const catalog = Installation.desktop ? yield* setupModels : undefined
    // One deliberate `Reply OK` on the model's own route: no history, files, tools, retry or fallback.
    const test = (provider: string, key: string, model: string) =>
      Effect.gen(function* () {
        const item = catalog?.get(provider)
        const info: Model.Info =
          item?.models.find((entry) => (entry.modelID ?? entry.id) === model) ??
          Model.Info.default(Provider.ID.make(provider), Model.ID.make(model))
        const language = yield* ModelResolver.fromCatalogModel(
          {
            ...info,
            package: info.package ?? item?.info.package,
            settings: Provider.mergeOverlay(item?.info.settings, Provider.modelSettings(info.settings)),
          },
          Credential.Key.make({ type: "key", key }),
        )
        const baseURL = keyBases[provider as keyof typeof keyBases]
        const urls = DiligenceSend.destinations({ providerID: provider, baseURL }, language)
        let sent = false
        const fetch: typeof globalThis.fetch = Object.assign(
          async (input: Request | URL | string, init?: RequestInit) => {
            const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
            if (
              sent ||
              request.method !== "POST" ||
              !urls.includes(request.url) ||
              JSON.parse(await request.clone().text()).model !== model
            )
              throw new Error(Installation.restore)
            sent = true
            return send(request, { redirect: "error" })
          },
          { preconnect: send.preconnect },
        )
        const reply = yield* ai
          .text({ model: language, prompt: "Reply OK", maxTokens: 16, http: { fetch, encoding: "none" } })
          .pipe(Effect.provide(AI.layer))
        if (!reply.trim() || reply.trim() === "Reply OK") return yield* Effect.fail(new Error())
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.timeout("20 seconds"),
        // A provider's error can echo the key; say only what the user can act on.
        Effect.mapError(() => new Error(`${model} did not return a complete reply. Check the model ID and try again.`)),
      )
    if (catalog) {
      const { usable } = catalog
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
              const known = catalog.get(provider)?.models.find((m) => m.id === model)
              if (known && ((known.modelID ?? known.id) !== model || !known.enabled || !Model.isChat(known)))
                return yield* Effect.fail(new Error(`${model} is not an available chat model.`))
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
            if (usable(provider, (model) => ids.has(model.modelID ?? model.id), free)) return
            const hint =
              provider === "opencode" && !free
                ? "Check model access or select “Allow OpenCode free models”."
                : "Check model access or choose another connection."
            const error = new Error("No usable chat models are available. " + hint)
            // The key lists models the catalog lacks. OpenCode needs the catalog's routing and pricing.
            return yield* Effect.fail(
              provider === "opencode" || !enabled ? error : ManualModels.offer(error, "connect"),
            )
          }),
          enabled,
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
          const manual = enabled
            ? (yield* ManualModels.settle(kv, Result.isSuccess(ids) ? ids.success : ids.failure)).saved
            : []
          if (Result.isSuccess(ids)) return { connection, value: { connection, ids: ids.success, manual } }
          // During an outage the entered IDs are all there is.
          if (ManualModels.refused(ids.failure) || !manual.length) return { connection, value: undefined }
          return { connection, value: { connection, manual } }
        }),
      })
      if (enabled) yield* ProviderRefresh.onModelEdit(listed.refresh)
      yield* ctx.provider.transform((providers) => {
        const item = providers.get(integrationID)
        // ChatGPT sign-in already supplies an account-bound model list.
        if (!item || item.sourceConnection) return
        const current = listed.current
        const ids = current?.ids ?? new Set<string>()
        const manual = current?.manual ?? []
        providers.add({
          info: item.provider,
          models: Array.from(item.models.values()).filter((model) => {
            const id = model.modelID ?? model.id
            return (
              (!Installation.desktop || integrationID !== "opencode" || model.cost.length > 0) &&
              (ids.has(id) || (model.id === id && manual.includes(id)))
            )
          }),
          sourceConnection: current?.connection,
        })
        ManualModels.include(providers, item.provider.id, manual, ids)
      })
    }
  }),
} satisfies PluginInternal.InternalPlugin)
