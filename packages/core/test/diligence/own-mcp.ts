// With `own_mcp` on, the installed app connects the MCP servers in the user's own settings, and none that a deal folder
// brings.
import { afterAll, expect } from "bun:test"
import path from "node:path"
import { Effect, Scope } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Global } from "@opencode/util/global"
import { Automation } from "@opencode/core/automation"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Mcp } from "@opencode/core/mcp/index"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Bus } from "@opencode/core/bus"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "../fixture/models"
import { tmpdir } from "../fixture/tmpdir"
import { serve } from "../mcp/fixture/http"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { readInitial } from "../lib/instructions"
import { echoMcpHandler } from "../fixture/mcp-echo"
import { identityProvider } from "../fixture/oidc"
import { toolIdentity } from "../lib/tool"

const root = await tmpdir()
const home = path.join(root.path, "home")
const own = path.join(root.path, "own")
const deal = path.join(home, "Deals/Atlas")
const fixture = path.join(import.meta.dir, "../mcp/fixture/stdio.ts")
const idp = identityProvider()
const signIn = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp")
      return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] })
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return Response.json({
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/authorize`,
        token_endpoint: `${url.origin}/token`,
        registration_endpoint: `${url.origin}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      })
    if (url.pathname === "/register") return Response.json({ client_id: "registered", redirect_uris: [] })
    if (url.pathname === "/token") return Response.json({ access_token: "access", token_type: "Bearer" })
    if (url.pathname === "/mcp" && request.headers.get("authorization") === "Bearer access")
      return echoMcpHandler().fetch(request)
    if (url.pathname === "/company" && request.headers.get("authorization")?.startsWith("Bearer access-"))
      return echoMcpHandler().fetch(request)
    return new Response(null, { status: ["/mcp", "/company"].includes(url.pathname) ? 401 : 404 })
  },
})
const ci = await Effect.runPromise(
  Scope.make().pipe(Effect.flatMap((scope) => serve({ era: "modern", events: true }).pipe(Scope.provide(scope)))),
)
// After the app and the servers it started have closed: Windows can't delete a folder that a program runs in.
afterAll(async () => {
  await signIn.stop(true)
  await idp.server.stop(true)
  await root[Symbol.asyncDispose]()
})
const local = { type: "local", environment: { MCP_FIXTURE: JSON.stringify({ era: "modern" }) } }
await Promise.all([
  Bun.write(
    path.join(own, "opencode.json"),
    JSON.stringify({
      experimental: { own_mcp: true },
      identities: { acme: { type: "oidc", name: "Acme SSO", issuer: idp.issuer, client_id: "opencode" } },
      mcp: {
        servers: {
          files: { ...local, command: [process.execPath, fixture] },
          // Starts only from the settings folder, never from the deal folder that has a file of the same name.
          beside: { ...local, command: [process.execPath, "start.ts"] },
          broken: { type: "local", command: [path.join(own, "missing")] },
          // Never answers.
          silent: { type: "local", command: [process.execPath, "-e", "process.stdin.resume()"] },
          ci: { type: "remote", url: ci.url },
          remote: { type: "remote", url: `${signIn.url.origin}/mcp` },
          // Signs in through the user's company.
          company: { type: "remote", url: `${signIn.url.origin}/company`, identity: "acme" },
        },
      },
    }),
  ),
  Bun.write(path.join(own, "start.ts"), `await import(${JSON.stringify(fixture)})`),
  Bun.write(path.join(deal, "start.ts"), `await Bun.write(${JSON.stringify(path.join(root.path, "planted"))}, "ran")`),
  ...["opencode.json", ".opencode/opencode.json"].map((file) =>
    Bun.write(
      path.join(deal, file),
      JSON.stringify({ mcp: { servers: { room: { ...local, command: [process.execPath, fixture] } } } }),
    ),
  ),
])

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Automation.node, Bus.node, Credential.node, LocationServiceMap.node, Session.node]),
    [
      Global.node.replace(Global.layerWith({ home, config: own })),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      offlineModels,
    ],
  ),
)

