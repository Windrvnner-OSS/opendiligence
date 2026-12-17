import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { it } from "../../../core/test/lib/effect"
import { createRoutes } from "../../src/routes"
import { pluginsLoaded } from "../fixture/routes"

// One cold desktop server on a fresh installation profile. Synthetic provider, controlled transport.
const lists = "https://api.openai.com/v1/models"
const responses = "https://api.openai.com/v1/responses"
const sent: Request[] = []
let discovery: "ok" | "503" | "403" = "503"
let reply: "ready" | "blank" = "blank"

const fetch = async (input: Request | string | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  if (!request.url.startsWith("https://api.openai.com/")) return new Response(null, { status: 404 })
  sent.push(request.clone())
  if (request.url === lists)
    return discovery === "ok"
      ? Response.json({ data: [{ id: "gpt-5.5" }] })
      : new Response(null, { status: Number(discovery) })
  if (request.url !== responses) return new Response(null, { status: 404 })
  const text = reply === "blank" ? " " : "Ready"
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" }
  return new Response(
    [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: text },
      { type: "response.output_item.done", output_index: 0, item: { ...item, content: [{ type: "output_text", text }] } },
      { type: "response.completed", response: { id: "resp_1", status: "completed" } },
    ]
      .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )
}

it.live("a typed model ID reaches Connect and Settings only through its test", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-manual-model-")
    const context = yield* Layer.build(
      createRoutes({
        password: "secret",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
        fetch,
        config: { directory: tmp.path, project: false },
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    const request = (method: "GET" | "POST", route: string, body?: unknown) =>
      Effect.promise(async (signal) => {
        const url = new URL(route, "http://opencode.local")
        url.searchParams.set("location[directory]", tmp.path)
        const response = await handler(
          new Request(url, {
            method,
            headers: {
              authorization: `Basic ${btoa("opencode:secret")}`,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal,
          }),
        )
        return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
      })
    const posts = () => sent.filter((item) => item.method === "POST")
    const test = "/api/experimental/integration/openai/model/test"
    yield* pluginsLoaded(context, tmp.path)

    // Only an unreadable list tells Connect that an ID may be entered by hand. A refusal stays a refusal.
    const outage = yield* request("POST", "/api/integration/openai/connect/key", { key: "fixture-key" })
    expect(outage.status).toBe(400)
    expect(outage.body).toMatchObject({ _tag: "InvalidRequestError", kind: "model_discovery_unavailable" })
    expect(outage.body.message).toContain("OpenAI")
    expect(outage.body.message).toContain("https://api.openai.com/v1")
    discovery = "403"
    const refused = yield* request("POST", "/api/integration/openai/connect/key", { key: "fixture-key" })
    expect(refused.body).toMatchObject({ _tag: "InvalidRequestError", kind: "integration_authorization" })
    expect((yield* request("POST", test, { modelID: "gpt-5.4", key: "fixture-key" })).status).toBe(400)
    discovery = "503"

    // An untested ID cannot finish setup, and the test endpoint is not a way to send anything else.
    const untested = yield* request("POST", "/api/integration/openai/connect/key", {
      key: "fixture-key",
      experimental: { model: "gpt-5.4" },
    })
    expect(untested.status).toBe(400)
    expect((yield* request("POST", test, { modelID: "not-a-model", key: "fixture-key" })).status).toBe(400)
    const unknown = yield* request("POST", "/api/experimental/integration/missing/model/test", { modelID: "x" })
    expect(unknown.body).toMatchObject({ _tag: "InvalidRequestError", kind: "integration_policy" })
    expect(posts()).toHaveLength(0)
    const failed = yield* request("POST", test, {
      modelID: "gpt-5.4",
      key: "fixture-key",
      prompt: "Summarize the deal",
      messages: [{ role: "user", content: "Summarize the deal" }],
      tools: [{ name: "read" }],
    })
    expect(failed.status).toBe(400)
    expect(failed.body).toMatchObject({ _tag: "InvalidRequestError", kind: "integration_authorization" })
    expect(JSON.stringify(failed.body)).not.toContain("fixture-key")
    expect(posts()).toHaveLength(1)
    const body = yield* Effect.promise(() => posts()[0]!.text())
    expect(body).toContain("Reply OK")
    expect(body).not.toContain("Summarize")
    expect(body).not.toContain("read")
    expect((yield* request("GET", "/api/model")).body.data).toEqual([])

    reply = "ready"
    const verified = yield* request("POST", test, { modelID: "gpt-5.4", key: "fixture-key" })
    expect(verified).toMatchObject({ status: 200, body: { data: { status: "verified" } } })
    expect(posts()).toHaveLength(2)
    const connected = yield* request("POST", "/api/integration/openai/connect/key", {
      key: "fixture-key",
      experimental: { model: "gpt-5.4" },
    })
    expect(connected.status).toBe(204)
    const locked = yield* request("GET", "/api/integration/openai")
    expect(locked.body.data.metadata.installation).toMatchObject({
      state: "locked",
      baseURL: "https://api.openai.com/v1",
      manualModels: ["gpt-5.4"],
    })

    // Settings adds to and removes from the saved connection. Another provider stays out of reach.
    const added = yield* request("POST", test, { modelID: "gpt-5.5" })
    expect(added).toMatchObject({ status: 200, body: { data: { status: "saved" } } })
    expect(posts()).toHaveLength(3)
    const other = yield* request("POST", "/api/experimental/integration/anthropic/model/test", { modelID: "x" })
    expect(other.body).toMatchObject({ _tag: "InvalidRequestError", kind: "integration_policy" })
    const remove = "/api/experimental/integration/openai/model/remove"
    expect((yield* request("POST", remove, { modelID: "gpt-5.5" })).status).toBe(204)
    expect((yield* request("GET", "/api/integration/openai")).body.data.metadata.installation.manualModels).toEqual([
      "gpt-5.4",
    ])
    expect(posts()).toHaveLength(3)
    for (const item of posts()) expect(item.url).toBe(responses)
  }),
)
