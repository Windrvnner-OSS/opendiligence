import { expect } from "bun:test"
import { Effect } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Money } from "@opencode/schema/money"
import { Credential } from "@opencode/core/credential"
import { ManualModels } from "@opencode/core/diligence/manual-models"
import { ModelPricingPlugin } from "@opencode/core/diligence/model-pricing"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelsDev } from "@opencode/core/models-dev"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ChatGPTPlugin } from "@opencode/core/plugin/provider/chatgpt"
import { discover, providerID } from "@opencode/core/plugin/provider/cohere-north-discovery"
import { Provider } from "@opencode/core/provider"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"

const it = testEffect(PluginTestLayer)
const custom = Provider.ID.make("custom")
const price = Money.USDPerMillionTokens.make
const rate = (input: number, output: number) => ({
  input: price(input),
  output: price(output),
  cache: { read: price(input / 4), write: price(input * 2) },
})

function listing(provider: string, id: string, ...cost: Model.Info["cost"]): ModelsDev.Snapshot {
  const key = Provider.ID.make(provider)
  return {
    info: Provider.Info.empty(key),
    environment: [],
    models: [{ ...Model.Info.default(key, Model.ID.make(id)), cost }],
  }
}

const activate = Effect.fn(function* (...catalog: ModelsDev.Snapshot[]) {
  const plugins = yield* Plugin.Service
  const host = yield* PluginHost.make(plugins, ModelPricingPlugin.id)
  yield* ModelPricingPlugin.effect(host).pipe(
    Effect.provideService(
      ModelsDev.Service,
      ModelsDev.Service.of({ get: () => Effect.succeed(catalog), refresh: () => Effect.void }),
    ),
  )
  return yield* Model.Service
})

it.effect("prices discovered North Haiku deployments by display name or dated Bedrock ID", () =>
  Effect.gen(function* () {
    const provider = { name: "Amazon Bedrock", instance: "team" }
    const data = [
      { id: "entry-1", name: "deployment", display_name: "Claude Haiku 4.5", provider },
      { id: "entry-2", name: "us.anthropic.claude-haiku-4-5-20251001-v1:0", display_name: "", provider },
    ]
    const http = HttpClient.make((req) => Effect.succeed(HttpClientResponse.fromWeb(req, Response.json({ data }))))
    const listed = yield* discover("https://north.example/api", "token").pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    )
    const providers = yield* Provider.Service
    yield* providers.transform((editor) => editor.add({ info: Provider.Info.empty(providerID), models: listed }))
    const models = yield* activate(
      listing("amazon-bedrock", data[1].name, rate(1.1, 5.5)),
      listing("anthropic", "claude-haiku-4-5", rate(1, 5)),
      listing("anthropic", "claude-haiku-4-5-20251001", rate(1, 5)),
    )
    for (const item of listed) {
      expect(yield* models.get(providerID, item.id)).toMatchObject({ ...item, cost: [rate(1, 5)] })
      expect(item.cost).toEqual([])
    }
  }),
)

it.effect("matches manual models with quantization or a typo and leaves other versions and known costs alone", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, "manual")
    const id = "local/Haiku-Claude-4.5-Q4_K_M"
    const typo = "claudee-haiku-4.5"
    const existing = listing(custom, "claude-haiku-4-5", rate(8, 11))
    const zero = listing(custom, "claude-haiku-4.5", rate(0, 0))
    yield* host.provider.transform((editor) => {
      editor.add({ info: existing.info, models: [...existing.models, ...zero.models] })
      ManualModels.include(editor, custom, [id, typo, "claude-haiku-5-4", "no-match", "glm-4.7-flash"])
    })
    const tier = { ...rate(2, 9), tier: { type: "context" as const, size: 200_000 } }
    const models = yield* activate(
      listing("proxy", "claude-haiku-4-5", rate(7, 25)),
      listing("anthropic", "claude-haiku-4-5", rate(1, 5), tier),
      listing("proxy", "glm-4.7-flash", rate(7, 25)),
      listing("zai", "glm-4.7-flash", rate(0, 0)),
    )
    const get = (id: string) => models.get(custom, Model.ID.make(id))
    expect(yield* get(id)).toMatchObject({ experimental: { manual: true }, cost: [rate(1, 5), tier] })
    expect((yield* get(typo))?.cost).toEqual([rate(1, 5), tier])
    for (const model of [...existing.models, ...zero.models]) expect((yield* get(model.id))?.cost).toEqual(model.cost)
    for (const key of ["claude-haiku-5-4", "no-match", "glm-4.7-flash"]) expect((yield* get(key))?.cost).toEqual([])
  }),
)

