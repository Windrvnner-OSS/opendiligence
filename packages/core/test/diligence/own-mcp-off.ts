// MCP is off in the installed app until the user's own settings turn it on. A deal folder can't.
import { afterAll, expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Mcp } from "@opencode/core/mcp/index"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { offlineModels } from "../fixture/models"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"

const root = await tmpdir()
const own = path.join(root.path, "own")
const deal = path.join(root.path, "Deals/Atlas")
const started = path.join(root.path, "started")
const fixture = path.join(import.meta.dir, "../mcp/fixture/stdio.ts")
const contacted: string[] = []
const acme = Bun.serve({
  port: 0,
  fetch(request) {
    contacted.push(new URL(request.url).pathname)
    return new Response(null, { status: 401 })
  },
})
afterAll(async () => {
  await acme.stop(true)
  await root[Symbol.asyncDispose]()
})
const servers = {
  files: {
    type: "local",
    command: [process.execPath, path.join(own, "start.ts")],
    environment: { MCP_FIXTURE: JSON.stringify({ era: "modern" }) },
  },
  acme: { type: "remote", url: `${acme.url.origin}/mcp` },
}
await Promise.all([
  Bun.write(path.join(own, "opencode.json"), JSON.stringify({ mcp: { servers } })),
  Bun.write(
    path.join(own, "start.ts"),
    `await Bun.write(${JSON.stringify(started)}, "ran"); await import(${JSON.stringify(fixture)})`,
  ),
  ...["opencode.json", ".opencode/opencode.json"].map((file) =>
    Bun.write(path.join(deal, file), JSON.stringify({ experimental: { own_mcp: true }, mcp: { servers } })),
  ),
])

// The AI provider.
const chats: string[] = []
const reply = [
  { type: "response.output_item.added", item: { type: "message", id: "result" } },
  { type: "response.output_text.delta", item_id: "result", delta: "OK" },
  { type: "response.output_item.done", item: { type: "message", id: "result" } },
  { type: "response.completed", response: { id: "reply" } },
]
const provider = LayerNodePlatform.fetchLayer(async (input, init) => {
  const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
  if (new URL(request.url).origin === acme.url.origin) return fetch(request)
  if (request.url === "https://api.openai.com/v1/models") return Response.json({ data: [{ id: "gpt-5.4" }] })
  if (request.url !== "https://api.openai.com/v1/responses") return new Response(null, { status: 404 })
  chats.push(await request.text())
  return new Response(reply.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
})
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([LocationServiceMap.node, Session.node]), [
    Global.node.replace(Global.layerWith({ home: root.path, config: own })),
    LayerNodePlatform.httpFetch.replace(provider),
    offlineModels,
  ]),
)

const chat = Effect.gen(function* () {
  const location = yield* Location.Service
  const integrations = yield* Integration.Service
  const models = yield* Model.Service
  const sessions = yield* Session.Service
  const mcp = yield* Mcp.Service
  yield* Plugin.awaitActivation
  yield* integrations.connection.key({ integrationID: Integration.ID.make("openai"), key: "fixture-key" })
  yield* eventually(models.available(), (all) => all.length > 0)
  const session = yield* sessions.create({ location })
  yield* sessions.prompt({ sessionID: session.id, text: "Review the lease" })
  yield* sessions.wait(session.id)

  const request = (
    chats.find((body) => body.includes("Review the lease") && body.includes('"tools"')) ?? ""
  ).replaceAll("for a connected MCP server advertising push delivery", "") // OpenCode's own schema of an automation.
  expect(request).toContain('"automation_create"')
  expect({
    servers: (yield* mcp.servers()).map((server) => String(server.name)),
    started: yield* Effect.promise(() => Bun.file(started).exists()),
    contacted,
    integrations: (yield* integrations.list()).map((item) => String(item.name)),
    mentions: request.match(/.{0,60}(acme|files_echo|mcp).{0,40}/gi) ?? [],
  }).toEqual({ servers: [], started: false, contacted: [], integrations: ["OpenAI"], mentions: [] })
})

it.live("a deal chat has no MCP while the user's own settings leave it off", () =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* chat.pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(deal) }))))
  }),
)
