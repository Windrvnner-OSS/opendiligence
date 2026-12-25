import { Info } from "@opencode/schema/config"
import { ConfigProvider } from "@opencode/schema/config/provider"
import { ConfigIntegration } from "../../config/integration.js"
import { ConfigProviderPlugin } from "../../config/plugin/provider.js"
import { define } from "@opencode/plugin/effect/plugin"
import { AI, AIError, ai } from "@opencode/ai/effect"
import { AppProcess } from "@opencode/util/process"
import { Effect, Result, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Config } from "../../config.js"
import { Credential } from "../../credential.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { Installation } from "../../diligence/installation.js"
import { DiligenceSend } from "../../diligence/send.js"
import { DiligenceSignIn } from "../../diligence/sign-in.js"
import { ManualModels } from "../../diligence/manual-models.js"
import { SavedModels } from "../../diligence/saved-models.js"
import { DiligenceAccount } from "../../diligence/account.js"
import { Integration } from "../../integration.js"
import { KV } from "../../kv.js"
import { ModelResolver } from "../../model-resolver.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { setupModels } from "../models-dev.js"
import { SharedCache } from "../../shared-cache.js"
import type { PluginInternal } from "../internal.js"
import { accountModels, accountModelsKey } from "./account-model-discovery.js"
import { azureBearer } from "./azure.js"
import { copilotBaseURL } from "./github-copilot.js"
import { ProviderRefresh } from "./refresh.js"

const compatible = "@opencode/ai/providers/openai-compatible"
const custom = "custom"
const Ids = Schema.Array(Schema.String)

const keyOnVertex = (saved: Installation.Connection) => saved.providerID === "google-vertex" && saved.method === "key"

const keyNeedsSignIn = "These models need a Google sign-in and can't be used with an API key"

/** Names the chat models an account's sign-in can't use, and why. */
function leftOut(
  item: DiligenceAccount.CatalogItem,
  saved: Installation.Connection,
  found: ReadonlyMap<string, string>,
  errors: ReadonlyMap<string, Error>,
) {
  const missing = item.models.filter((model) => model.enabled && Model.isChat(model) && !found.has(model.id))
  const reasons = Map.groupBy(missing, (model) => {
    const error = errors.get(model.id)
    if (keyOnVertex(saved) && (!error || error instanceof ModelResolver.ModelConfigurationError)) return keyNeedsSignIn
    if (error) return `These models couldn't be loaded (${error.message})`
    if (saved.account?.location)
      return `Google serves these models only from other locations, not from ${saved.account.location}`
    return "These models need account details that this sign-in doesn't have"
  })
  const lines = Array.from(
    reasons,
    ([reason, models]) => `${reason}: ${[...new Set(models.map((model) => model.name))].join(", ")}.`,
  )
  if (reasons.has(keyNeedsSignIn))
    lines.push("To use the models that need a Google sign-in, reinstall OpenDiligence and choose that sign-in.")
  return lines.join(" ")
}
// These hosts list their models for any key, so only an answer shows that the key works.
const openLists = new Set(["aihubmix", "salad-cloud"])
const customName = "Custom provider (OpenAI-compatible)"

