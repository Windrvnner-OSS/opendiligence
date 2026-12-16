import { BlobStore } from "@opencode/core/blob-store"
import { Agent } from "@opencode/core/agent"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { SessionContext } from "@opencode/core/session/context"
import { expect } from "bun:test"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import path from "node:path"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { Effect } from "effect"
import { AI, ai, Message } from "@opencode/ai/effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { Installation } from "@opencode/core/diligence/installation"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionExecution } from "@opencode/core/session/execution"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { organizationPolicy } from "../fixture/policy"
import { tempLocationLayer } from "../fixture/location"
import { promptLocationNode } from "../fixture/prompt-location"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"

const file = process.env.OPENDILIGENCE_INSTALLATION!
const scenario = process.env.SCENARIO!
const sent: Request[] = []
let entitlement: string[] | undefined
let restoring = false
let onReply: (() => Promise<void>) | undefined
const base = "https://north.example/deployment"
const list = "https://api.openai.com/v1/models"
const url = "https://api.openai.com/v1/responses"
const zen = "https://opencode.ai/inference/v1/models"
const free = "seaglass-alpha-free"
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      LayerNodePlatform.httpClient,
      BlobStore.node,
      Model.node,
      ModelResolver.node,
      Integration.node,
      Plugin.node,
      PluginSupervisor.node,
      Credential.node,
      Session.node,
      SessionRunnerModel.node,
      SessionContext.node,
      Location.node,
      KV.node,
    ]),
    [
      Database.node.replace(Database.configured({ path: "shared.db" })),
      Global.node.replace(Global.layerWith({ data: path.dirname(file) })),
      Config.node.replace(
        Config.testLayer(
          scenario === "free-only"
            ? [
                organizationPolicy([
                  { action: "provider.use", resource: "openai", effect: "deny" },
                  { action: "integration.use", resource: "anthropic", effect: "deny" },
                  { action: "provider.use", resource: "cohere-north", effect: "deny" },
                ]),
              ]
            : [],
        ),
      ),
      Location.node.replace(tempLocationLayer),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      LayerNodePlatform.httpFetch.replace(
        LayerNodePlatform.fetchLayer(async (input, init) => {
          const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
          sent.push(req)
          if (req.method === "POST") await onReply?.()
          if (req.headers.get("authorization") === "Bearer invalid") return new Response(null, { status: 401 })
          if (req.url === base + "/v1/signin") {
            const { email, password } = JSON.parse(await req.text())
            if (password !== " synthetic password ") return Response.json({ message: password }, { status: 401 })
            return Response.json({ token: email === "user@example.test" ? "rotated-token" : "other-token" })
          }
          if (req.url === base + "/v1/users/me")
            return Response.json({
              id: req.headers.get("authorization") === "Bearer other-token" ? "other" : "original",
            })
          if (req.url === zen && entitlement) return Response.json({ data: entitlement.map((id) => ({ id })) })
          if (req.url === list && scenario === "chatgpt")
            return Response.json({
              models: entitlement?.map((slug) => ({ slug, visibility: "list", supported_in_api: true })),
            })
          if (req.url === list && restoring) return Response.json({ data: [{ id: "gpt-5.4" }] })
          if (req.url === list) return Response.json({ data: [{ id: "gpt-5.5" }, { id: "gpt-5.4" }] })
          if (req.url === zen)
            return Response.json({ data: [{ id: free }, { id: "gpt-5.4" }, { id: "mistral-large-4" }] })
          if (req.url === "https://api.anthropic.com/v1/models")
            return Response.json({ data: [{ id: "claude-sonnet-4-6" }] })
          if (req.method === "POST" && req.url !== url && req.url !== base + "/v1/chat")
            return new Response(null, { status: 400 })
          if (req.url === base + "/v2/models")
            return Response.json({
              data: [
                { id: "record", name: "chat", display_name: "Chat", provider: { instance: "Local", name: "test" } },
              ],
            })
          if (req.url === base + "/v1/chat")
            return Response.json({
              conversation_id: "hidden",
              messages: [{ content: "done" }],
              finish_reason: "COMPLETE",
            })
          if (req.headers.has("echo-error"))
            return Response.json({ error: { message: "Incorrect API key provided: fixture-key" } }, { status: 401 })
          if (req.headers.has("redirect-test")) return Response.redirect("https://elsewhere.example", 307)
          return Response.json({})
        }),
      ),
    ],
  ),
)