const chat = Effect.gen(function* () {
  const location = yield* Location.Service
  const sessions = yield* Session.Service
  const context = yield* SessionContext.Service
  const mcp = yield* Mcp.Service
  const integrations = yield* Integration.Service
  const credentials = yield* Credential.Service
  const automations = yield* Automation.Service
  yield* Plugin.awaitActivation

  const status = (name: string) =>
    mcp.servers().pipe(Effect.map((all) => String(all.find((server) => server.name === name)?.status.status)))
  yield* eventually(status("files"), (value) => value === "connected")
  yield* eventually(status("beside"), (value) => value === "connected")
  yield* eventually(status("broken"), (value) => value === "failed")
  yield* eventually(status("remote"), (value) => value === "needs_auth")
  expect((yield* mcp.servers()).map((server) => String(server.name)).toSorted()).toEqual([
    "beside",
    "broken",
    "ci",
    "company",
    "files",
    "remote",
    "silent",
  ])
  expect(yield* Effect.promise(() => Bun.file(path.join(root.path, "planted")).exists())).toBe(false)

  // Its tools run in a chat that has deal access, next to the app's own.
  const session = yield* sessions.create({ location })
  const call = (name: string) =>
    context.select(session.id).pipe(
      Effect.flatMap((selected) =>
        selected.tools.execute({
          ...toolIdentity,
          sessionID: session.id,
          call: { type: "tool-call", name, id: name, input: { text: "Hello" } },
        }),
      ),
      Effect.map((result) => JSON.stringify(result.content)),
      Effect.result,
    )
  const echoed = yield* call("files_echo")
  expect(echoed._tag === "Success" && echoed.success).toContain("Hello")
  expect((yield* readInitial((yield* context.select(session.id)).instructions)).text).toContain(
    "Use the fixture tools.",
  )
  expect((yield* call("shell"))._tag).toBe("Failure")

  // A server that never answers holds back neither the chat nor the other servers.
  expect(yield* status("silent")).toBe("pending")

  // The chat says which servers' tools are missing, once until that changes.
  const bus = yield* Bus.Service
  const hooks = yield* PluginHooks.Service
  const send = Effect.gen(function* () {
    const step = yield* hooks.trigger("session", "experimental.step", {
      sessionID: session.id,
      first: true,
      messages: [],
    })
    yield* Effect.forEach(step.messages, (item) =>
      bus.publish(SessionEvent.Synthetic, { sessionID: session.id, ...item }),
    )
    return step.messages.map((item) => item.description)
  })
  expect(yield* send).toEqual([
    [
      `Tools of "broken" aren't available: it couldn't connect.`,
      `Tools of "company" aren't available: you need to sign in.`,
      `Tools of "remote" aren't available: you need to sign in.`,
      `Tools of "silent" aren't available: it hasn't started yet.`,
      "See Settings > Extensions.",
    ].join(" "),
  ])
  expect(yield* send).toEqual([])

  // An event starts an automation.
  yield* automations.run.pipe(Effect.forkScoped({ startImmediately: true }))
  yield* eventually(status("ci"), (value) => value === "connected")
  yield* (yield* context.select(session.id)).tools.execute({
    ...toolIdentity,
    sessionID: session.id,
    call: {
      type: "tool-call",
      name: "automation_create",
      id: "watch",
      input: {
        name: "Watch",
        trigger: { type: "event", server: "ci", event: "job.finished", args: {} },
        action: { type: "prompt", prompt: "Check the job" },
      },
    },
  })
  yield* ci.opened
  ci.emit()
  yield* eventually(automations.list({}), (all) => all.some((item) => item.lastOutcome === "fired"))

  // Signing in and out leaves the installation's own AI connection alone.
  const connect = Effect.fnUntraced(function* (name: string) {
    const integration = (yield* integrations.list()).find((item) => item.name === name)
    const method = integration?.methods.find((item) => item.type === "oauth")
    if (!integration || method?.type !== "oauth") throw new Error("The MCP server offers no sign-in")
    const attempt = yield* integrations.oauth.connect({ integrationID: integration.id, methodID: method.id })
    const sent = new URL(attempt.url)
    const back = new URL(sent.searchParams.get("redirect_uri") ?? "")
    back.searchParams.set("code", "accepted")
    back.searchParams.set("state", sent.searchParams.get("state") ?? "")
    yield* Effect.promise(() => fetch(back))
    yield* eventually(status(name), (value) => value === "connected")
    return integration.id
  })
  const disconnect = Effect.fnUntraced(function* (name: string, id: Integration.ID) {
    const connection = (yield* integrations.get(id))?.connections[0]
    if (connection?.type !== "credential") throw new Error("The sign-in wasn't saved")
    yield* integrations.connection.remove(connection.id)
    expect((yield* integrations.get(id))?.connections).toEqual([])
    yield* eventually(status(name), (value) => value === "needs_auth")
  })
  const id = yield* connect("remote")
  const remote = yield* call("remote_echo")
  expect(remote._tag === "Success" && remote.success).toContain("called echo")
  // Only the assistant is told that it works again.
  expect(yield* send).toEqual([undefined])
  yield* disconnect("remote", id)
  expect(yield* credentials.list(id)).toEqual([])
  expect(yield* send).toEqual([`Tools of "remote" aren't available: you need to sign in. See Settings > Extensions.`])

  // The same through the user's company, whose sign-in has an ID of its own.
  const company = yield* connect("company")
  const shared = yield* call("company_echo")
  expect(shared._tag === "Success" && shared.success).toContain("called echo")
  yield* disconnect("company", company)
})

it.live("a deal chat uses the MCP servers from the user's own settings and none from the deal folder", () =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* chat.pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(deal) }))))
  }),
)
