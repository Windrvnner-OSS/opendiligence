import { define } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Hash } from "@opencode/util/hash"
import { Effect, Option, Result, Schema } from "effect"
import { HttpClient } from "effect/http"
import { Credential } from "../../credential.js"
import { Installation } from "../../diligence/installation.js"
import { ManualModels } from "../../diligence/manual-models.js"
import { Integration } from "../../integration.js"
import { KV } from "../../kv.js"
import { SharedCache } from "../../shared-cache.js"
import { agentTools, defaultAgent, discover, providerID, northModelsKey } from "./cohere-north-discovery.js"
import { activeCredential } from "./credential-settings.js"
import { ProviderRefresh } from "./refresh.js"

export { model } from "./cohere-north-chat.js"

const integrationID = Integration.ID.make(providerID)
const name = "Cohere North"
const Models = Schema.Array(Model.Info)
const decodeModels = Schema.decodeUnknownOption(Models)
const encodeModels = Schema.encodeEffect(Models)

/** The approved account's last model list, kept while its expired token is renewed. */
const saved = Effect.fnUntraced(function* (kv: KV.Interface) {
  const marker = Installation.current()
  const login = marker?.connection
  const at = `diligence.north-models:${marker?.id}:${Hash.sha256(JSON.stringify([login?.baseURL, login?.northAccount]))}`
  return {
    read: kv.get(at).pipe(Effect.map((value) => Option.getOrUndefined(decodeModels(value)))),
    write: (models: readonly Model.Info[]) =>
      encodeModels(models).pipe(
        Effect.flatMap((value) => kv.set(at, value)),
        Effect.ignore,
      ),
  }
})

export const CohereNorthPlugin = define({
  id: "opencode.provider.cohere-north",
  effect: Effect.fn(function* (ctx) {
    const client = yield* HttpClient.HttpClient
    const cache = yield* SharedCache.Service
    const kv = yield* KV.Service
    const integrations = yield* Integration.Service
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
      keep: activeCredential(ctx, integrationID).pipe(
        Effect.map(({ credential }) => Installation.renewable(credential)),
      ),
      load: Effect.fn("North.refresh")(function* (_, options) {
        const { connection, credential } = yield* activeCredential(ctx, integrationID)
        const baseURL = Installation.base(providerID, credential?.metadata?.baseURL)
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
        const history = Installation.renewable(credential) ? yield* saved(kv) : undefined
        if (history && Result.isSuccess(listed)) yield* history.write(listed.success)
        const expired = history && Result.isFailure(listed) && ManualModels.unauthenticated(listed.failure)
        // The desktop signs in again by itself. Keep the models it had, so a message can wait for the new token.
        if (expired)
          yield* integrations.renew({
            credentialID: Credential.ID.make(connection.id),
            rejected: credential.key,
            background: true,
          })
        const known = expired ? yield* history.read : undefined
        const answer = known ? [...known] : Result.isSuccess(listed) ? listed.success : listed.failure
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
    const failing = new Set<string>()
    // Chat uses the agent's own tools only if a request lists none, and ours always lists the app's. So add them to it.
    yield* ctx.session.hook(
      "context",
      (event) =>
        Effect.gen(function* () {
          const { connection, credential } = yield* activeCredential(ctx, integrationID)
          const baseURL = Installation.base(providerID, credential?.metadata?.baseURL)
          if (connection?.type !== "credential" || credential?.type !== "key" || !baseURL) return
          const at = `north.default-agent:${Hash.sha256(JSON.stringify([baseURL, connection.id]))}`
          const load = Effect.gen(function* () {
            const known = yield* kv.get(at)
            const agent = typeof known === "string" ? known : yield* defaultAgent(baseURL, credential.key)
            if (!agent) return { tools: [], skipped: false }
            if (agent !== known) yield* kv.set(at, agent)
            return yield* agentTools(baseURL, credential.key, agent).pipe(
              // The account can have a new default agent. An outage says nothing about that.
              Effect.tapError((error) =>
                "status" in error && (error.status === 403 || error.status === 404) ? kv.remove(at) : Effect.void,
              ),
            )
          })
          const key = `${northModelsKey(baseURL, connection.id, credential.key)}:tools`
          const found = yield* cache
            .get({
              key,
              load: load.pipe(Effect.provideService(HttpClient.HttpClient, client)),
              // The cache keeps a failure for ten minutes. A new question tries again.
              force: failing.has(key) && event.messages.at(-1)?.role === "user",
            })
            .pipe(Effect.result)
          if (Result.isSuccess(found)) failing.delete(key)
          else failing.add(key)
          event.options.northTools = Result.isSuccess(found) ? found.success.tools : []
          const note = Result.isFailure(found)
            ? `North's own tools, such as connectors, couldn't be loaded, so this answer does without them. ${found.failure.message}`
            : found.success.skipped
              ? "Some of North's own tools are of a kind that this version of OpenDiligence can't use. The others work."
              : undefined
          if (!note) return
          event.options.northNote = note
          event.system.push({ type: "text", text: `${note} If a question needs a missing tool, say so.` })
        }),
      { providerID },
    )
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
          // North sends its reply only once it is complete, after running its own tools. A long one takes longer than
          // OpenCode waits for a reply to start, so give it an hour, as OpenCode gives Google's plan endpoint.
          settings: { baseURL: state.baseURL, headerTimeout: 3_600_000, chunkTimeout: 3_600_000 },
        },
        models: state.models,
        sourceConnection: state.connection,
      })
      ManualModels.include(editor, providerID, state.manual, state.keys)
    })
  }),
})
