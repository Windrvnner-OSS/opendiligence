export * as SessionReviewStop from "./review-stop.js"

import { eq, like } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { KVTable } from "../kv/sql.js"
import type { SessionSchema } from "./schema.js"

const prefix = "session.review.stop."
type DB = Database.Interface["db"]

// The lead interruption can commit before its reviewers stop. Persist the
// intent so startup finishes that cleanup before resuming orphaned work.
export const begin = (db: DB, id: SessionSchema.ID) =>
  db
    .insert(KVTable)
    .values({ key: prefix + id, value: id })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)

export const complete = (db: DB, id: SessionSchema.ID) =>
  db
    .delete(KVTable)
    .where(eq(KVTable.key, prefix + id))
    .run()
    .pipe(Effect.orDie)

export const pending = (db: DB) =>
  db
    .select({ key: KVTable.key })
    .from(KVTable)
    .where(like(KVTable.key, prefix + "%"))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map(({ key }) => key.slice(prefix.length))),
    )
