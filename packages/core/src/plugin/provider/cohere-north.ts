import { define } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Hash } from "@opencode/util/hash"
import { Effect, Option, Result, Schema } from "effect"
import { HttpClient } from "effect/http"
import { Credential } from "../../credential.js"
import { Installation } from "../../diligence/installation.js"
import { NorthTools } from "../../diligence/north-tools.js"
import { ManualModels } from "../../diligence/manual-models.js"
import { Integration } from "../../integration.js"
import { KV } from "../../kv.js"
import { SharedCache } from "../../shared-cache.js"
import { discover, providerID, northModelsKey, retry } from "./cohere-north-discovery.js"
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
              description: Installation.desktop
                ? "Enter the HTTPS instance address. If the API is separate, enter the exact sign-in page, including its path."
                : "Enter the HTTPS address where you sign in to North, including any prefix. A final /api is optional. Omit /login and /developer.",
              type: "string",
              format: "uri",
              pattern: "^https://\\S+$",
              required: true,
            },
            ...(Installation.desktop
              ? [
                  {
                    type: "string" as const,
                    key: "apiURL",
                    title: "North API base URL (optional)",
                    description:
                      "Skip to use the instance URL with /api. For a separate API, enter its exact HTTPS base, including /api only if required. Omit /v1/chat.",
                    format: "uri" as const,
                    pattern: "^https://\\S+$",
                  },
                ]
              : []),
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
        const baseURL = Installation.northEndpoint(credential?.metadata?.baseURL)
        if (connection?.type !== "credential" || credential?.type !== "key" || !baseURL)
          return { connection, value: undefined }
        const listed = yield* cache
          .get({
            key: northModelsKey(baseURL, connection.id, credential.key),
            ...options,
            failureInterval: retry,
            load: discover(baseURL, credential.key).pipe(Effect.provideService(HttpClient.HttpClient, client)),
            keep: (error) => !ManualModels.unauthenticated(error),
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
          // Only a cold, transient failure shortens the discovery timer. A failed refresh already kept its list.
          return { connection, value: undefined, poll: "transient" in answer && answer.transient ? retry : undefined }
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
    const settings = Effect.fnUntraced(function* (installation: string) {
      const login = yield* Effect.promise(Installation.verified)
      const active = yield* integrations.connection.active(integrationID)
      if (login?.id === installation && active?.type === "credential" && active.id === login.connection?.credentialID)
        return NorthTools.preference()
    })
    if (Installation.desktop)
      yield* ctx.rpc
        .register(
          {
            id: "opendiligence.north",
            methods: {
              tools: {
                input: Schema.Struct({
                  installation: Schema.String,
                  disabled: Schema.optionalKey(NorthTools.Disabled),
                }),
                output: NorthTools.Snapshot,
                errors: { unavailable: Schema.Undefined },
              },
              integrations: {
                input: Schema.Struct({ installation: Schema.String, enabled: Schema.Boolean }),
                output: Schema.Undefined,
                errors: { unavailable: Schema.Undefined },
              },
            },
            events: {},
          },
          {
            tools: (input, call) =>
              Effect.gen(function* () {
                const at = yield* settings(input.installation)
                if (!at) return yield* Effect.fail(call.error("unavailable", Installation.restore))
                const state = NorthTools.diagnostics(at)
                if (input.disabled) state.disabled = input.disabled
                return { disabled: state.disabled, captured: state.tools.length > 0, tools: state.tools }
              }),
            integrations: (input, call) =>
              Effect.gen(function* () {
                const at = yield* settings(input.installation)
                if (!at) return yield* Effect.fail(call.error("unavailable", Installation.restore))
                yield* input.enabled ? kv.set(at, true) : kv.remove(at)
              }),
          },
        )
        .pipe(Effect.orDie)
    yield* ctx.session.hook(
      "context",
      (event) =>
        Effect.gen(function* () {
          Object.assign(event.options, yield* integrations.northTools(Object.hasOwn(event.tools, "webfetch")))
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
