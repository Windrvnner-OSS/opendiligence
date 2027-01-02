export * as SavedText from "./saved-text.js"

import fs from "node:fs/promises"
import path from "node:path"
import { sqliteLayer } from "#sqlite"
import { Zstd } from "#zstd"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Cause, Context, Effect, Exit, Layer, Schema, Scope } from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql/SqlError"
import { Database } from "../database/database.js"
import { StorageFailure } from "../database/storage-failure.js"
import { Installation } from "./installation.js"

/**
 * The text of one file, as Documents extracts it. Every line has its source label at the same place in `labels`. Each
 * is one block, because a deal can have millions of spreadsheet cells and a search looks at the values alone.
 * Copies of text files have no labels.
 */
export interface Text {
  readonly labels: Buffer
  readonly values: Buffer
  readonly warnings: readonly string[]
  /** Pages of a PDF with content outside their text, the ones that need to be seen most first. */
  readonly visual: readonly number[]
  /** Total PDF pages, including scans that cannot be attached or searched. */
  readonly pages?: number
  /** Whether formulas use the current date, so that the text is only right on the day it was read. */
  readonly dated: boolean
}

/**
 * Text read from deal files, kept on this computer so that each version of a file is read once. Callers check that a
 * file is selected before they ask for it. Saving is best effort: text that is missing or damaged is read again.
 */
