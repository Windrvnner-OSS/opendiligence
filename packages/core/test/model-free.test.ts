import { Agent } from "@opencode/core/agent"
import { expect, test } from "bun:test"
import path from "node:path"
import { DateTime, Effect, Layer } from "effect"
import { Credential } from "@opencode/core/credential"
import { Installation } from "@opencode/core/diligence/installation"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Money } from "@opencode/schema/money"
import { Hash } from "@opencode/util/hash"
import { withEnv } from "./fixture/env"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const ref = location({ directory: AbsolutePath.make("test") })
const layer = AppNodeBuilder.build(
  LayerNode.group([
    Provider.node,
    Model.node,
    ModelResolver.node,
    SessionRunnerModel.node,
    Integration.node,
    Credential.node,
  ]),
  [Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(ref)))],
)
const free = Model.ID.make("big-pickle")
const paid = Model.ID.make("paid")
const local = Model.ID.make("local")
const other = Provider.ID.make("other")

for (const flag of [undefined, "1"]) {
  for (const providerID of [Provider.ID.opencode, Provider.ID.make("opencode-go")])
    it.effect(`${providerID} catalog with OPENCODE_DISABLE_FREE_MODELS=${flag}`, () =>
      withEnv({ OPENCODE_DISABLE_FREE_MODELS: flag }, () =>
        Effect.gen(function* () {
          const providers = yield* Provider.Service
          const models = yield* Model.Service
          const runner = yield* SessionRunnerModel.Service
          const resolver = yield* ModelResolver.Service
          yield* providers.transform((editor) => {
            editor.update(providerID, () => {})
            editor.models.update(providerID, free, (model) => {
              const zero = Money.USDPerMillionTokens.zero
              model.cost = [{ input: zero, output: zero, cache: { read: zero, write: zero } }]
              model.time.released = 3000
              model.family = Model.Family.make("gpt-luna")
              model.capabilities = { ...model.capabilities, input: ["text"], output: ["text"] }
            })
            editor.models.update(providerID, paid, (model) => {
              model.time.released = 2000
              model.cost = [
                {
                  input: Money.USDPerMillionTokens.make(1),
                  output: Money.USDPerMillionTokens.zero,
                  cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
                },
              ]
            })
            editor.update(other, () => {})
            editor.models.update(other, local, () => {})
          })
          yield* models.transform((editor) => editor.default.set(providerID, free))
          const disabled = flag === "1" || flag === "true"
          expect((yield* models.all()).map((model) => model.id)).toEqual(disabled ? [paid, local] : [free, paid, local])
          expect(yield* models.available()).toEqual(yield* models.all())
          expect((yield* models.default())?.id).toBe(disabled ? paid : free)
          expect((yield* models.get(providerID, free))?.id).toBe(disabled ? undefined : free)
          expect((yield* models.small(providerID))?.id).toBe(disabled ? undefined : free)
          if (!disabled) return
          const session = Session.Info.make({
            id: Session.ID.make("ses_free_model"),
            projectID: Project.ID.global,
            title: "test",
            model: { id: free, providerID },
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
            location: ref,
          })
          const failure = yield* runner
            .resolve(session, models.available, { kind: "primary", agent: Agent.ID.make("build") })
            .pipe(Effect.flip)
          expect(failure.message).toBe(`Model unavailable: ${providerID}/big-pickle`)
          expect(yield* resolver.resolve(Model.Ref.make({ providerID, id: free }))).toBeUndefined()
          // Later transforms cannot restore a free model, even when all paid models are removed.
          yield* models.transform((editor) => {
            editor.update(providerID, free, (model) => {
              model.enabled = true
            })
            editor.remove(providerID, paid)
          })
          expect((yield* models.default())?.providerID).toBe(other)
          expect(yield* models.get(providerID, free)).toBeUndefined()
        }).pipe(Effect.provide(layer)),
      ),
    )
}

