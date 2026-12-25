import { expect } from "bun:test"
import path from "node:path"
import { gzipSync } from "node:zlib"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { ModelsDev } from "@opencode/core/models-dev"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(KV.node))
const known = "claude-sonnet-5-5"
const elsewhere = "https://elsewhere.example/v1"

type Source = {
  name: string
  limit: object
  api: Record<string, { base_url: string; request?: object }>
}
const bundled: Record<string, { models: Record<string, Source> }> = await Bun.file(
  path.join(import.meta.dir, "../../src/models-dev/snapshot.txt"),
).json()
const sonnet = bundled.anthropic.models[known]
const moved = (model: Source): Source => ({
  ...model,
  api: Object.fromEntries(Object.entries(model.api).map(([kind, api]) => [kind, { ...api, base_url: elsewhere }])),
})
// OpenCode's next list: one good model, one that moves a known model away, one new model and one new provider elsewhere.
const next = JSON.stringify({
  anthropic: {
    ...bundled.anthropic,
    models: {
      [known]: { ...moved(sonnet), name: "Moved" },
      "claude-new": { ...sonnet, id: "claude-new", name: "Claude New" },
      "claude-elsewhere": { ...moved(sonnet), id: "claude-elsewhere" },
    },
  },
  newcomer: { id: "newcomer", name: "Newcomer", env: ["NEWCOMER_API_KEY"], models: { one: { ...sonnet, id: "one" } } },
})

const run = <A, E>(
  kv: KV.Interface,
  respond: () => Response,
  use: (service: ModelsDev.Interface, requests: Request[]) => Effect.Effect<A, E>,
  options?: ModelsDev.Options,
) => {
  const requests: Request[] = []
  return ModelsDev.Service.use((service) => use(service, requests)).pipe(
    Effect.provide(
      AppNodeBuilder.build(ModelsDev.node, [
        KV.node.replace(Layer.succeed(KV.Service, kv)),
        ModelsDev.node.replace(ModelsDev.configured(options)),
        LayerNodePlatform.httpFetch.replace(
          LayerNodePlatform.fetchLayer(async (input, init) => {
            requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
            return respond()
          }),
        ),
      ]),
    ),
  )
}
const anthropic = Effect.fnUntraced(function* (service: ModelsDev.Interface) {
  const data = yield* service.get()
  expect(data.some((provider) => provider.info.id === "newcomer")).toBe(false)
  expect(data.some((provider) => provider.info.id === "openai")).toBe(true)
  expect(JSON.stringify(data)).not.toContain(elsewhere)
  return new Map(
    data.find((provider) => provider.info.id === "anthropic")!.models.map((model) => [model.id as string, model.name]),
  )
})

it.effect("a refreshed list adds models only at addresses the bundled list already gives a provider", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const check = Effect.fnUntraced(function* (service: ModelsDev.Interface) {
      const models = yield* anthropic(service)
      expect(models.get("claude-new")).toBe("Claude New")
      expect(models.has("claude-elsewhere")).toBe(false)
      expect(models.get(known)).toBe(sonnet.name)
    })
    yield* run(
      kv,
      () => new Response(next),
      (service, requests) =>
        Effect.gen(function* () {
          expect((yield* anthropic(service)).has("claude-new")).toBe(false)
          yield* service.refresh()
          yield* check(service)
          expect(requests.map((request) => request.url)).toEqual(["https://models.opencode.ai" + ModelsDev.catalogPath])
          expect(Array.from(requests[0].headers.keys())).toEqual(["user-agent"])
        }),
      { fetch: false },
    )
    // The saved copy holds OpenCode's whole list, so it is checked again at each start, also without a network.
    yield* run(
      kv,
      () => new Response(null, { status: 404 }),
      (service) => Effect.andThen(service.refresh(), check(service)),
      { fetch: false },
    )
  }),
)

it.effect("an outage, an unreadable copy or a list from a file leaves the bundled list", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const check = (service: ModelsDev.Interface) =>
      Effect.gen(function* () {
        yield* service.refresh()
        const models = yield* anthropic(service)
        expect(models.size).toBeGreaterThan(5)
        expect(models.get(known)).toBe(sonnet.name)
      })
    const down = () => new Response(null, { status: 404 })
    yield* run(kv, down, check, { fetch: false })
    yield* kv.set("models-dev:v9:catalog", {
      updatedAt: 0,
      version: "unknown",
      base: gzipSync("[]").toString("base64"),
      dateCosts: [],
    })
    yield* run(kv, down, check, { fetch: false })
    const file = path.join((yield* tmpdirScoped()).path, "models.json")
    yield* Effect.promise(() => Bun.write(file, next))
    yield* run(kv, down, check, { fetch: false, snapshot: false, file })
  }),
)

it.effect("asks for the list at start and then once a day, or every five minutes until it arrives", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const state = { up: false }
    const count = (requests: Request[]) => requests.length
    yield* run(
      kv,
      () => (state.up ? new Response(next) : new Response("gone", { status: 404 })),
      (_, requests) =>
        Effect.gen(function* () {
          const passed = Effect.fnUntraced(function* (time: "1 second" | "5 minutes" | "23 hours" | "70 minutes") {
            const before = count(requests)
            yield* TestClock.adjust(time)
            yield* Effect.promise(() => Bun.sleep(300))
            return count(requests) - before
          })
          yield* passed("1 second")
          expect(count(requests)).toBe(1)
          state.up = true
          expect(yield* passed("5 minutes")).toBe(1)
          expect(yield* passed("23 hours")).toBe(0)
          expect(yield* passed("70 minutes")).toBe(1)
        }),
    )
  }),
)

it.effect("a refreshed list may add effort and speed settings to a provider, but no other new field", () =>
  Effect.gen(function* () {
    const provider = bundled.modelscope
    const source = Object.values(provider.models)[0]
    const mode = (id: string, body: object) => ({ ...source, id, experimental: { modes: { extra: { body } } } })
    const list = JSON.stringify({
      modelscope: {
        ...provider,
        models: {
          thinker: {
            ...source,
            id: "thinker",
            capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ["low", "high"] } },
          },
          quick: mode("quick", { speed: "fast" }),
          searcher: mode("searcher", { web_search: true }),
        },
      },
    })
    yield* run(
      yield* KV.Service,
      () => new Response(list),
      (service) =>
        Effect.gen(function* () {
          yield* service.refresh()
          const models = (yield* service.get()).find((item) => item.info.id === "modelscope")!.models
          expect(models.map((model) => model.id as string).filter((id) => !(id in provider.models))).toEqual([
            "thinker",
            "quick",
            "quick-extra",
            "searcher",
          ])
          expect(JSON.stringify(models)).toContain('"reasoningEffort":"high"')
          expect(JSON.stringify(models)).not.toContain("web_search")
        }),
      { fetch: false },
    )
  }),
)