it.effect("keeps Cohere Command R and Command R+ distinct when matching by catalog name", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const cohere = listing("cohere", "command-r-08-2024", rate(0.15, 0.6))
    const plus = listing("cohere", "command-r-plus-08-2024", rate(2.5, 10))
    const ids = ["Command R", "Command R+", "command-r-plus"].map((id) => Model.ID.make(id))
    yield* providers.transform((editor) =>
      editor.add({ info: Provider.Info.empty(custom), models: ids.map((id) => Model.Info.default(custom, id)) }),
    )
    const models = yield* activate({
      ...cohere,
      models: [
        { ...cohere.models[0], name: "Command R" },
        { ...plus.models[0], name: "Command R+" },
      ],
    })
    expect((yield* models.get(custom, ids[0]))?.cost).toEqual([rate(0.15, 0.6)])
    expect((yield* models.get(custom, ids[1]))?.cost).toEqual([rate(2.5, 10)])
    expect((yield* models.get(custom, ids[2]))?.cost).toEqual([rate(2.5, 10)])
  }),
)

it.effect("uses Google's Gemini price when Databricks publishes the same display name", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const id = Model.ID.make("gemini-4-argon")
    yield* providers.transform((editor) =>
      editor.add({ info: Provider.Info.empty(custom), models: [Model.Info.default(custom, id)] }),
    )
    const gateway = listing("databricks", "databricks-gemini-4-argon", rate(5, 25))
    const models = yield* activate(
      { ...gateway, models: [{ ...gateway.models[0], name: "Gemini 4 Argon" }] },
      listing("google", id, rate(4, 20)),
    )
    expect((yield* models.get(custom, id))?.cost).toEqual([rate(4, 20)])
  }),
)

it.effect("takes the median per price among equally close matches at each context size", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const id = Model.ID.make("atlas-8b")
    yield* providers.transform((editor) =>
      editor.add({ info: Provider.Info.empty(custom), models: [Model.Info.default(custom, id)] }),
    )
    const tier = { type: "context" as const, size: 100_000 }
    const models = yield* activate(
      listing("a", id, rate(2, 10), { ...rate(6, 20), tier }),
      listing("b", id, rate(4, 8)),
      listing("c", "atlass-8b", rate(50, 100)),
    )
    expect((yield* models.get(custom, id))?.cost).toEqual([rate(3, 9), { ...rate(5, 14), tier }])
  }),
)

it.effect("keeps ChatGPT subscription pricing cleared and leaves Copilot and Go untouched", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const credentials = yield* Credential.Service
    const plugins = yield* Plugin.Service
    const id = Model.ID.make("gpt-6-sol")
    const openai = listing("openai", id, rate(2, 10))
    const plans = [Provider.ID.githubCopilot, Provider.ID.make("opencode-go")]
    yield* providers.transform((editor) => {
      editor.add(openai)
      for (const key of plans) editor.add({ info: Provider.Info.empty(key), models: [Model.Info.default(key, id)] })
    })
    yield* credentials.create({
      integrationID: Integration.ID.make("openai"),
      value: Credential.OAuth.make({
        type: "oauth",
        methodID: Integration.MethodID.make("chatgpt-token-sharing"),
        access: "token",
        refresh: "refresh",
        expires: 4_000_000_000_000,
      }),
    })
    const host = yield* PluginHost.make(plugins, ChatGPTPlugin.id)
    const http = HttpClient.make((req) =>
      Effect.succeed(HttpClientResponse.fromWeb(req, Response.json({}, { status: 404 }))),
    )
    yield* ChatGPTPlugin.effect(host).pipe(Effect.provideService(HttpClient.HttpClient, http))
    const models = yield* activate(openai)
    for (const key of [Provider.ID.openai, ...plans]) expect((yield* models.get(key, id))?.cost).toEqual([])
  }),
)
