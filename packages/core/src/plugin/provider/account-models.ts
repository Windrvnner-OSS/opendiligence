import { Info } from "@opencode/schema/config"
import { ConfigProvider } from "@opencode/schema/config/provider"
import { ConfigIntegration } from "../../config/integration.js"
import { ConfigProviderPlugin } from "../../config/plugin/provider.js"
import { define } from "@opencode/plugin/effect/plugin"
import { AI, AIError, ai } from "@opencode/ai/effect"
import { Effect, Result } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Config } from "../../config.js"
import { Credential } from "../../credential.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { Installation } from "../../diligence/installation.js"
import { DiligenceSend } from "../../diligence/send.js"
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

const compatible = "@opencode/ai/providers/openai-compatible"
const custom = "custom"
const customName = "Custom provider (OpenAI-compatible)"

// Keep known protocol paths below the chosen deployment. Never copy a catalog origin.
function modelBase(id: string, baseURL: string, endpoint?: unknown) {
  const messages = DiligenceSend.gatewayMessages(id, baseURL)
  if (messages && endpoint === messages) return messages
  // Copilot serves Messages under /v1, and Responses and Chat at its root.
  if (id === "github-copilot" && endpoint === "https://api.githubcopilot.com/v1") return baseURL + "/v1"
  if (id !== "opencode") return baseURL
  if (endpoint === Installation.keyBases.opencode + "/anthropic/v1") return baseURL + "/anthropic/v1"
  if (endpoint === Installation.keyBases.opencode + "/google/v1beta") return baseURL + "/google/v1beta"
  return baseURL + "/openai/v1"
}

function selected() {
  const saved = Installation.current()?.connection
  if (saved?.method === "key" && saved.providerID !== "cohere-north") return saved.providerID
}

