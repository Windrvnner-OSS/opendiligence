import { AI, AIError, ai } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { SessionID } from "@opencode/schema/session-id"
import { Npm } from "@opencode/util/npm"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import type { Credential } from "../../credential.js"
import { Installation } from "../../diligence/installation.js"
import { DiligenceSend } from "../../diligence/send.js"
import { Integration } from "../../integration.js"
import { ModelResolver } from "../../model-resolver.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import type { PluginInternal } from "../internal.js"
import { setupModel } from "../models-dev.js"

const failed = "The model did not return a completed text reply. Nothing was saved."

// A ceiling, not a target: the reply is a word or two. Models that reason first need room to finish.
const maxTokens = 512

/**
 * Checks one catalog model with a single fixed message, through the package, route and request guard a chat on this
 * connection uses. It carries no system prompt, history or tools. The guard hands out the key once and nothing here
 * retries: each request may be charged.
 */
const testModel = Effect.fn("AccountModels.testModel")(
  function* (input: {
    readonly connection: Installation.Connection
    readonly value: Credential.Key
    readonly model: Model.Info
    readonly provider: Provider.Info
    readonly send: typeof globalThis.fetch
  }) {
    const npm = yield* Npm.Service
    const merged = Model.withProvider(input.model, input.provider)
    const unsupported = new Error(`${input.model.id} cannot be tested on this connection. Nothing was sent.`)
    if (Provider.isAISDK(merged.package)) return yield* Effect.fail(unsupported)
    const built = yield* ModelResolver.fromCatalogModel(
      { ...merged, settings: Provider.mergeOverlay(input.provider.settings, Provider.modelSettings(merged.settings)) },
      input.value,
      { loadPackage: (specifier) => Provider.loadPackage(specifier, npm) },
    ).pipe(Effect.mapError(() => unsupported))
    // An API key sends uncompressed requests, as its chats do.
    const model = { ...built, options: { ...built.options, http: { ...built.options?.http, encoding: "none" as const } } }
    const fetch = DiligenceSend.probe(input.connection, model, input.value.key, input.send)
    if (!fetch) return yield* Effect.fail(unsupported)
    const text = yield* ai
      .text({
        model,
        prompt: "Reply OK",
        maxTokens,
        // Gateways require session attribution even for a stateless call; this ID names no stored Session.
        http: { headers: { "x-opencode-session": SessionID.create() }, fetch },
      })
      .pipe(
        Effect.mapError((error) =>
          error instanceof AIError && error.status !== undefined
            ? new Error(`The model test was rejected (HTTP ${error.status}). Nothing was saved.`)
            : new Error(failed),
        ),
      )
    if (!text.trim()) return yield* Effect.fail(new Error(failed))
  },
  Effect.timeoutOrElse({
    duration: "60 seconds",
    orElse: () => Effect.fail(new Error("The model test timed out. Nothing was saved.")),
  }),
)

// How an OpenAI, Anthropic or OpenCode API key verifies one model ID typed by hand while its account list is
// unavailable. The ID must name a chat model this app already knows how to route and price for that provider,
// including the install-only choice of free models. Anything else is refused before a request exists. The catalog
// entry is read directly: until setup locks, no provider is registered to ask.
export const AccountModelTestPlugin = define({
  id: "opencode.provider.account-model-test",
  effect: Effect.fn(function* () {
    const find = yield* setupModel
    const integrations = yield* Integration.Service
    const llm = yield* AI.Service
    const npm = yield* Npm.Service
    const send = yield* FetchHttpClient.Fetch
    yield* integrations.transform((editor) =>
      Object.keys(Installation.keyBases).forEach((integrationID) =>
        editor.testModel(Integration.ID.make(integrationID), (connection, value, modelID, listed) => {
          const found = find(integrationID, modelID, connection.allowFreeModels)
          if (!found)
            return Effect.fail(
              new Error(
                `${modelID} is not a chat model this app supports on this connection. Check the exact ID. Nothing was sent.`,
              ),
            )
          if (listed) return Effect.void
          return testModel({ connection, value, send, ...found }).pipe(
            Effect.provideService(AI.Service, llm),
            Effect.provideService(Npm.Service, npm),
          )
        }),
      ),
    )
  }),
} satisfies PluginInternal.InternalPlugin)
