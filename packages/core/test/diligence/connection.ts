import { Bus } from "@opencode/core/bus"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionTitle } from "@opencode/core/session/title"
import { BlobStore } from "@opencode/core/blob-store"
import { Agent } from "@opencode/core/agent"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { SessionContext } from "@opencode/core/session/context"
import { expect } from "bun:test"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import path from "node:path"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { Deferred, Effect } from "effect"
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
import { NorthConversation } from "@opencode/core/diligence/north-conversation"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { organizationPolicy } from "../fixture/policy"
import { tempLocationLayer } from "../fixture/location"
import { promptLocationNode } from "../fixture/prompt-location"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"

const file = process.env.OPENDILIGENCE_INSTALLATION!
const scenario = process.env.SCENARIO!
const stateful = ["north-sessions", "north-restored", "north-crash", "north-recovered"].includes(scenario)
const sent: Request[] = []
let entitlement: string[] | undefined
let restoring = false
let onReply: (() => Promise<void>) | undefined
const base = "https://north.example/deployment/api"
const list = "https://api.openai.com/v1/models"
const url = "https://api.openai.com/v1/responses"
const zen = "https://opencode.ai/inference/v1/models"
const free = "seaglass-alpha-free"
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      LayerNodePlatform.httpClient,
      Bus.node,
      BlobStore.node,
      Database.node,
      Model.node,
      ModelResolver.node,
      Integration.node,
      Plugin.node,
      PluginSupervisor.node,
      Credential.node,
      Session.node,
      SessionRestart.node,
      SessionTitle.node,
      Project.node,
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
      ...(stateful
        ? [
            Bus.node.replace(Bus.configured({ persist: true })),
            Location.node.replace(
              Location.boundNode({ directory: AbsolutePath.make(path.join(path.dirname(file), "Atlas")) }),
            ),
          ]
        : [
            Location.node.replace(tempLocationLayer),
            LocationServiceMap.node.replace(promptLocationNode),
            SessionExecution.node.replace(SessionExecution.noopLayer),
          ]),
      LayerNodePlatform.httpFetch.replace(
        LayerNodePlatform.fetchLayer(async (input, init) => {
          const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
          sent.push(req)
          if (req.url === base + "/v1/chat" && stateful) return chat(req)
          if (req.method === "POST") await onReply?.()
          if (req.headers.get("authorization") === "Bearer invalid") return new Response(null, { status: 401 })
          if (req.url === base + "/v1/signin") {
            const { email, password } = JSON.parse(await req.text())
            if (password !== " synthetic password ") return Response.json({ message: password }, { status: 401 })
            return Response.json({ token: email === "user@example.test" ? "rotated-token" : "other-token" })
          }
          if (req.url === base + "/v1/users/me")
            return Response.json({
              first_name: "Test",
              last_name: "User",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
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
          if (req.url === base + "/v2/models" && req.headers.get("authorization") === "Bearer empty")
            return Response.json({ data: [], next_token: null })
          if (req.url === base + "/v2/models")
            return Response.json({
              data: [
                {
                  id: "record",
                  name: "chat",
                  display_name: "Chat",
                  context_length: stateful ? 64_000 : undefined,
                  created_at: 1000,
                  provider: { instance: "Local", name: "single_container" },
                },
                {
                  id: "second",
                  name: "second-chat",
                  display_name: "Second",
                  created_at: 1000,
                  provider: { instance: "Local", name: "single_container" },
                },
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
    if (stateful) {
      const projects = yield* Project.Service
      const atlas = yield* projects.resolve(location.directory)
      if (scenario === "north-sessions" || scenario === "north-crash") {
        yield* connect("cohere-north", "fixture-key", { baseURL: base })
        yield* projects.update({ projectID: atlas.id, selection: { files: ["a.txt", "b.txt"], folders: [] } })
      }
      const choices = yield* eventually(models.available(), (xs) => xs.length === 2)
      const model = (yield* resolver.resolveModel(choices.find((m) => m.id === "record")!)).ref
      const second = (yield* resolver.resolveModel(choices.find((m) => m.id === "second")!)).ref
      const ask = Effect.fnUntraced(function* (
        sessionID: Session.ID,
        text: string,
        thread?: string,
        copyHistory = false,
      ) {
        const before = turns.length
        const prompt = yield* sessions.prompt({ sessionID, text, resume: false })
        yield* sessions.resume(sessionID)
        const turn = turns[before]
        const input = messages(turn, thread)
        expect(turn.tools.length).toBeGreaterThan(0)
        expect(turn.messages[0].role).toBe("system")
        if (copyHistory) {
          expect(input[0]).toEqual({ role: "user", content: "Atlas opening" })
          expect(input.at(-1)).toEqual({ role: "user", content: text })
        } else expect(input).toEqual([{ role: "user", content: text }])
        return { prompt, turn, input, id: thread ?? scenario + "-" + (before + 1), extra: turns.slice(before + 1) }
      })
      const original = "north-sessions-1"
      const reject = Effect.fnUntraced(function* (sessionID: Session.ID, text = "Switch rejected") {
        const before = turns.length
        const prompt = yield* sessions.prompt({ sessionID, text, resume: false })
        expect((yield* sessions.resume(sessionID).pipe(Effect.result))._tag).toBe("Failure")
        expect(turns).toHaveLength(before + 1)
        return { prompt, turn: turns[before] }
      })
      // Admit a native steer while the transport still holds the preceding reply.
      const steerNext = (sessionID: Session.ID, text: string) => {
        onReply = () => {
          onReply = undefined
          return Effect.runPromise(sessions.prompt({ sessionID, text, delivery: "steer" }).pipe(Effect.asVoid))
        }
      }
      const steerDuring = Effect.fnUntraced(function* (sessionID: Session.ID, prompt: string, steer: string) {
        steerNext(sessionID, steer)
        const active = yield* ask(sessionID, prompt, original)
        expect(active.extra).toHaveLength(1)
        expect(messages(active.extra[0], original)).toEqual([{ role: "user", content: steer }])
        expect(yield* sessions.inbox(sessionID)).toEqual([])
        return active.turn
      })
      if (scenario === "north-crash") {
        const restart = yield* SessionRestart.Service
        const chat = yield* sessions.create({ location, model, title: "Atlas" })
        yield* kv.set("atlas", chat.id)
        // A startup sweep racing a live request must leave the owner alone.
        onReply = () => Effect.runPromise(restart.resumeSuspendedSessions)
        const opening = yield* ask(chat.id, "Atlas opening")
        onReply = undefined
        // Hold another runner after the user message commits, before Chat claims it.
        const bound = yield* sessions.create({ location, model, title: "Established" })
        yield* kv.set("bound", bound.id)
        yield* ask(bound.id, "Opening exchange")
        const bus = yield* Bus.Service
        const delivered = yield* Deferred.make<void>()
        const unsubscribe = yield* bus.listen((event) =>
          event.type === SessionEvent.InboxDelivered.type
            ? Deferred.succeed(delivered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        )
        yield* sessions.prompt({ sessionID: bound.id, text: "Review the credit agreement." })
        yield* Deferred.await(delivered)
        yield* unsubscribe
        expect(turns).toHaveLength(2)
        // A different execution is sleeping between a definite rejection and its retry.
        const retry = yield* sessions.create({ location, model, title: "Retry delay" })
        yield* kv.set("retry", retry.id)
        yield* sessions.prompt({ sessionID: retry.id, text: "Retry later" })
        yield* eventually(kv.get("north.session." + retry.id), (v) => !!v && typeof v === "object" && "rejected" in v)
        // Exit inside the transport with the real claim committed and no interruption cleanup.
        onReply = async () => {
          await Effect.runPromise(
            sessions.prompt({ sessionID: chat.id, text: "Queued before exit", delivery: "queue", resume: false }),
          )
          process.exit(78)
        }
        yield* ask(chat.id, "Unanswered", opening.id)
      }
      if (scenario === "north-recovered") {
        const restart = yield* SessionRestart.Service
        const id = Session.ID.make(String(yield* kv.get("atlas")))
        const retry = Session.ID.make(String(yield* kv.get("retry")))
        const bound = Session.ID.make(String(yield* kv.get("bound")))
        expect((yield* sessions.context(bound)).at(-1)).toMatchObject({
          type: "user",
          text: "Review the credit agreement.",
        })
        yield* restart.resumeSuspendedSessions
        yield* sessions.wait(id)
        yield* sessions.wait(retry)
        // Only the known-unsent prompt follows Core's ordinary restart path.
        expect(yield* sessions.context(bound)).toContainEqual(
          expect.objectContaining({ type: "synthetic", metadata: { notice: "restart" } }),
        )
        yield* eventually(
          Effect.sync(() => turns.length),
          (count) => count > 0,
        )
        yield* sessions.wait(bound)
        expect(messages(turns[0], "north-crash-2")).toEqual([
          { role: "user", content: "Review the credit agreement." },
          { role: "user", content: expect.stringContaining("The server restarted") },
        ])
        // Title generation can run before the next primary request builds history.
        yield* (yield* SessionTitle.Service).generate(retry)
        expect(JSON.stringify(turns)).not.toContain("Retry later")
        expect(yield* sessions.inbox(id)).toHaveLength(1)
        // Even a forced drain of the old queue cannot authorize a replacement.
        yield* sessions.resume(id).pipe(Effect.result)
        expect(turns).toHaveLength(1)
        expect(yield* sessions.context(id)).not.toContainEqual(
          expect.objectContaining({ type: "synthetic", metadata: { notice: "restart" } }),
        )
        const fresh = yield* ask(id, "After crash", undefined, true)
        expect(fresh.input.map((m) => m.content)).toEqual(["Atlas opening", "Answer north-crash-1", "After crash"])
        yield* ask(id, "Continue", fresh.id)
        yield* ask(retry, "After interrupted retry")
        yield* ask(bound, "Summarize revenue.", "north-crash-2")
        // A deliberate resubmission gets a new ID even when its text is identical.
        yield* ask(bound, "Review the credit agreement.", "north-crash-2")
        expect(turns).toHaveLength(6)
        return
      }
      if (scenario === "north-sessions") {
        const lead = yield* sessions.create({ location, model, title: "Atlas A" })
        yield* kv.set("atlas", lead.id)
        expect((yield* ask(lead.id, "Atlas opening")).turn.model).toBe("chat")
        yield* ask(lead.id, "Same words", original)
        yield* ask(lead.id, "Same words", original)
        const branch = yield* sessions.fork({ sessionID: lead.id })
        const fork = yield* ask(branch.id, "Branch", undefined, true)
        expect(fork.input.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
          "Atlas opening",
          "Same words",
          "Same words",
          "Branch",
        ])
        const sibling = yield* sessions.fork({ sessionID: lead.id })
        const refused = yield* reject(sibling.id)
        const inherited = fork.input.slice(0, -1)
        expect(messages(refused.turn)).toEqual([...inherited, { role: "user", content: "Switch rejected" }])
        const corrected = yield* ask(sibling.id, "Corrected fork", undefined, true)
        expect(corrected.input).toEqual([...inherited, { role: "user", content: "Corrected fork" }])
        const retry = yield* ask(sibling.id, "Retry once", corrected.id)
        expect(retry.extra).toHaveLength(1)
        expect(messages(retry.extra[0], corrected.id)).toEqual(retry.input)
        const crash = yield* sessions.create({ location, model, title: "Legacy unresolved request" })
        yield* kv.set("crash", crash.id)
        yield* kv.set("north.session." + crash.id, { attempt: "legacy", previous: null })
        yield* kv.set("uncertain", branch.id)
        const attempts = turns.length
        yield* sessions.prompt({ sessionID: branch.id, text: "Lost reply", resume: false })
        expect((yield* sessions.resume(branch.id).pipe(Effect.result))._tag).toBe("Failure")
        expect(turns).toHaveLength(attempts + 1)
        expect(messages(turns[attempts], fork.id)).toEqual([{ role: "user", content: "Lost reply" }])
        const afterLoss = yield* sessions.fork({ sessionID: branch.id })
        const recoveredFork = yield* ask(afterLoss.id, "Independent question", undefined, true)
        expect(recoveredFork.input.map((m) => m.content)).not.toContain("Lost reply")
        const dropped = yield* sessions.create({ location, title: "Interrupted first answer" })
        const beforeLoss = turns.length
        yield* sessions.prompt({ sessionID: dropped.id, text: "Lost body", resume: false })
        expect((yield* sessions.resume(dropped.id).pipe(Effect.result))._tag).toBe("Failure")
        expect(turns).toHaveLength(beforeLoss + 1)
        const edit = yield* ask(dropped.id, "Edited after loss")
        yield* ask(dropped.id, "Next question", edit.id)
        yield* (yield* SessionTitle.Service).generate(dropped.id)
        expect(JSON.stringify(turns.at(-1)!.messages)).not.toContain("Lost body")
        const read = yield* ask(lead.id, "Read pair", original)
        expect(read.extra).toHaveLength(1)
        const reads = messages(read.extra[0], original)
        expect(reads).toEqual([
          { role: "tool", tool_call_id: "read-a", content: expect.stringContaining("First selection") },
          { role: "tool", tool_call_id: "read-b", content: expect.stringContaining("Second selection") },
        ])
        const title = yield* SessionTitle.Service
        yield* title.generate(lead.id)
        const background = turns.at(-1)!
        expect(messages(background)[0].content).toContain("Atlas opening")
        expect(background.tools).toEqual([])
        const other = yield* sessions.create({
          location,
          model,
          title: "Atlas B",
          permissions: [{ action: "read", resource: "b.txt", effect: "deny" }],
        })
        const denied = yield* ask(other.id, "Read pair")
        expect(denied.extra).toHaveLength(1)
        const results = messages(denied.extra[0], denied.id)
        expect(results.map((m) => m.tool_call_id)).toEqual(["read-a", "read-b"])
        expect(results[0].content).toContain("First selection")
        expect(results[1].content).not.toContain("Second selection")
        const child = yield* sessions.create({ parentID: lead.id, model, agent: Agent.ID.make("general") })
        const review = yield* ask(child.id, "Child read")
        expect(messages(review.extra[0], review.id).map((m) => m.tool_call_id)).toEqual(["read-a", "read-b"])
        // The coordinator delivers the completed review as a synthetic input to the parent.
        yield* sessions.wait(lead.id)
        expect(messages(turns.at(-1)!, original)).toEqual([
          { role: "user", content: expect.stringContaining("Answer " + review.id) },
        ])
        yield* sessions.switchModel({ sessionID: lead.id, model: second })
        expect((yield* ask(lead.id, "Model switch", original)).turn.model).toBe("second-chat")
        yield* sessions.switchModel({ sessionID: other.id, model: second })
        const switched = yield* reject(other.id)
        expect(switched.turn.model).toBe("second-chat")
        expect(messages(switched.turn, denied.id)).toEqual([{ role: "user", content: "Switch rejected" }])
        yield* sessions.switchModel({ sessionID: other.id, model })
        yield* reject(other.id, "Auth rejected")
        yield* ask(other.id, "Return to first", denied.id)
        const rejected = yield* reject(other.id)
        yield* sessions.revert.stage({ sessionID: other.id, messageID: rejected.prompt.id, files: false })
        yield* ask(other.id, "Corrected question", denied.id)
        const stop = Effect.fnUntraced(function* (sessionID: Session.ID, text: string, queue = false, results = false) {
          const held = Promise.withResolvers<void>()
          const before = turns.length
          const target = before + (results ? 2 : 1)
          onReply = () => (turns.length === target ? held.promise : Promise.resolve())
          const prompt = yield* sessions.prompt({ sessionID, text })
          yield* eventually(
            Effect.sync(() => turns.length),
            (n) => n === target,
          )
          // Protect forks during an uncertain write without embedding the prior binding.
          expect(Object.keys((yield* kv.get("north.session." + sessionID))!).sort()).toEqual([
            "attempt",
            "calls",
            "owner",
            "skipped",
          ])
          if (queue) yield* sessions.prompt({ sessionID, text: "Already queued", delivery: "queue", resume: false })
          expect(yield* sessions.interrupt(sessionID, { resume: true })).toBeTrue()
          yield* sessions.wait(sessionID)
          onReply = undefined
          expect(turns).toHaveLength(target)
          return { prompt, release: held.resolve, turn: turns[target - 1] }
        })
        // Rune takes an unanswered prompt back into the composer after Stop.
        const stopped = yield* stop(other.id, "Stop during send")
        messages(stopped.turn, denied.id)
        stopped.release()
        yield* sessions.revert.stage({ sessionID: other.id, messageID: stopped.prompt.id, files: false })
        yield* sessions.revert.commit(other.id)
        yield* kv.set("stopped", other.id)
        const fresh = yield* sessions.create({ location, model, title: "Interrupted first request" })
        const first = yield* stop(fresh.id, "Read pair")
        const edited = yield* ask(fresh.id, "Edited first")
        first.release() // A late TOOL_CALL cannot run or replace the new binding.
        yield* ask(fresh.id, "After late reply", edited.id)
        expect(
          (yield* sessions.context(fresh.id)).some(
            (m) => m.type === "assistant" && m.content.some((p) => p.type === "tool"),
          ),
        ).toBeFalse()
        const interrupted = yield* stop(fresh.id, "Unanswered", true)
        messages(interrupted.turn, edited.id)
        interrupted.release()
        const count = turns.length
        yield* sessions.resume(fresh.id).pipe(Effect.result)
        expect(turns).toHaveLength(count)
        const different = yield* sessions.prompt({ sessionID: fresh.id, text: "Different question", resume: false })
        yield* sessions.resume(fresh.id)
        expect(
          messages(turns[count])
            .filter((m) => m.role === "user")
            .map((m) => m.content),
        ).toEqual(["Edited first", "After late reply", "Different question"])
        // Neither a native fork nor a later edit may bring an interrupted prompt back.
        const copy = yield* sessions.fork({ sessionID: fresh.id })
        yield* sessions.prompt({ sessionID: copy.id, text: "Copy", resume: false })
        yield* sessions.resume(copy.id)
        const copied = messages(turns.at(-1)!)
        expect(copied.map((m) => m.content)).not.toContain("Unanswered")
        expect(copied.map((m) => m.content)).toContain("Different question")
        yield* sessions.revert.stage({ sessionID: fresh.id, messageID: different.id, files: false })
        yield* sessions.prompt({ sessionID: fresh.id, text: "Revision", resume: false })
        yield* sessions.resume(fresh.id)
        expect(messages(turns.at(-1)!).map((m) => m.content)).not.toContain("Unanswered")
        const beforeSummary = yield* stop(fresh.id, "Omit from summary")
        beforeSummary.release()
        yield* sessions.compact({ sessionID: fresh.id })
        yield* sessions.wait(fresh.id)
        expect(turns.at(-1)!.tools).toEqual([])
        expect(JSON.stringify(turns.at(-1)!.messages)).not.toContain("Omit from summary")
        yield* sessions.prompt({ sessionID: fresh.id, text: "Parked until recovery", delivery: "queue", resume: false })
        const failedCreate = yield* reject(fresh.id)
        const checkpoint = messages(failedCreate.turn)[0]
        expect(checkpoint.content).toContain("Atlas checkpoint")
        const after422 = turns.length
        yield* sessions.resume(fresh.id).pipe(Effect.result)
        expect(turns).toHaveLength(after422)
        yield* sessions.prompt({ sessionID: fresh.id, text: "After summary", resume: false })
        yield* sessions.resume(fresh.id)
        expect(messages(turns.at(-1)!)).toEqual([checkpoint, { role: "user", content: "After summary" }])
        expect(checkpoint.content).not.toContain("Omit from summary")
        // Stop during submission of completed local results. Don't rerun the reads.
        const toolSession = yield* sessions.create({ location, model, title: "Tool history" })
        const toolStop = yield* stop(toolSession.id, "Read pair", true, true)
        toolStop.release()
        const written = toolStop.turn.messages.filter((m) => m.role === "tool")
        expect(written).toHaveLength(2)
        expect(yield* sessions.inbox(toolSession.id)).toHaveLength(1)
        const resumeAt = turns.length
        yield* sessions.prompt({ sessionID: toolSession.id, text: "After results", resume: false })
        yield* sessions.resume(toolSession.id)
        const replacement = messages(turns[resumeAt])
        expect(replacement.filter((m) => m.role === "tool")).toEqual(written)
        expect(replacement.at(-1)?.content).toBe("After results")
        // The native queue may run normally only after the explicit replacement.
        expect(messages(turns[resumeAt + 1], scenario + "-" + (resumeAt + 1))).toEqual([
          { role: "user", content: "Already queued" },
        ])
        // Lose the response to submitted tool results. Carry the two settled reads as history only.
        const lostResults = yield* sessions.create({ location, model, title: "Lost tool continuation" })
        const start = turns.length
        onReply = async () => {
          if (turns.at(-1)?.messages.at(-1)?.role === "tool") throw new Error("Connection reset")
        }
        yield* sessions.prompt({ sessionID: lostResults.id, text: "Read pair", resume: false })
        expect((yield* sessions.resume(lostResults.id).pipe(Effect.result))._tag).toBe("Failure")
        onReply = undefined
        expect(turns).toHaveLength(start + 2)
        const submitted = messages(turns[start + 1], scenario + "-" + (start + 1))
        expect(submitted.map((m) => m.tool_call_id)).toEqual(["read-a", "read-b"])
        yield* sessions.prompt({ sessionID: lostResults.id, text: "After lost results", resume: false })
        yield* sessions.resume(lostResults.id)
        const history = messages(turns[start + 2])
        expect(history.filter((m) => m.role === "tool")).toEqual(submitted)
        expect(history.at(-1)?.content).toBe("After lost results")
        const transcript = yield* sessions.context(lostResults.id)
        expect(
          transcript.flatMap((m) => (m.type === "assistant" ? m.content.filter((p) => p.type === "tool") : [])),
        ).toHaveLength(2)
        // A gateway timeout cannot prove that North rejected the results.
        const gateway = yield* sessions.create({ location, model, title: "Gateway timeout" })
        steerNext(gateway.id, "Gateway timeout")
        yield* sessions.prompt({ sessionID: gateway.id, text: "Read pair", resume: false })
        expect((yield* sessions.resume(gateway.id).pipe(Effect.result))._tag).toBe("Failure")
        expect(turns.at(-1)!.messages.filter((m) => m.role === "tool")).toEqual(reads)
        yield* sessions.prompt({ sessionID: gateway.id, text: "After timeout", resume: false })
        yield* sessions.resume(gateway.id)
        const recovered = messages(turns.at(-1)!)
        expect(recovered.filter((m) => m.role === "tool")).toEqual(reads)
        expect(recovered.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["Read pair", "After timeout"])
        // A rejected continuation retires the steer, but North still needs the completed reads.
        for (const text of ["Switch rejected", "Retry later", "Auth rejected"]) {
          const { id } = yield* sessions.create({ location, model, title: "Rejected tool continuation" })
          const before = turns.length
          const thread = scenario + "-" + (before + 1)
          steerNext(id, text)
          yield* sessions.prompt({ sessionID: id, text: "Read pair", resume: text === "Retry later" })
          if (text === "Retry later") {
            yield* eventually(sessions.messages({ sessionID: id }), (ms) =>
              ms.some((m) => m.type === "assistant" && m.retry),
            )
            expect(yield* sessions.interrupt(id, { resume: true })).toBeTrue()
            yield* sessions.wait(id)
          } else expect((yield* sessions.resume(id).pipe(Effect.result))._tag).toBe("Failure")
          expect(turns).toHaveLength(before + 2)
          expect(messages(turns[before + 1], thread)).toEqual([...reads, { role: "user", content: text }])
          if (text === "Retry later") {
            yield* title.generate(id)
            yield* sessions.compact({ sessionID: id })
            yield* sessions.wait(id)
            const background = turns.slice(before + 2)
            expect(background).toHaveLength(2)
            for (const turn of background) expect(JSON.stringify(turn.messages)).not.toContain(text)
          }
          if (text === "Auth rejected") {
            yield* integrations.connection.remove(Installation.current()!.connection!.credentialID)
            yield* connect("cohere-north", "rotated-token", { authentication: "token" })
            yield* eventually(models.available(), (xs) => xs.length === 2)
          }
          yield* sessions.prompt({ sessionID: id, text: "New question", resume: false })
          yield* sessions.resume(id)
          expect(messages(turns.at(-1)!, thread)).toEqual([...reads, { role: "user", content: "New question" }])
          yield* ask(id, "Continue", thread)
          const history = yield* sessions.messages({ sessionID: id })
          expect(
            history.flatMap((m) => (m.type === "assistant" ? m.content.filter((p) => p.type === "tool") : [])),
          ).toHaveLength(2)
        }
        // Both replies lack text. The next question runs in a new Core process.
        yield* steerDuring(lead.id, "Image only", "Document only")
      } else {
        // A restarted runner must not replay a write whose response was lost.
        const uncertain = Session.ID.make(String(yield* kv.get("uncertain")))
        expect((yield* sessions.resume(uncertain).pipe(Effect.result))._tag).toBe("Failure")
        const crash = Session.ID.make(String(yield* kv.get("crash")))
        yield* sessions.prompt({ sessionID: crash, text: "After crash", resume: false })
        expect((yield* sessions.resume(crash).pipe(Effect.result))._tag).toBe("Failure")
        // A mixed claim cannot prove whether an outstanding action settled.
        const mixed = {
          attempt: crypto.randomUUID(),
          owner: "unknown",
          skipped: [],
          calls: ["a"],
          pending: [{ id: "a", name: "read" }],
        }
        yield* kv.set("north.session." + crash, mixed)
        const sweep = yield* NorthConversation.abandoned((yield* Database.Service).db, crash)
        if (sweep) yield* sweep
        expect(yield* kv.get("north.session." + crash)).toEqual(mixed)
        const stopped = Session.ID.make(String(yield* kv.get("stopped")))
        yield* sessions.prompt({ sessionID: stopped, text: "Edited after Stop", resume: false })
        expect(turns).toHaveLength(0)
        yield* sessions.resume(stopped)
        const recovered = messages(turns[0])
        expect(recovered.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
          "Read pair",
          "Return to first",
          "Corrected question",
          "Edited after Stop",
        ])
        const results = recovered.filter((m) => m.role === "tool")
        expect(results.map((m) => m.tool_call_id)).toEqual(["read-a", "read-b"])
        expect(results[0].content).toContain("First selection")
        expect(results[1].content).not.toContain("Second selection")
        yield* ask(stopped, "Recovered follow-up", "north-restored-1")
        const replacement = yield* ask(uncertain, "Different after loss", undefined, true)
        expect(replacement.input.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
          "Atlas opening",
          "Same words",
          "Same words",
          "Branch",
          "Different after loss",
        ])
        yield* ask(uncertain, "Continue after loss", replacement.id)
        const id = Session.ID.make(String(yield* kv.get("atlas")))
        const restored = yield* steerDuring(id, "Same words", "Steer after restart")
        expect(restored.model).toBe("second-chat")
        yield* connect("cohere-north", "renewed-token", { authentication: "token" })
        yield* eventually(models.available(), (xs) => xs.length === 2)
        const tail = yield* ask(id, "Discard tail", original)
        yield* sessions.revert.stage({ sessionID: id, messageID: tail.prompt.id, files: false })
        const revised = yield* ask(id, "Replace tail", undefined, true)
        expect(revised.input.map((m) => m.content)).not.toContain("Discard tail")
        yield* ask(id, "After rewind", revised.id)
        yield* sessions.compact({ sessionID: id })
        yield* sessions.wait(id)
        const summary = turns.at(-1)!
        expect(messages(summary).some((m) => m.content === "After rewind")).toBe(true)
        expect(summary.tools).toEqual([])
        expect(yield* sessions.context(id)).toContainEqual(
          expect.objectContaining({ type: "compaction", summary: expect.stringContaining("Atlas checkpoint") }),
        )
        const beacon = yield* sessions.create({
          location: { directory: AbsolutePath.make(path.join(path.dirname(file), "Beacon")) },
          model,
          title: "Beacon",
        })
        const parallel = yield* ask(beacon.id, "Beacon opening")
        yield* ask(id, "After compaction", revised.id)
        onReply = () =>
          Effect.runPromise(
            projects.update({ projectID: atlas.id, selection: { files: [], folders: [] } }).pipe(Effect.asVoid),
          )
        yield* sessions.prompt({ sessionID: id, text: "Late Atlas", resume: false })
        expect((yield* sessions.resume(id).pipe(Effect.exit))._tag).toBe("Failure")
        onReply = undefined
        expect(messages(turns.at(-1)!, revised.id)).toEqual([{ role: "user", content: "Late Atlas" }])
        expect((yield* sessions.prompt({ sessionID: id, text: "Stale" }).pipe(Effect.result))._tag).toBe("Failure")
        const fresh = yield* sessions.create({ location, model, title: "New selection" })
        const current = yield* ask(fresh.id, "New Atlas")
        expect(current.turn.tools.map((t) => t.function.name)).toEqual(["question"])
        yield* ask(fresh.id, "Fresh follow-up", current.id)
        const beforeAuto = yield* reject(beacon.id)
        messages(beforeAuto.turn, parallel.id)
        yield* ask(beacon.id, "Beacon follow-up", parallel.id)
        // This input is admitted just before automatic compaction replaces the local transcript.
        yield* sessions.prompt({ sessionID: beacon.id, text: "After auto compaction", resume: false })
        yield* sessions.resume(beacon.id)
        expect(yield* sessions.context(beacon.id)).toContainEqual(
          expect.objectContaining({ type: "compaction", reason: "auto", status: "completed" }),
        )
        const checkpoint = turns.at(-2)!
        expect(checkpoint.tools).toEqual([])
        expect(JSON.stringify(checkpoint.messages)).not.toContain("Switch rejected")
        expect(checkpoint).not.toHaveProperty("conversation")
        expect(messages(turns.at(-1)!, parallel.id)).toEqual([{ role: "user", content: "After auto compaction" }])
      }
      expect(turns).toHaveLength(scenario === "north-sessions" ? 66 : 19)
      for (const body of turns) {
        expect(body).toMatchObject({ stream: false })
        expect(body.tools.every((t) => t.type === "function")).toBe(true)
        for (const key of ["agent", "stateless", "file_ids"]) expect(body).not.toHaveProperty(key)
      }
      expect(sent.every((r) => ["/v1/users/me", "/v2/models", "/v1/chat"].some((path) => r.url === base + path))).toBe(
        true,
      )
      return
    }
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
      for (const baseURL of [base + "/api", base + "/developer", base + "/v1/chat"])
        expect((yield* connect(north, password, { baseURL, ...login }).pipe(Effect.result))._tag).toBe("Failure")
      expect(sent).toHaveLength(1)
      expect((yield* connect(north, "empty", { baseURL: base }).pipe(Effect.result))._tag).toBe("Failure")
      expect(Installation.current()?.state).toBe("setup")
      expect(yield* credentials.all()).toHaveLength(0)
      // A previous service may have stopped between writing the staging file and renaming it.
      const abandoned = file + "." + Installation.current()!.id
      yield* Effect.promise(() => Bun.write(abandoned, "incomplete"))
      yield* connect(north, "fixture-key", { baseURL: "https://north.example/deployment///", authentication: "token" })
      expect(Installation.current()?.connection?.baseURL).toBe(base)
      expect(sent.slice(1).map((r) => r.url)).toEqual([
        base + "/v1/users/me",
        base + "/v2/models",
        base + "/v1/users/me",
        base + "/v2/models",
      ])
      const [choice] = yield* eventually(models.available(), (xs) => xs.length > 0)
      const resolved = yield* resolver.resolveModel(choice)
      expect(
        sent.filter((r) => r.url === base + "/v2/models" && r.headers.get("authorization") !== "Bearer empty"),
      ).toHaveLength(1)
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
      expect(
        sent.filter((r) => r.url === base + "/v2/models" && r.headers.get("authorization") !== "Bearer empty"),
      ).toHaveLength(2)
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

interface NorthRequest {
  model: string
  conversation?: { id: string }
  tools: { type: string; function: { name: string } }[]
  messages: { role: string; content: string; tool_call_id?: string }[]
}

// The second process can still address the first chat. Unknown references never create conversations.
const threads = new Set(scenario === "north-restored" ? ["north-sessions-1"] : [])
if (scenario === "north-recovered") threads.add("north-crash-2")
const turns: NorthRequest[] = []
async function chat(req: Request) {
  const body: NorthRequest = JSON.parse(await req.text())
  turns.push(body)
  const conversation_id = body.conversation?.id ?? scenario + "-" + turns.length
  await onReply?.()
  if (body.conversation && !threads.has(conversation_id)) return new Response(null, { status: 404 })
  threads.add(conversation_id)
  const text = body.messages.at(-1)?.content
  if (text === "Document only" || text === "Image only")
    return Response.json({
      conversation_id,
      finish_reason: "COMPLETE",
      messages: [
        {
          content:
            text === "Document only"
              ? [{ type: "document", document: { data: { title: "Example" } } }]
              : [{ type: "image_url", image_url: { url: "https://example.invalid/omitted" } }],
        },
      ],
    })
  if (text === "Lost reply") throw new DOMException("Timed out after sending", "TimeoutError")
  if (text === "Gateway timeout") return new Response(null, { status: 504 })
  // A lost 200 body is uncertain, whereas a 401 or 422 status alone confirms rejection.
  if (text === "Lost body" || text === "Auth rejected" || (text === "Switch rejected" && body.model === "second-chat"))
    return new Response(
      new ReadableStream({ start: (controller) => controller.error(new Error("Connection reset")) }),
      {
        status: text === "Lost body" ? 200 : text === "Auth rejected" ? 401 : 422,
      },
    )
  if (text === "Retry once" && turns.at(-2)?.messages.at(-1)?.content !== text)
    return Response.json({ is_retryable: true, details: { retry_after_seconds: 0 } }, { status: 429 })
  if (text === "Retry later")
    return Response.json({ is_retryable: true, details: { retry_after_seconds: 60 } }, { status: 503 })
  if (text === "Switch rejected")
    return Response.json(
      {
        error_type: "invalid_request_error",
        error_code: "VALIDATION_ERROR",
        message: "Model unavailable",
        request_id: "fixture",
        status_code: 422,
        is_retryable: false,
        details: { field_errors: [{ field: "model", message: "Model unavailable", code: "unsupported" }] },
      },
      { status: 422 },
    )
  if (text === "Read pair" || text === "Child read") {
    const tool_calls = ["a", "b"].map((name) => ({
      id: "database-" + name,
      tool_call_id: "read-" + name,
      state: "pending",
      function: { name: "read", arguments: JSON.stringify({ path: name + ".txt" }) },
    }))
    return Response.json({ conversation_id, finish_reason: "TOOL_CALL", messages: [{ tool_calls }] })
  }
  const content = body.tools.length ? "Answer " + conversation_id : "## Objective\n- Atlas checkpoint"
  const usage = text === "Beacon follow-up" ? { tokens: { input_tokens: 51_000, output_tokens: 2 } } : undefined
  return Response.json({ conversation_id, finish_reason: "COMPLETE", messages: [{ content }], usage })
}

function messages(turn: NorthRequest, thread?: string) {
  if (thread) {
    expect(turn.conversation).toEqual({ id: thread })
    expect(turn).not.toHaveProperty("visibility")
  } else {
    expect(turn).toMatchObject({ visibility: "hidden" })
    expect(turn).not.toHaveProperty("conversation")
  }
  return turn.messages.filter((message) => message.role !== "system")
}