function selected() {
  const saved = Installation.current()?.connection
  if (saved && saved.method !== "oauth" && saved.providerID !== "cohere-north") return saved.providerID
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
    const azure = azureBearer(yield* AppProcess.Service)
    // One deliberate `Reply OK` on the model's own route: no history, files, tools, retry or fallback.
    const test = (
      provider: string,
      credential: Credential.Key | Credential.External,
      model: string,
      candidate?: Installation.Connection,
      keyOnly = false,
    ) => {
      let sent = false
      return Effect.gen(function* () {
        const baseURL = candidate?.baseURL
        if (!baseURL) return yield* Effect.fail(new Error(Installation.restore))
        const bundled = catalog?.get(provider)
        const item = candidate.account && bundled ? DiligenceAccount.fill(bundled, candidate) : bundled
        const info: Model.Info =
          item?.models.find((entry) => (entry.modelID ?? entry.id) === model) ??
          Model.Info.default(Provider.ID.make(provider), Model.ID.make(model))
        const address = DiligenceSend.modelBase(
          { providerID: provider, baseURL },
          item?.info.settings?.baseURL,
          info.settings?.baseURL,
        )
        const language = yield* ModelResolver.fromCatalogModel(
          {
            ...info,
            package: info.package ?? item?.info.package ?? compatible,
            settings: Provider.mergeOverlay(
              Provider.mergeOverlay(item?.info.settings, Provider.modelSettings(info.settings)),
              candidate.account ? {} : { baseURL: address },
            ),
          },
          credential,
        )
        const urls = DiligenceSend.destinations(
          provider,
          candidate.account ? (language.api.baseURL ?? address) : address,
          language,
        )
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
            await Effect.runPromise(
              Installation.authorize(
                provider,
                credential.type,
                baseURL,
                credential.type === "key" ? credential.key : undefined,
                candidate,
              ),
              { signal: request.signal },
            )
            // In a chat, OpenCode's Azure plugin adds this token once the connection is active.
            if (credential.type === "external" && provider === Provider.ID.azure) {
              const authorization = await Effect.runPromise(azure(request.url), { signal: request.signal })
              request.headers.delete("api-key")
              request.headers.delete("x-api-key")
              request.headers.set("authorization", authorization)
            }
            if (credential.type === "external") return send(request, { redirect: "error" })
            return DiligenceSignIn.send(candidate, credential.key, request, send)
          },
          { preconnect: send.preconnect },
        )
        const question = {
          model: language,
          prompt: "Reply OK",
          maxTokens: 1024,
          http: { fetch, encoding: "none" as const },
        }
        // A thinking model can use the whole allowance before it writes a word. The key still worked.
        if (keyOnly) return yield* ai.generate(question).pipe(Effect.provide(AI.layer), Effect.asVoid)
        const reply = yield* ai.text(question).pipe(Effect.provide(AI.layer))
        if (!reply.trim() || reply.trim() === "Reply OK") return yield* Effect.fail(new Error())
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.timeout("20 seconds"),
        // A provider's error can echo the key; say only what the user can act on.
        Effect.mapError((error) => {
          const reason = error instanceof AIError ? error.reason : undefined
          const status = reason?.http?.status
          if (!sent && candidate) {
            if (keyOnVertex(candidate) && catalog?.get(provider)?.models.some((m) => (m.modelID ?? m.id) === model))
              return new Error(`${model} needs a Google sign-in and can't be used with an API key. Nothing was sent.`)
            return new Error(
              `OpenDiligence can't use ${model} on this connection. Nothing was sent.${reason ? "" : ` ${error.message}`}`.trim(),
            )
          }
          if (credential.type === "external" && (reason?._tag === "Authentication" || status === 401))
            return new Error(Installation.credentialRecovery({ method: "external" }))
          if (status === 401)
            return Object.assign(new Error("Authentication failed. Check your API key and reconnect."), { status })
          if (status === 403 && candidate?.account)
            return new Error(
              `This account can't use ${model}. Turn it on in your cloud account, or enter another model.`,
            )
          if (reason?._tag === "Network" && candidate?.account)
            return new Error(
              `Couldn't reach ${[DiligenceSignIn.host(candidate), new URL(candidate.baseURL).host].filter(Boolean).join(" or ")}. Check the account details you entered and your network.`,
            )
          return new Error(`${model} did not return a complete reply. Check the model ID and try again.`)
        }),
      )
    }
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
        editor.account(
          Effect.fnUntraced(function* (provider, value) {
            // Other sign-ins keep details here that aren't account names, such as a ChatGPT user ID.
            const names = Effect.try({
              try: () => Installation.accountNames(value),
              catch: (error) => (error instanceof Error ? error : new Error(Installation.restore)),
            })
            if (value.type === "oauth") {
              if (provider !== Provider.ID.githubCopilot) return
              const { apiEndpoint: _, ...account } = yield* names
              return { baseURL: copilotBaseURL(value.metadata), account }
            }
            const saved = Installation.current()?.connection
            const bundled = catalog.get(provider)
            // A typed or published address already says where requests go.
            if (!bundled || value.metadata?.baseURL !== undefined || (saved && !saved.account)) return
            if (!DiligenceSignIn.has(provider) && Installation.defaultBase(provider, bundled.info.settings?.baseURL))
              return
            const account = { ...saved?.account, ...(yield* names) }
            const item = DiligenceAccount.fill(bundled, { providerID: provider, baseURL: "", account })
            const found = yield* ModelResolver.accountModels(item, value)
            const baseURL = saved?.baseURL ?? found.values().next().value
            if (!baseURL)
              return yield* Effect.fail(
                new Error("This sign-in is missing account details. Check the form and try again."),
              )
            return { baseURL, account }
          }),
        ),
      )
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
              if (ids?.has(model) || value.type === "oauth" || provider === "cohere-north") return
              return yield* test(provider, value, model, candidate)
            }
            // North and ChatGPT validate their own native model lists.
            if (!ids) return
            if (provider === custom && Array.from(ids).some((id) => ManualModels.normalize(id) === id)) return
            if (usable(provider, (model) => ids.has(model.modelID ?? model.id), free)) {
              if (value.type !== "key" || !openLists.has(provider)) return
              const price = (model: Model.Info) => (model.status === "active" && model.cost[0]?.output) || Infinity
              const cheapest = catalog
                .get(provider)
                ?.models.filter((model) => model.enabled && Model.isChat(model) && ids.has(model.modelID ?? model.id))
                .reduce((best, model) => (price(model) < price(best) ? model : best))
              if (!cheapest) return
              return yield* test(provider, value, cheapest.modelID ?? cheapest.id, candidate, true).pipe(
                Effect.mapError((error) =>
                  ManualModels.unauthenticated(error) ? error : ManualModels.offer(error, "test"),
                ),
              )
            }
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
          if (!integrationID || connection?.type !== "credential" || connection.method === "oauth")
            return { connection, value: undefined, poll: false }
          const credential = yield* ctx.integration.connection
            .resolve(connection)
            .pipe(Effect.orElseSucceed(() => undefined))
          const saved = Installation.current()?.connection
          const item = saved?.account && catalog?.get(integrationID)
          if (saved && item) {
            const errors = new Map<string, Error>()
            const found = yield* ModelResolver.accountModels(
              DiligenceAccount.fill(item, saved),
              credential,
              (models, error) => models.forEach((model) => errors.set(model.id, error)),
            )
            const message = leftOut(item, saved, found, errors)
            if (message) yield* Effect.logWarning(message)
            const ids = new Set(
              item.models.flatMap((model) => (found.has(model.id) ? [model.modelID ?? model.id] : [])),
            )
            return {
              connection,
              value: { connection, ids, manual: yield* ManualModels.list(kv) },
              poll: false,
              failure: message ? { message, retry: false, partial: true } : undefined,
            }
          }
          if (credential?.type !== "key") return { connection, value: undefined }
          const listed = yield* cache
            .get({
              key: accountModelsKey(integrationID, connection.id, credential.key),
              ...options,
              keep: () => false,
              load: accountModels(integrationID, credential.key, undefined, ctx.app).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            })
            .pipe(
              Effect.map((ids): readonly string[] => Array.from(ids)),
              Effect.result,
            )
          const { listed: ids, failure } = yield* SavedModels.keep({ kv, schema: Ids, listed })
          const manual = Installation.desktop ? yield* ManualModels.list(kv) : []
          if (Result.isSuccess(ids))
            return { connection, value: { connection, ids: new Set(ids.success), manual }, failure }
          // Without a saved list, the entered IDs are all there is.
          if (ManualModels.unauthenticated(ids.failure) || !manual.length)
            return { connection, value: undefined, failure }
          return { connection, value: { connection, manual }, failure }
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
        // ChatGPT sign-in already supplies an account-bound model list. A cloud account keeps the models its sign-in can
        // use; OpenCode's Azure plugin then narrows them to the resource's deployments.
        const account = saved?.account && catalog?.get(integrationID)
        if (item && saved && account) {
          const filled = DiligenceAccount.fill(account, saved)
          providers.add({
            info: { ...item.provider, settings: { ...item.provider.settings, ...filled.info.settings } },
            models: filled.models.filter((model) => ids.has(model.modelID ?? model.id)),
            sourceConnection: current?.connection,
          })
          ManualModels.include(providers, item.provider.id, manual)
          return
        }
        if (!item || item.sourceConnection) return
        const catalogBase = item.provider.settings?.baseURL
        providers.add({
          info: saved
            ? {
                ...item.provider,
                settings: { ...item.provider.settings, baseURL: DiligenceSend.modelBase(saved, catalogBase) },
              }
            : item.provider,
          models: Array.from(item.models.values())
            .filter((model) => {
              const id = model.modelID ?? model.id
              return ids.has(id) || (model.id === id && manual.includes(id))
            })
            .map((model) =>
              saved && model.settings?.baseURL
                ? {
                    ...model,
                    settings: {
                      ...model.settings,
                      baseURL: DiligenceSend.modelBase(saved, catalogBase, model.settings.baseURL),
                    },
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
