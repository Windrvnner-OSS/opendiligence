import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Deferred, Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("answers with the model named in the request, and stops when the caller goes away", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-session-generate-")).path
    const arrived = yield* Deferred.make<void>()
    const stopped = yield* Deferred.make<void>()
    const provider = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          fetch: async (request) => {
            const body = await request.json()
            if (body.model === "stuck") {
              request.signal.addEventListener("abort", () => Effect.runSync(Deferred.succeed(stopped, undefined)))
              Effect.runSync(Deferred.succeed(arrived, undefined))
              return new Promise<Response>(() => {})
            }
            const chunk = (delta: object, finish_reason: string | null) =>
              `data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
            return new Response(
              chunk({ role: "assistant", content: `From ${body.model}` }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
              { headers: { "content-type": "text/event-stream" } },
            )
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      config: {
        directory: root,
        project: false,
        content: JSON.stringify({
          providers: {
            local: {
              name: "Local",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `${provider.url}v1`, apiKey: "made-up" },
              models: { first: {}, second: {}, stuck: {} },
            },
          },
        }),
      },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const client = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    const first = { providerID: "local", id: "first" }
    const session = yield* Effect.promise(() =>
      client.session.create({ title: "Aside", model: first, location: { directory: root } }),
    )
    const ask = (experimental?: { model: { providerID: string; id: string } }, signal?: AbortSignal) =>
      client.session.generate({ sessionID: session.id, prompt: "Aside", experimental }, { signal })

    expect((yield* Effect.promise(() => ask())).text).toBe("From first")
    expect((yield* Effect.promise(() => ask({ model: { ...first, id: "second" } }))).text).toBe("From second")
    expect((yield* Effect.promise(() => client.session.get({ sessionID: session.id }))).model).toMatchObject(first)

    const controller = new AbortController()
    const abandoned = ask({ model: { ...first, id: "stuck" } }, controller.signal).then(
      () => "answered",
      () => "ended",
    )
    yield* Deferred.await(arrived)
    controller.abort()
    yield* Deferred.await(stopped)
    expect(yield* Effect.promise(() => abandoned)).toBe("ended")
  }),
)
