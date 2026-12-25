import { expect, test } from "bun:test"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { ToolDefinition } from "@opencode/ai"
import { AI, ai } from "@opencode/ai/effect"
import { Credential } from "@opencode/core/credential"
import { DiligenceSend } from "@opencode/core/diligence/send"
import { ModelResolver } from "@opencode/core/model-resolver"
import { ModelsDev } from "@opencode/core/models-dev"
import { Provider } from "@opencode/core/provider"

// The packages whose chat models can use the Gemini format. The format itself is checked below.
const packages = new Set([
  "@opencode/ai/providers/google",
  "@opencode/ai/providers/google/interactions",
  "@opencode/ai/providers/google-vertex/gemini",
])
const settings = { baseURL: "https://gemini.example/v1", project: "deal", location: "global" }

test("the send check knows every part of a request to each bundled Gemini model and variant", async () => {
  const snapshots = await Effect.runPromise(
    ModelsDev.decodeSnapshot(await Bun.file(import.meta.dir + "/../../src/models-dev/snapshot.txt").text()),
  )
  const refused: string[] = []
  const providers = new Set<string>()
  for (const provider of ModelsDev.view(snapshots, true)) {
    for (const model of provider.models) {
      const name = model.package ?? provider.info.package
      if (!packages.has(name)) continue
      for (const variant of [undefined, ...(model.variants ?? []).map((item) => item.id)]) {
        const selected = await Effect.runPromise(ModelResolver.withVariant({ ...model, package: name }, variant))
        const language = await Effect.runPromise(
          ModelResolver.fromCatalogModel(
            {
              ...selected,
              settings: Provider.mergeOverlay(
                Provider.mergeOverlay(provider.info.settings, Provider.modelSettings(selected.settings)),
                settings,
              ),
            },
            Credential.Key.make({ type: "key", key: "synthetic" }),
          ),
        )
        if (language.api.name !== "generate-content") continue
        const fetch: typeof globalThis.fetch = Object.assign(
          async (input: Request | URL | string, init?: RequestInit) => {
            const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
            const body = await request.text()
            const part = DiligenceSend.refusedPart(language, body)
            if (part) refused.push(`${provider.info.id}/${model.id} ${variant ?? "default"}: ${part}`)
            providers.add(provider.info.id)
            return new Response(null, { status: 400 })
          },
          { preconnect: globalThis.fetch.preconnect },
        )
        await Effect.runPromise(
          ai
            .generate({
              model: language,
              system: "Read the deal files.",
              prompt: "Reply OK",
              tools: [
                ToolDefinition.make({ name: "read", description: "Read a file", inputSchema: { type: "object" } }),
              ],
              http: { fetch },
            })
            .pipe(Effect.provide(AI.layer), Effect.provide(FetchHttpClient.layer), Effect.flip),
        )
      }
    }
  }
  expect(refused).toEqual([])
  expect([...providers]).toEqual(expect.arrayContaining(["google", "google-vertex", "opencode"]))
})