it.live("sidecar connection: " + scenario, () =>
  Effect.gen(function* () {
    const models = yield* Model.Service
    const integrations = yield* Integration.Service
    const resolver = yield* ModelResolver.Service
    const credentials = yield* Credential.Service
    const sessions = yield* Session.Service
    const runner = yield* SessionRunnerModel.Service
    const location = yield* Location.Service
    const kv = yield* KV.Service
    const blobs = yield* BlobStore.Service
    const bytes = BlobStore.Bytes.of(new TextEncoder().encode("prior attachment"))
    if (scenario === "setup") yield* blobs.stage(bytes)
    expect(yield* Effect.promise(() => Bun.file(blobs.path(bytes.hash)).exists())).toBe(
      scenario === "setup" || scenario === "repair",
    )
    yield* Plugin.awaitActivation
    const openai = Integration.ID.make("openai")
    const connect = (id: string, key = "fixture-key", answer?: Record<string, string | boolean>) =>
      integrations.connection.key({ integrationID: Integration.ID.make(id), key, answer })
    if (scenario === "incomplete-north") {
      expect(Installation.current()).toBeUndefined()
      expect(yield* integrations.list()).toEqual([])
      expect(yield* models.available()).toEqual([])
      expect(sent).toHaveLength(0)
      return
    }
    if (scenario !== "repair") {
      expect((yield* models.available()).length).toBe(0)
      expect(yield* resolver.resolve()).toBeUndefined()
      expect(yield* credentials.all()).toHaveLength(0)
      expect(yield* kv.get("prior-session")).toBeUndefined()
      expect(sent).toHaveLength(0)
      expect(process.env.OPENCODE_DISABLE_FREE_MODELS).toBe("1")
      expect((yield* integrations.get(Integration.ID.make("opencode")))?.methods).toMatchObject([
        { type: "key", form: [{ default: false }] },
      ])
    }
    // Exercise the bundled transport's actual wire path. Stop at the recorder with a controlled rejection.
    const record = (model: Model.Info, prompt = "synthetic") =>
      resolver
        .resolveModel(model)
        .pipe(
          Effect.flatMap((resolved) =>
            ai
              .generate({ model: resolved.model, http: { fetch: resolved.fetch }, prompt })
              .pipe(Effect.provide(AI.layer), Effect.flip),
          ),
        )
    if (scenario === "chatgpt") {
      const methodID = Integration.MethodID.make("chatgpt-token-sharing")
      const clientID = "oaiapp_issued"
      const keys = yield* Effect.promise(() => generateKeyPair("RS256"))
      // This fixture runs in its own process. The browser callback uses fetch outside the HTTP layer.
      let nonce: string
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const target = input instanceof Request ? input.url : String(input)
          if (target === "https://auth.openai.com/.well-known/jwks.json")
            return Response.json({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: "fixture", alg: "RS256" }] })
          if (target !== "https://auth.openai.com/api/accounts/oauth/token") throw new Error("Unexpected request")
          const token = await new SignJWT({ sub: "user-1", nonce, chatgpt_account_id: "workspace-1" })
            .setProtectedHeader({ alg: "RS256", kid: "fixture" })
            .setIssuer("https://auth.openai.com")
            .setAudience(clientID)
            .setIssuedAt()
            .setExpirationTime("1h")
            .sign(keys.privateKey)
          return Response.json({
            token_type: "bearer",
            access_token: "synthetic-" + sent.length,
            refresh_token: "synthetic-refresh",
            expires_in: 3600,
            scope: "chatgpt.tokens.use.direct",
            id_token: token,
          })
        },
        { preconnect: () => {} },
      )
      for (const ids of [[], ["unsupported"], ["gpt-5.5"]]) {
        entitlement = ids
        const attempt = yield* integrations.oauth.connect({ integrationID: openai, methodID })
        const params = new URL(attempt.url).searchParams
        nonce = params.get("nonce")!
        const callback = new URL(params.get("redirect_uri")!)
        callback.searchParams.set("state", params.get("state")!)
        callback.searchParams.set("code", "fixture")
        callback.searchParams.set("client_id", clientID)
        const target = { integrationID: openai, attemptID: attempt.attemptID }
        yield* integrations.oauth.complete({ ...target, code: callback.href })
        const result = yield* eventually(integrations.oauth.status(target), (value) => value.status !== "pending")
        if (ids.includes("gpt-5.5")) expect(result.status).toBe("complete")
        else {
          expect(result).toMatchObject({ status: "failed", message: expect.stringContaining("No usable chat models") })
          expect(Installation.current()?.state).toBe("setup")
          expect(yield* credentials.all()).toHaveLength(0)
        }
      }
      const saved = Installation.current()!.connection!
      const [choice] = yield* eventually(models.available(), (xs) => xs.length === 1)
      expect(sent.filter((r) => r.url === list)).toHaveLength(3)
      const resolved = yield* resolver.resolveModel(choice)
      yield* record(choice, "x".repeat(2 ** 20))
      const post = sent.at(-1)!
      expect(post.url).toBe(url)
      expect(post.headers.get("content-encoding")).toBe("zstd")
      const json = yield* Effect.promise(async () => zstdDecompressSync(await post.bytes()).toString())
      expect(json.length).toBeGreaterThan(2 ** 20)
      expect(JSON.parse(json).model).toBe("gpt-5.5")
      const altered = yield* Effect.tryPromise(() =>
        resolved.fetch!(url, { method: "POST", headers: post.headers, body: zstdCompressSync('{"model":"other"}') }),
      ).pipe(Effect.result)
      expect(altered._tag).toBe("Failure")
      expect(sent.filter((r) => r.method === "POST")).toHaveLength(1)
      yield* credentials.remove(saved.credentialID)
      const attempt = yield* integrations.oauth.connect({ integrationID: openai, methodID })
      yield* integrations.oauth.cancel({ integrationID: openai, attemptID: attempt.attemptID })
      const params = new URL(attempt.url).searchParams
      expect(params.get("client_id")).toBe("oaiapp_issued")
      expect(params.has("agent_name_hint")).toBe(false)
      expect(sent.every((r) => r.url === list || r.url === url)).toBe(true)
      return
    }
    if (scenario === "anthropic") {
      yield* connect("anthropic")
      const [choice] = yield* eventually(models.available(), (xs) => xs.length > 0)
      expect(sent.filter((r) => r.method === "GET")).toHaveLength(1)
      yield* record(choice)
      expect(sent.filter((r) => r.method === "POST").map((r) => r.url)).toEqual([
        "https://api.anthropic.com/v1/messages?beta=true",
      ])
      return
    }
    if (scenario === "free-only") {
      for (const id of ["openai", "anthropic", "cohere-north"]) {
        const result = yield* connect(id, "fixture-key", id === "cohere-north" ? { baseURL: base } : undefined).pipe(
          Effect.result,
        )
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure") expect(result.failure.message).toContain("policy")
        expect(Installation.current()?.state).toBe("setup")
        expect(yield* credentials.all()).toHaveLength(0)
      }
      for (const ids of [[free], ["gemini-3.1-pro"], ["unknown-model"], ["gemini-embedding-001"], []]) {
        entitlement = ids
        const result = yield* connect("opencode").pipe(Effect.result)
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure") expect(result.failure.message).toMatch(/no .*models?/i)
        expect(Installation.current()?.state).toBe("setup")
        expect(yield* credentials.all()).toHaveLength(0)
        expect(yield* models.available()).toHaveLength(0)
      }
      entitlement = [free]
      yield* connect("opencode", "fixture-key", { allowFreeModels: true })
      const [choice] = yield* eventually(models.available(), (xs) => xs.length === 1)
      expect(choice.id).toBe(Model.ID.make(free))
      expect(yield* resolver.fallback()).toBeUndefined()
      yield* record(choice)
      expect(sent.at(-1)?.method).toBe("POST")
      return
    }
    if (scenario === "off" || scenario === "opt-in") {
      const opted = scenario === "opt-in"
      yield* connect("opencode", "fixture-key", opted ? { allowFreeModels: true } : undefined)
      const choices = yield* eventually(models.available(), (xs) => xs.length > 0)
      expect(sent.filter((r) => r.url === zen)).toHaveLength(1)
      expect(choices.some(Model.isFree)).toBe(opted)
      expect(process.env.OPENCODE_DISABLE_FREE_MODELS).toBe(opted ? undefined : "1")
      expect(Model.isFree((yield* resolver.fallback())!)).toBe(false)
      const ref = Model.Ref.make({ providerID: Provider.ID.opencode, id: Model.ID.make(free) })
      expect(Boolean(yield* resolver.resolve(ref))).toBe(opted)
      expect((yield* SubagentTool.resolveModelRef(models, "opencode/" + free).pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* integrations.get(Integration.ID.make("opencode")))?.metadata?.installation).toMatchObject({
        allowFreeModels: opted,
      })
      expect((yield* connect("opencode", "fixture-key", { allowFreeModels: !opted }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      expect(sent.every((r) => r.url === zen)).toBe(true)
      yield* record(choices.find((m) => m.id === "mistral-large-4")!)
      if (opted) yield* record(choices.find(Model.isFree)!)
      expect(sent.filter((r) => r.method === "POST").map((r) => r.url)).toEqual(
        Array(opted ? 2 : 1).fill("https://opencode.ai/inference/openai/v1/chat/completions"),
      )
      return
    }
    if (scenario === "north") {
      const north = "cohere-north"
      const password = " synthetic password "
      const login = { authentication: "password", email: "user@example.test" }
      const failed = yield* connect(north, "incorrect", { baseURL: base, ...login }).pipe(Effect.result)
      expect(failed._tag).toBe("Failure")
      expect(JSON.stringify(failed)).not.toContain("incorrect")
      expect(Installation.current()?.state).toBe("setup")
      expect(yield* credentials.all()).toHaveLength(0)
      expect(sent.map((r) => r.url)).toEqual([base + "/v1/signin"])
      // A previous service may have stopped between writing the staging file and renaming it.
      const abandoned = file + "." + Installation.current()!.id
      yield* Effect.promise(() => Bun.write(abandoned, "incomplete"))
      yield* connect(north, "fixture-key", { baseURL: base + "///", authentication: "token" })
      expect(sent.slice(1, 3).map((r) => r.url)).toEqual([base + "/v1/users/me", base + "/v2/models"])
      const [choice] = yield* eventually(models.available(), (xs) => xs.length > 0)
      const resolved = yield* resolver.resolveModel(choice)
      expect(sent.filter((r) => r.url === base + "/v2/models")).toHaveLength(1)
      const context = yield* SessionContext.Service
      const session = yield* sessions.create({ location, model: resolved.ref })
      const selection = yield* context.select(session.id)
      expect(selection.tools.definitions.length).toBeGreaterThan(0)
      for (const kind of ["title", "compaction", "generate"] as const) {
        const prepared = yield* context.request[kind]({
          model: resolved,
          session,
          agent: selection.agent.id,
          system: [],
          messages: [Message.user("summary")],
          tools: selection.tools,
        })
        const response = yield* ai.generate(prepared.request).pipe(Effect.provide(AI.layer))
        expect(Message.text(response.message)).toBe("done")
        expect(yield* Effect.promise(() => sent.at(-1)!.json())).toMatchObject({ model: "chat", tools: [] })
      }
      expect((yield* connect(north, "fixture-key", { baseURL: base + "-other" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      const id = Installation.current()!.connection!.credentialID
      onReply = () => Effect.runPromise(integrations.connection.remove(id))
      const result = yield* ai
        .generate({
          model: resolved.model,
          http: { fetch: resolved.fetch },
          prompt: "late result",
        })
        .pipe(Effect.provide(AI.layer), Effect.result)
      expect(result._tag).toBe("Failure")
      expect(sent.at(-1)?.signal.aborted).toBe(true)
      onReply = undefined
      const before = sent.length
      expect(
        (yield* connect(north, password, { ...login, baseURL: "https://elsewhere.example" }).pipe(Effect.result))._tag,
      ).toBe("Failure")
      expect(sent.length).toBe(before)
      expect(
        (yield* connect(north, password, { ...login, email: "other@example.test" }).pipe(Effect.result))._tag,
      ).toBe("Failure")
      expect((yield* connect(north, "other-token", { authentication: "token" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      expect(yield* credentials.all()).toHaveLength(0)
      yield* connect(north, password, login)
      const all = yield* credentials.all()
      expect(all).toHaveLength(1)
      expect(all[0]).toMatchObject({ id, value: { type: "key", key: "rotated-token", metadata: { baseURL: base } } })
      const marker = yield* Effect.promise(() => Bun.file(file).text())
      expect(marker).not.toContain("rotated-token")
      for (const secret of [password.trim(), login.email]) expect(JSON.stringify(all) + marker).not.toContain(secret)
      const [restored] = yield* eventually(models.available(), (xs) => xs.length > 0)
      expect(sent.filter((r) => r.url === base + "/v2/models")).toHaveLength(2)
      const next = yield* resolver.resolveModel(restored)
      yield* ai
        .generate({ model: next.model, http: { fetch: next.fetch }, prompt: "synthetic" })
        .pipe(Effect.provide(AI.layer))
      expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer rotated-token")
      // Settings can also renew a live connection without an intervening sign-out.
      yield* connect(north, "renewed-token", { authentication: "token" })
      expect(yield* Effect.promise(() => Bun.file(abandoned).text())).toBe("incomplete")
      expect(yield* credentials.all()).toMatchObject([{ id, value: { key: "renewed-token" } }])
      expect((yield* connect(north, "other-token", { authentication: "token" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      expect((yield* credentials.get(id))?.value).toMatchObject({ key: "renewed-token" })
      expect(
        sent.every((r) =>
          ["/v1/signin", "/v1/users/me", "/v2/models", "/v1/chat"].some((path) => r.url === base + path),
        ),
      ).toBe(true)
      return
    }
    if (scenario === "setup") {
      const attempt = yield* integrations.oauth.connect({
        integrationID: openai,
        methodID: Integration.MethodID.make("chatgpt-token-sharing"),
      })
      yield* integrations.oauth.cancel({ integrationID: openai, attemptID: attempt.attemptID })
      const params = new URL(attempt.url).searchParams
      expect(params.get("agent_name_hint")).toBe("OpenDiligence")
      expect(params.get("client_id")).toBe("dynamic_agent_client")
      expect((yield* connect("openai", "invalid").pipe(Effect.result))._tag).toBe("Failure")
      expect(Installation.current()?.state).toBe("setup")
      yield* connect("openai")
    }
    const choices = yield* eventually(models.available(), (xs) => xs.length >= 2)
    expect(choices.every((m) => m.providerID === "openai")).toBe(true)
    expect((yield* integrations.list()).map((i) => i.id)).toEqual([openai])
    expect((yield* connect("openai", "alternate").pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* connect("opencode").pipe(Effect.result))._tag).toBe("Failure")
    const saved = Installation.current()!.connection!
    const send = (
      resolved: ModelResolver.Resolved,
      target = url,
      key = "fixture-key",
      model: string = resolved.model.id,
      redirect = false,
    ) =>
      Effect.tryPromise(() =>
        resolved.fetch!(target, {
          method: "POST",
          headers: { authorization: "Bearer " + key, ...(redirect ? { "redirect-test": "yes" } : {}) },
          body: JSON.stringify({ model }),
        }),
      )
    const prior = yield* kv.get("prior-session")
    const session = prior ? yield* sessions.get(Session.ID.make(String(prior))) : yield* sessions.create({ location })
    yield* kv.set("prior-session", session.id)
    for (const model of choices.slice(0, 2)) {
      yield* sessions.switchModel({
        sessionID: session.id,
        model: Model.Ref.make({ providerID: model.providerID, id: model.id }),
      })
      const chat = yield* sessions.get(session.id)
      const resolved = yield* runner.resolve(chat, models.available, {
        kind: "primary",
        agent: chat.agent ?? Agent.defaultID,
      })
      yield* send(resolved)
    }
    const priorChild = yield* kv.get("prior-child")
    const child = priorChild
      ? yield* sessions.get(Session.ID.make(String(priorChild)))
      : yield* sessions.create({ parentID: session.id, model: (yield* sessions.get(session.id)).model })
    yield* kv.set("prior-child", child.id)
    expect(child.parentID).toBe(session.id)
    yield* send(
      yield* runner.resolve(child, models.available, { kind: "primary", agent: child.agent ?? Agent.defaultID }),
    )
    const resolved = yield* resolver.resolveModel(choices[0])
    const rejected = yield* Effect.promise(() =>
      resolved.fetch!(url, {
        method: "POST",
        headers: { authorization: "Bearer fixture-key", "echo-error": "yes" },
        body: JSON.stringify({ model: resolved.model.id }),
      }),
    )
    expect(rejected.status).toBe(401)
    expect(yield* Effect.promise(() => rejected.text())).not.toContain("fixture-key")
    const altered = { ...choices[0], settings: { baseURL: "https://elsewhere.example" } }
    expect((yield* resolver.resolveModel(altered).pipe(Effect.result))._tag).toBe("Failure")
    for (const bad of [
      send(resolved, url + "/other"),
      send(resolved, url, "alternate"),
      send(resolved, url, "fixture-key", choices[1].id),
    ])
      expect((yield* bad.pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* send(resolved, url, "fixture-key", resolved.model.id, true).pipe(Effect.result))._tag).toBe(
      "Failure",
    )
    const alternate = yield* credentials.create({
      integrationID: openai,
      value: Credential.Key.make({ type: "key", key: "other" }),
    })
    expect((yield* send(resolved).pipe(Effect.result))._tag).toBe("Failure")
    yield* connect("openai")
    expect(yield* integrations.connection.active(openai)).toMatchObject({ id: saved.credentialID })
    yield* credentials.remove(alternate.id)
    yield* integrations.connection.remove(saved.credentialID)
    expect((yield* send(resolved).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* integrations.get(openai))?.metadata?.installation).toMatchObject({ state: "unavailable" })
    yield* eventually(models.available(), (xs) => !xs.length)
    const beforeRestore = sent.length
    restoring = true
    yield* connect("openai")
    const restored = yield* eventually(models.available(), (xs) => xs.length > 0)
    expect(sent.slice(beforeRestore).map((r) => r.url)).toEqual([list])
    expect(restored.map((model) => model.id)).toEqual([Model.ID.make("gpt-5.4")])
    const current = yield* resolver.resolveModel(restored[0])
    const locked = yield* Effect.promise(() => Bun.file(file).text())
    expect(locked).not.toContain("fixture-key")
    yield* Effect.promise(() => Bun.write(file, "{}"))
    expect((yield* send(current).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* connect("openai").pipe(Effect.result))._tag).toBe("Failure")
    yield* Effect.promise(() => Bun.write(file, locked))
    const posts = sent.filter((r) => r.method === "POST")
    expect(posts).toHaveLength(5)
    expect(
      posts.every(
        (r) => r.url === url && r.redirect === "error" && r.headers.get("authorization") === "Bearer fixture-key",
      ),
    ).toBe(true)
    expect(sent.every((r) => r.url === url || r.url === list)).toBe(true)
  }),
)
