export * as SavedText from "./saved-text.js"

import fs from "node:fs/promises"
import path from "node:path"
import { sqliteLayer } from "#sqlite"
import { Zstd } from "#zstd"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { Database } from "../database/database.js"
import { Installation } from "./installation.js"

/** The text of one file, as Documents extracts it. */
export interface Text {
  /** Source label and value of each line. */
  readonly rows: ReadonlyArray<readonly [label: string, value: string]>
  readonly warnings: readonly string[]
  /** Whether the original PDF has content outside its text. */
  readonly visual: boolean
}

/**
 * Text read from deal files, kept on this computer so that each version of a file is read once. Callers check that a
 * file is selected before they ask for it. Saving is best effort: text that is missing or damaged is read again.
 */
export interface Interface {
  readonly has: (file: string, stamps: readonly string[]) => Effect.Effect<boolean>
  readonly get: (file: string, stamps: readonly string[]) => Effect.Effect<Text | undefined>
  readonly set: (entry: {
    readonly deal: string
    readonly file: string
    readonly stamp: string
    readonly text: Text
  }) => Effect.Effect<void>
  /** Deletes a deal's text and frees its space. */
  readonly remove: (deal: string) => Effect.Effect<void>
  /** How many times a deal was removed since the app started, so that a background read can notice. */
  readonly removals: (deal: string) => number
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SavedText") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const scope = yield* Effect.scope
    // Its own file, so that deleting text gives the space back without touching the chats.
    const file = path.join(global.data, `opendiligence-text-${Installation.current()?.id ?? "unavailable"}.db`)
    const connect = Effect.gen(function* () {
      yield* Effect.promise(() => Database.restrictToOwner(file))
      const child = yield* Scope.fork(scope)
      return yield* Effect.gen(function* () {
        // auto_vacuum only takes effect before the first write, so WAL is turned on after it.
        const services = yield* Layer.buildWithScope(sqliteLayer({ filename: file, disableWAL: true }), child)
        const sql = Context.get(services, SqlClient.SqlClient)
        yield* sql`PRAGMA auto_vacuum = FULL`
        yield* sql`PRAGMA journal_mode = WAL`
        yield* sql`PRAGMA synchronous = NORMAL`
        yield* sql`CREATE TABLE IF NOT EXISTS document_text (
          file TEXT PRIMARY KEY, deal TEXT NOT NULL, stamp TEXT NOT NULL, data BLOB NOT NULL
        )`
        yield* sql`CREATE INDEX IF NOT EXISTS document_text_deal_idx ON document_text (deal)`
        return sql
      }).pipe(Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))))
    })
    const discard = Effect.promise(() =>
      Promise.all(["", "-wal", "-shm"].map((suffix) => fs.rm(file + suffix, { force: true }))),
    )
    // Opened on first use: only OpenDiligence saves text.
    const open = yield* Effect.cached(connect.pipe(Effect.catchCause(() => discard.pipe(Effect.andThen(connect)))))
    const attempt = <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
      open.pipe(
        Effect.flatMap(use),
        Effect.tapCause((cause) => Effect.logWarning("Saved document text is unavailable", cause)),
        Effect.catchCause(() => Effect.undefined),
      )
    const removals = new Map<string, number>()

    return Service.of({
      has: (file, stamps) =>
        attempt((sql) => sql`SELECT 1 FROM document_text WHERE file = ${file} AND stamp IN ${sql.in(stamps)}`).pipe(
          Effect.map((rows) => !!rows?.length),
        ),
      get: (file, stamps) =>
        attempt((sql) =>
          Effect.gen(function* () {
            const [row] = yield* sql<{ data: Uint8Array }>`
              SELECT data FROM document_text WHERE file = ${file} AND stamp IN ${sql.in(stamps)}
            `
            if (!row) return undefined
            // Checking a large workbook against a schema would take longer than reading it. Only `set` writes here.
            return yield* Effect.tryPromise(
              async (): Promise<Text> => JSON.parse((await Zstd.decompress(row.data)).toString("utf8")),
            )
          }),
        ),
      set: ({ deal, file, stamp, text }) =>
        attempt((sql) =>
          Effect.gen(function* () {
            const data = yield* Effect.promise(() => Zstd.compress(Buffer.from(JSON.stringify(text)), 3))
            yield* sql`
              INSERT INTO document_text (file, deal, stamp, data) VALUES (${file}, ${deal}, ${stamp}, ${data})
              ON CONFLICT (file) DO UPDATE SET deal = excluded.deal, stamp = excluded.stamp, data = excluded.data
            `
          }),
        ),
      remove: (deal) =>
        Effect.gen(function* () {
          removals.set(deal, (removals.get(deal) ?? 0) + 1)
          yield* attempt((sql) => sql`DELETE FROM document_text WHERE deal = ${deal}`)
        }),
      removals: (deal) => removals.get(deal) ?? 0,
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node] })
