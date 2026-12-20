import { ToolFailure } from "@opencode/ai/effect"
import type { Session } from "@opencode/schema/session"
import { and, desc, eq, isNull } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { Database } from "../database/database.js"
import { SessionPrompt } from "../session/prompt.js"
import { SessionMessageTable, SessionTable } from "../session/sql.js"

// A reviewer prompt, document contents or an earlier request can't opt a file into a historical review.
export const checkHistoricalFile = Effect.fn("Diligence.checkHistoricalFile")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  root: string,
  file: string,
) {
  const request = yield* db
    .select({ data: SessionMessageTable.data })
    .from(SessionMessageTable)
    .innerJoin(SessionTable, eq(SessionTable.id, SessionMessageTable.session_id))
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "user"),
        isNull(SessionTable.parent_id),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const data = request?.data
  const absolute = path.join(root, file)
  if (data && "text" in data) {
    const text = data.text.replaceAll("\\", "/")
    for (const name of [file, absolute.split(path.sep).join("/")]) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      if (new RegExp("(^|[\\s(`'\"<@])(?:\\./)?" + escaped + "(?=$|[\\s)`'\">,;!?]|\\.(?:\\s|$))").test(text)) return
    }
    if (
      "files" in data &&
      data.files?.some((item) => item.source.type === "uri" && item.source.uri === pathToFileURL(absolute).href)
    )
      return
    const refs = Schema.decodeUnknownOption(SessionPrompt.References)(data.metadata)
    if (Option.isSome(refs)) {
      for (const ref of [...(refs.value.attachments ?? []), ...(refs.value.comments ?? [])]) {
        const source = "path" in ref ? ref.path : ref.type === "quote" ? ref.source?.subject : undefined
        if (source && path.resolve(root, source) === absolute) return
      }
    }
  }
  return yield* new ToolFailure({ message: "Ask the banker to name or attach the exact historical file to review." })
})