export interface Interface {
  readonly has: (file: string, stamps: readonly string[]) => Effect.Effect<boolean>
  readonly searchable: (file: string, stamps: readonly string[]) => Effect.Effect<boolean | undefined>
  readonly get: (file: string, stamps: readonly string[]) => Effect.Effect<Text | undefined>
  readonly set: (entry: {
    readonly deal: string
    readonly file: string
    readonly stamp: string
    readonly text: Text
    /** What `removals` said before the file was checked and read. If it changed since, the text is not saved. */
    readonly removals: number
  }) => Effect.Effect<void>
  /**
   * Deletes a deal's text and frees its space. The text is confidential: if it can't be deleted alone, the text of
   * every deal is deleted, which is read again when needed. Fails if that isn't possible either.
   */
  readonly remove: (deal: string) => Effect.Effect<void, SqlError>
  /** Does the same for those of a deal's files that `gone` picks. Text that is being read for the deal is not saved. */
  readonly removeFiles: (
    deal: string,
    gone: (files: readonly string[]) => Effect.Effect<readonly string[]>,
    maintenance?: boolean,
  ) => Effect.Effect<void, SqlError>
  /** How many times a deal or files of it were removed since the app started, so that a running read can notice. */
  readonly removals: (deal: string) => number
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SavedText") {}

const decodeNotes = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      warnings: Schema.Array(Schema.String),
      visual: Schema.Array(Schema.Int),
      pages: Schema.optionalKey(Schema.Int),
      dated: Schema.Boolean,
      searchable: Schema.optionalKey(Schema.Boolean),
    }),
  ),
)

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
        yield* sql`PRAGMA busy_timeout = 5000`
        // Overwrites deleted text, which otherwise stays in the file next to the text that is kept.
        yield* sql`PRAGMA secure_delete = ON`
        yield* sql`PRAGMA auto_vacuum = FULL`
        yield* sql`PRAGMA journal_mode = WAL`
        yield* sql`PRAGMA synchronous = NORMAL`
        yield* sql`CREATE TABLE IF NOT EXISTS document_text (
          file TEXT PRIMARY KEY, deal TEXT NOT NULL, stamp TEXT NOT NULL,
          labels BLOB NOT NULL, value BLOB NOT NULL, notes TEXT NOT NULL
        )`
        yield* sql`CREATE INDEX IF NOT EXISTS document_text_deal_idx ON document_text (deal)`
        return { sql, close: Scope.close(child, Exit.void) }
      }).pipe(Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))))
    })
    const discard = Effect.promise(() =>
      Promise.all(["", "-wal", "-shm"].map((suffix) => fs.rm(file + suffix, { force: true }))),
    )
    const fresh = discard.pipe(Effect.andThen(connect))
    const opening = Effect.cached(
      connect.pipe(
        Effect.catchCause(() => fresh),
        Effect.uninterruptible,
      ),
    )
    // Opened on first use: only OpenDiligence saves text.
    let current = yield* opening
    /** Tries once more in a new file after a failure that `renew` accepts. */
    const run = <A, E>(
      use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
      renew: (cause: Cause.Cause<unknown>) => boolean,
    ) =>
      Effect.suspend(() => {
        const used = current
        return used.pipe(
          Effect.flatMap((open) => use(open.sql)),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (!renew(cause)) return yield* Effect.failCause(cause)
              const next = yield* Effect.cached(
                used.pipe(
                  Effect.flatMap((open) => open.close),
                  Effect.ignoreCause,
                  Effect.andThen(fresh),
                  Effect.uninterruptible,
                ),
              )
              // Files are read at the same time: only the first failure starts a new file.
              if (current === used) current = next
              return yield* current.pipe(Effect.flatMap((open) => use(open.sql)))
            }),
          ),
          // A file that couldn't be opened is tried again on the next use: another program may have let go of it.
          Effect.tapCause(() =>
            Effect.gen(function* () {
              const failed = current
              const next = yield* opening
              if (Exit.isFailure(yield* Effect.exit(failed)) && current === failed) current = next
            }),
          ),
        )
      })
    const attempt = <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
      run(use, StorageFailure.damaged).pipe(
        Effect.tapCause((cause) => Effect.logWarning("Saved document text is unavailable", cause)),
        Effect.catchCause(() => Effect.undefined),
      )
    const removals = new Map<string, number>()
    /** Deletes the rows of a deal that `use` picks. */
    const erase = (deal: string, use: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError>) =>
      Effect.suspend(() => {
        removals.set(deal, (removals.get(deal) ?? 0) + 1)
        return run(
          // The file only shrinks once the write-ahead log is folded into it.
          (sql) => use(sql).pipe(Effect.andThen(sql`PRAGMA wal_checkpoint(TRUNCATE)`)),
          (cause) => !Cause.hasInterrupts(cause),
        ).pipe(Effect.asVoid)
      })

    return Service.of({
      has: (file, stamps) =>
        attempt((sql) => sql`SELECT 1 FROM document_text WHERE file = ${file} AND stamp IN ${sql.in(stamps)}`).pipe(
          Effect.map((rows) => !!rows?.length),
        ),
      searchable: (file, stamps) =>
        attempt((sql) => Effect.gen(function* () {
          const [row] = yield* sql<{ notes: string }>`SELECT notes FROM document_text WHERE file = ${file} AND stamp IN ${sql.in(stamps)}`
          if (!row) return undefined
          const notes = yield* decodeNotes(row.notes)
          if (notes.searchable !== undefined) return notes.searchable
          // Older cache entries have no count metadata. Inspect their existing value, never the source file.
          const [old] = yield* sql<{ value: Uint8Array }>`SELECT value FROM document_text WHERE file = ${file} AND stamp IN ${sql.in(stamps)}`
          if (!old) return undefined
          const searchable = (yield* Effect.promise(() => Zstd.decompress(old.value))).length > 0
          yield* sql`UPDATE document_text SET notes = json_set(notes, '$.searchable', json(${JSON.stringify(searchable)})) WHERE file = ${file} AND stamp IN ${sql.in(stamps)}`
          return searchable
        })),
      get: (file, stamps) =>
        attempt((sql) =>
          Effect.gen(function* () {
            const [row] = yield* sql<{ labels: Uint8Array; value: Uint8Array; notes: string }>`
              SELECT labels, value, notes FROM document_text WHERE file = ${file} AND stamp IN ${sql.in(stamps)}
            `
            if (!row) return undefined
            const [labels, values] = yield* Effect.promise(() =>
              Promise.all([Zstd.decompress(row.labels), Zstd.decompress(row.value)]),
            )
            return { labels, values, ...(yield* decodeNotes(row.notes)) }
          }),
        ),
      set: ({ deal, file, stamp, text: { labels, values, ...notes }, removals: before }) =>
        attempt((sql) =>
          Effect.gen(function* () {
            const packed = yield* Effect.promise(() =>
              Promise.all([Zstd.compress(labels, 3), Zstd.compress(values, 3)]),
            )
            if ((removals.get(deal) ?? 0) !== before) return
            yield* sql`
              INSERT INTO document_text (file, deal, stamp, labels, value, notes)
              VALUES (${file}, ${deal}, ${stamp}, ${packed[0]}, ${packed[1]}, ${JSON.stringify({ ...notes, searchable: values.length > 0 })})
              ON CONFLICT (file) DO UPDATE SET deal = excluded.deal, stamp = excluded.stamp,
                labels = excluded.labels, value = excluded.value, notes = excluded.notes
            `
          }),
        ),
      remove: (deal) => erase(deal, (sql) => sql`DELETE FROM document_text WHERE deal = ${deal}`),
      removeFiles: (deal, gone, maintenance) => {
        const remove = (sql: SqlClient.SqlClient) =>
          Effect.gen(function* () {
            const rows = yield* sql<{ file: string }>`SELECT file FROM document_text WHERE deal = ${deal}`
            const selected = yield* gone(rows.map((row) => row.file))
            if (!selected.length) return
            if (maintenance) removals.set(deal, (removals.get(deal) ?? 0) + 1)
            const files = JSON.stringify(selected)
            yield* sql`DELETE FROM document_text WHERE deal = ${deal} AND file IN (SELECT value FROM json_each(${files}))`
          })
        return maintenance
          ? run(
              (sql) => remove(sql).pipe(Effect.andThen(sql`PRAGMA wal_checkpoint(TRUNCATE)`)),
              (cause) => !Cause.hasInterrupts(cause),
            ).pipe(Effect.asVoid)
          : erase(deal, remove)
      },
      removals: (deal) => removals.get(deal) ?? 0,
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node] })
