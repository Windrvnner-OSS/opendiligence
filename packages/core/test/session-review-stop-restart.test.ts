import { expect, test } from "bun:test"
import path from "node:path"
import { Cause, Context, Effect, Exit, Layer, Stream } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { JobTable } from "@opencode/core/job/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./fixture/models"
import { tmpdir, tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

if (!process.env.OPENDILIGENCE_STOP_RESTART_TEST) {
  test("an installed Stop survives a crash before reviewer cleanup", async () => {
    await using dir = await tmpdir()
    const file = path.join(dir.path, "installation.json")
    await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
    const child = Bun.spawn(
      [process.execPath, "test", "--preload", "./test/diligence/preload.ts", "--timeout", "25000", import.meta.path],
      {
        env: { ...process.env, OPENDILIGENCE_STOP_RESTART_TEST: "1", OPENDILIGENCE_INSTALLATION: file },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [status, stderr, stdout] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
    ])
    expect(status, stderr + stdout).toBe(0)
  })
} else {
  const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, SessionStore.node])))
  it.live("recovers the Stop for an idle lead before revisiting suspended reviewers", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const app = AppNodeBuilder.build(
        LayerNode.group([Bus.node, Session.node, SessionExecution.node, SessionRestart.node]),
        [
          Database.node.replace(Layer.succeed(Database.Service, database)),
          Bus.node.replace(Bus.configured({ persist: true })),
          Watcher.node.replace(Watcher.configured({ enabled: false })),
          offlineModels,
        ],
      )
      const location = { directory: AbsolutePath.make((yield* tmpdirScoped()).path) }
      const old = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.buildWithScope(app, yield* Effect.scope)
          const sessions = Context.get(context, Session.Service)
          const lead = yield* sessions.create({ location })
          const child = yield* sessions.create({ parentID: lead.id })
          const unrelated = yield* sessions.create({ location })
          const store = yield* SessionStore.Service
          yield* store.claim(child.id)
          yield* store.claim(unrelated.id)
          yield* database.db
            .insert(JobTable)
            .values({
              id: child.id,
              notification_id: SessionMessage.ID.create(),
              session_id: lead.id,
              child_session_id: child.id,
              kind: "subagent",
              status: "running",
              recovery: {
                kind: "subagent",
                parentSessionID: lead.id,
                childSessionID: child.id,
                agent: "general",
                description: "Review the evidence",
              },
            })
            .run()
            .pipe(Effect.orDie)
          const vanished = new Error("Process died before cleanup")
          const execution = Context.get(context, SessionExecution.Service)
          const stopped = yield* execution.interrupt(lead.id, { stopReviewers: Effect.die(vanished) }).pipe(Effect.exit)
          expect(Exit.isFailure(stopped) && Cause.squash(stopped.cause)).toBe(vanished)
          return { lead, child, unrelated }
        }),
      )
      const scope = yield* Effect.scope
      const context = yield* Layer.buildWithScope(app, scope)
      const sessions = Context.get(context, Session.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.finishReviewStops
      yield* restart.resumeSuspendedSessions
      yield* sessions.wait(old.lead.id)
      yield* sessions.wait(old.child.id)
      yield* sessions.wait(old.unrelated.id)
      const bus = Context.get(context, Bus.Service)
      const history = (id: string) => Stream.runCollect(bus.log({ aggregateID: id, after: 0, follow: false }))
      const resumed = expect.objectContaining({
        type: "session.synthetic",
        data: expect.objectContaining({ description: "Continuing after restart" }),
      })
      expect(yield* history(old.child.id)).not.toContainEqual(resumed)
      expect(yield* history(old.unrelated.id)).toContainEqual(resumed)
      expect(yield* history(old.lead.id)).toContainEqual(
        expect.objectContaining({
          type: "session.synthetic",
          data: expect.objectContaining({ text: expect.stringContaining("general will not report") }),
        }),
      )
      expect(yield* sessions.inbox(old.lead.id)).toEqual([])
      expect((yield* sessions.get(old.child.id)).outcome).toBe("interrupted")
    }),
  )
}
