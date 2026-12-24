import path from "node:path"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { sqliteLayer } from "@opencode/core/database/sqlite.bun"
import { Installation } from "@opencode/core/diligence/installation"
import { SaveFailure } from "@opencode/core/diligence/save-failure"
import { EffectFlock } from "@opencode/util/effect-flock"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { tmpdirScoped } from "../fixture/tmpdir"
import { it } from "../lib/effect"

it.live("a busy database is named as the cause, without the login it was saving", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const filename = path.join(dir.path, "probe.db")
    yield* Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* client`CREATE TABLE probe (value TEXT)`
      yield* client`PRAGMA busy_timeout = 0`
      const other = new Database(filename)
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.run("BEGIN IMMEDIATE")
      const query = yield* db.run(sql`INSERT INTO probe VALUES (${"secret-key"})`).pipe(Effect.flip)
      const transaction = yield* db.transaction(() => Effect.void, { behavior: "immediate" }).pipe(Effect.flip)
      for (const error of [query, transaction])
        expect(SaveFailure.explain(error, true).message).toBe(
          "Storage is in use by another process. Your saved connection was not changed. Try again in a moment.",
        )
    }).pipe(Effect.provide(sqliteLayer({ filename })))
  }),
)

test("other failures keep their reason, and only a changed connection asks to be restored", () => {
  const lock = new EffectFlock.LockTimeoutError({ key: "diligence-installation" })
  expect(SaveFailure.explain(lock, false).message).toBe(
    "Another copy of the app is changing the connection. Try again in a moment.",
  )
  const wrapped = new Error("An error occurred", { cause: new Error("The keychain is locked") })
  expect(SaveFailure.explain(wrapped, true).message).toBe(
    "The login couldn't be saved. (The keychain is locked) Your saved connection was not changed. Try again.",
  )
  const changed = new Error("An error occurred", { cause: new Error(Installation.restore) })
  expect(SaveFailure.explain(changed, true).message).toBe(Installation.restore)
})