it.effect("a model's speeds are offered only while the model is", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const base = Model.ID.make("base")
    const fast = Model.ID.make("base-fast")
    const orphan = Model.ID.make("gone-fast")
    yield* providers.transform((editor) => {
      editor.update(other, () => {})
      editor.models.update(other, base, () => {})
      editor.models.update(other, fast, (model) => {
        model.experimental = { speed: { base, id: "fast", faster: true } }
      })
      // Its model was removed, for example by a provider that does not offer it.
      editor.models.update(other, orphan, (model) => {
        model.experimental = { speed: { base: Model.ID.make("gone"), id: "fast", faster: true } }
      })
    })
    const available = () => models.available().pipe(Effect.map((list) => list.map((model) => model.id).sort()))
    expect(yield* available()).toEqual([base, fast])

    // Disabling the model, as a workspace's settings do by its ID, takes its speeds with it.
    yield* models.transform((editor) => editor.update(other, base, (model) => void (model.enabled = false)))
    expect(yield* available()).toEqual([])
  }).pipe(Effect.provide(layer)),
)

// Installation.protect owns process-wide state, so each installed connection gets its own process.
const installed = process.env.OPENDILIGENCE_FREE_MODELS_TEST
if (!installed)
  for (const [providerID, allowFreeModels, flag, expected] of [
    ["opencode", false, undefined, [paid]],
    ["opencode", true, undefined, [free, paid]],
    ["opencode-go", false, undefined, [free, paid]],
    // The installed app removes OPENCODE_* before it loads Core. This pins what Core does if one is set anyway.
    ["opencode", true, "1", [free, paid]],
  ] as const)
    test(`installed ${providerID} with allowFreeModels=${allowFreeModels} OPENCODE_DISABLE_FREE_MODELS=${flag}`, async () => {
      await using dir = await tmpdir()
      const file = path.join(dir.path, "installation.json")
      await Bun.write(
        file,
        JSON.stringify({
          id: crypto.randomUUID(),
          state: "locked",
          connection: {
            providerID,
            credentialID: "cred_fixture",
            method: "key",
            baseURL: "https://opencode.ai/inference",
            identity: Hash.sha256("fixture-key"),
            allowFreeModels,
          },
        }),
      )
      const child = Bun.spawn(
        [
          process.execPath,
          "test",
          "--preload",
          "./test/diligence/preload.ts",
          "--test-name-pattern",
          "installed catalog",
          import.meta.path,
        ],
        {
          cwd: path.join(import.meta.dir, ".."),
          env: {
            ...process.env,
            OPENDILIGENCE_FREE_MODELS_TEST: JSON.stringify(expected),
            OPENDILIGENCE_INSTALLATION: file,
            OPENCODE_DISABLE_FREE_MODELS: flag,
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      )
      const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      expect(status, stderr).toBe(0)
    })

if (installed)
  it.effect("installed catalog", () =>
    Effect.gen(function* () {
      const providers = yield* Provider.Service
      const models = yield* Model.Service
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const saved = Installation.current()!.connection!
      const connected = Integration.ID.make(saved.providerID)
      const connections = [Provider.ID.opencode, Provider.ID.make("opencode-go")]
      yield* integrations.transform((editor) =>
        connections.forEach((id) => editor.update(Integration.ID.make(id), () => {})),
      )
      yield* credentials.create({
        id: saved.credentialID,
        integrationID: connected,
        value: Credential.Key.make({ type: "key", key: "fixture-key" }),
      })
      const sourceConnection = yield* integrations.connection.active(connected)
      yield* providers.transform((editor) => {
        const zero = Money.USDPerMillionTokens.zero
        // Both catalogs are registered, as in the app. Only the connected provider's may be offered.
        for (const providerID of connections) {
          const model = (id: Model.ID, input: number, released: number) => ({
            ...Model.Info.default(providerID, id),
            time: { released },
            cost: [{ input: Money.USDPerMillionTokens.make(input), output: zero, cache: { read: zero, write: zero } }],
          })
          editor.add({
            info: Provider.Info.empty(providerID),
            models: [model(free, 0, 3000), model(paid, 1, 2000)],
            sourceConnection,
          })
        }
      })
      expect(Installation.desktop).toBe(true)
      expect((yield* models.available()).map((model) => `${model.providerID}/${model.id}`)).toEqual(
        (JSON.parse(installed) as string[]).map((id) => `${connected}/${id}`),
      )
    }).pipe(Effect.provide(layer)),
  )