// A bundled model definition describes the protocol. Only the provider can say which models this key may use.
export const AccountModelsPlugin = define({
  id: "opencode.provider.account-models",
  effect: Effect.fn(function* (ctx) {
    const cache = yield* SharedCache.Service
    const http = yield* HttpClient.HttpClient
    const send = yield* FetchHttpClient.Fetch
    const kv = yield* KV.Service
    const catalog = Installation.desktop ? yield* setupModels : undefined
    // One deliberate `Reply OK` on the model's own route: no history, files, tools, retry or fallback.
    const test = (provider: string, key: string, model: string, candidate?: Installation.Connection) =>
      Effect.gen(function* () {
        const item = catalog?.get(provider)
        const baseURL = candidate?.baseURL
        if (!baseURL) return yield* Effect.fail(new Error(Installation.restore))
        const info: Model.Info =
          item?.models.find((entry) => (entry.modelID ?? entry.id) === model) ??
          Model.Info.default(Provider.ID.make(provider), Model.ID.make(model))
        const language = yield* ModelResolver.fromCatalogModel(
          {
            ...info,
            package: info.package ?? item?.info.package ?? compatible,
            settings: Provider.mergeOverlay(
              Provider.mergeOverlay(item?.info.settings, Provider.modelSettings(info.settings)),
              { baseURL: modelBase(provider, baseURL, info.settings?.baseURL) },
            ),
          },
          Credential.Key.make({ type: "key", key }),
        )
        const urls = DiligenceSend.destinations({ providerID: provider, baseURL }, language)
        let sent = false
        const fetch: typeof globalThis.fetch = Object.assign(
          async (input: Request | URL | string, init?: RequestInit) => {
            const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
            if (
              sent ||
              request.method !== "POST" ||
              !urls.includes(request.url) ||
              language.id !== model ||
              !DiligenceSend.validBody(language, await request.clone().text())
            )
              throw new Error(Installation.restore)
            sent = true
            await Effect.runPromise(Installation.authorize(provider, "key", baseURL, key, candidate), {
              signal: request.signal,
            })
            return send(request, { redirect: "error" })
          },
          { preconnect: send.preconnect },
        )
        const reply = yield* ai
          .text({ model: language, prompt: "Reply OK", maxTokens: 1024, http: { fetch, encoding: "none" } })
          .pipe(Effect.provide(AI.layer))
        if (!reply.trim() || reply.trim() === "Reply OK") return yield* Effect.fail(new Error())
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.timeout("20 seconds"),
        // A provider's error can echo the key; say only what the user can act on.
        Effect.mapError((error) =>
          error instanceof AIError && error.reason.http?.status === 401
            ? new Error("Authentication failed. Check your API key and reconnect.")
            : new Error(`${model} did not return a complete reply. Check the model ID and try again.`),
        ),
      )
    if (catalog) {
      yield* ctx.integration.transform((editor) => {
        editor.update(custom, (item) => {
          item.name = customName
        })
        editor.method.update({ integrationID: custom, method: Installation.keyMethod(custom) })
      })
      const { usable } = catalog
      const config = yield* Config.Service
      const integrations = yield* Integration.Service
      yield* integrations.transform((editor) =>
        editor.checkSetup(
          Effect.fnUntraced(function* (provider, value, ids, model, candidate) {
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
              // OpenCode needs a supported catalog route. Only known free models require consent.
              if (provider === "opencode") {
                if (!known) return yield* Effect.fail(new Error(`OpenCode has no known routing for ${model}.`))
                if (!free && Model.isFree(known))
                  return yield* Effect.fail(new Error("Free models need “Allow OpenCode free models”."))
              }
              // A listed ID is confirmed. North and ChatGPT confirm their own.
              if (ids?.has(model) || value.type !== "key" || provider === "cohere-north") return
              return yield* test(provider, value.key, model, candidate)
            }
            // North and ChatGPT validate their own native model lists.
            if (!ids) return
            if (provider === custom && Array.from(ids).some((id) => ManualModels.normalize(id) === id)) return
            if (usable(provider, (model) => ids.has(model.modelID ?? model.id), free)) return
            const hint =
              provider === "opencode" && !free
                ? "Check model access or select “Allow OpenCode free models”."
                : "Check model access or choose another connection."
            const error = new Error("No usable chat models are available. " + hint)
            return yield* Effect.fail(ManualModels.offer(error, "test"))
          }),
        ),
      )
    }
    for (const provider of Installation.desktop
      ? [selected]
      : Object.keys(Installation.keyBases).map((id) => () => id)) {
      const active = Effect.suspend(() => {
        const id = provider()
        return id ? ctx.integration.connection.active(id) : Effect.succeed(undefined)
      })
      const listed = yield* ProviderRefresh.start({
        integrationID: provider,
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
          const integrationID = provider()
          const connection = yield* active
          if (!integrationID || connection?.type !== "credential" || connection.method !== "key")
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
              load: accountModels(integrationID, credential.key, undefined, ctx.app).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            })
            .pipe(Effect.result)
          const manual = Installation.desktop ? yield* ManualModels.list(kv) : []
          if (Result.isSuccess(ids)) return { connection, value: { connection, ids: ids.success, manual } }
          // During an outage the entered IDs are all there is.
          if (ManualModels.unauthenticated(ids.failure) || !manual.length) return { connection, value: undefined }
          return { connection, value: { connection, manual } }
        }),
      })
      if (Installation.desktop) yield* ProviderRefresh.onModelEdit(listed.refresh)
      yield* ctx.provider.transform((providers) => {
        const integrationID = provider()
        if (!integrationID) return
        const current = listed.current
        const ids = current?.ids ?? new Set<string>()
        const manual = current?.manual ?? []
        const saved = Installation.current()?.connection
        // Custom providers use OpenCode's configured-provider overlay. Only the
        // address and model IDs come from setup, never modules, commands or headers.
        if (integrationID === custom && current && saved) {
          ConfigProviderPlugin.integrate(
            providers,
            new ConfigIntegration.Document({
              type: "document",
              connection: { type: "credential", method: "key", id: saved.credentialID, label: integrationID },
              integrationID: Integration.ID.make(custom),
              info: new Info({
                providers: {
                  [custom]: new ConfigProvider.Info({
                    name: customName,
                    package: compatible,
                    settings: { baseURL: saved.baseURL },
                    models: Object.fromEntries(
                      Array.from(ids)
                        .filter((id) => ManualModels.normalize(id) === id)
                        .map((id) => [id, {}]),
                    ),
                  }),
                },
              }),
            }),
          )
          ManualModels.include(providers, Provider.ID.make(custom), manual)
          return
        }
        const item = providers.get(integrationID)
        // ChatGPT sign-in already supplies an account-bound model list.
        if (!item || item.sourceConnection) return
        const baseURL = saved?.baseURL
        providers.add({
          info: baseURL
            ? { ...item.provider, settings: { ...item.provider.settings, baseURL: modelBase(integrationID, baseURL) } }
            : item.provider,
          models: Array.from(item.models.values())
            .filter((model) => {
              const id = model.modelID ?? model.id
              return ids.has(id) || (model.id === id && manual.includes(id))
            })
            .map((model) =>
              baseURL && model.settings?.baseURL
                ? {
                    ...model,
                    settings: { ...model.settings, baseURL: modelBase(integrationID, baseURL, model.settings.baseURL) },
                  }
                : model,
            ),
          sourceConnection: current?.connection,
        })
        ManualModels.include(providers, item.provider.id, manual)
      })
    }
  }),
} satisfies PluginInternal.InternalPlugin)
