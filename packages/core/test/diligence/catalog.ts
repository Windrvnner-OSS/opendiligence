import { expect } from "bun:test"
import path from "node:path"
import { gzipSync } from "node:zlib"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { ModelsDev } from "@opencode/core/models-dev"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { withEnv } from "../fixture/env"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(KV.node))

for (const flag of ["1", undefined]) {
  it.effect(`desktop uses the bundled catalog with OPENCODE_DISABLE_FREE_MODELS=${flag}`, () =>
    withEnv({ OPENCODE_DISABLE_FREE_MODELS: flag }, () =>
      Effect.gen(function* () {
        const requests: string[] = []
        const kv = yield* KV.Service
        const start = (options?: ModelsDev.Options) =>
          Effect.gen(function* () {
            const service = yield* ModelsDev.Service
            yield* service.get()
            yield* TestClock.adjust("6 minutes")
            yield* service.refresh()
            yield* service.refresh(true)
            const picker = yield* service.get(true)
            expect(requests).toEqual([])
            expect(picker.some((provider) => provider.info.id === "openai")).toBe(true)
          }).pipe(
            Effect.provide(
              AppNodeBuilder.build(ModelsDev.node, [
                KV.node.replace(Layer.succeed(KV.Service, kv)),
                ModelsDev.node.replace(ModelsDev.configured(options)),
                LayerNodePlatform.httpFetch.replace(
                  LayerNodePlatform.fetchLayer(async (url) => {
                    requests.push(url instanceof Request ? url.url : String(url))
                    return Response.json({})
                  }),
                ),
              ]),
            ),
          )
        yield* start()
        yield* kv.set("models-dev:v9:catalog", {
          updatedAt: Date.now(),
          version: "unknown",
          base: gzipSync("[]").toString("base64"),
          dateCosts: [],
        })
        yield* start()
        const file = path.join((yield* tmpdirScoped()).path, "models.json")
        yield* Effect.promise(() => Bun.write(file, "{}"))
        yield* start({ fetch: true, snapshot: false, url: "https://mirror.example", file })
      }),
    ),
  )
}
