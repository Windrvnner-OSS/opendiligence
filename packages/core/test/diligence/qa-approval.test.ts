import { expect, test } from "bun:test"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Tool } from "@opencode/schema/tool"
import { Global } from "@opencode/util/global"
import { Session } from "@opencode/schema/session"
import { Project } from "@opencode/schema/project"
import { Database } from "../../src/database/database.js"
import { AbsolutePath } from "../../src/schema.js"
import { ProjectTable } from "../../src/project/sql.js"
import { SessionMessageTable, SessionPartTable, SessionTable } from "../../src/session/sql.js"
import { testEffect } from "../lib/effect.js"
import { SessionStored } from "../../src/session/stored.js"
import { SessionMessage } from "../../src/session/message.js"
import { Workbook } from "../../src/diligence/qa/log.js"
import { firstWorkbookWrite, requiresManualWorkbookApproval } from "../../src/tool/plugin/qa.js"

const id = SessionMessage.ID.create()
const exact = 'Change Requests!B2 to "Provide the annex." and save that one edit.'
const sheet = Workbook.log([
  {
    name: "Requests",
    editable: true,
    internal: false,
    cells: { A1: "Number", B1: "Question", C1: "Answer", A2: 1, B2: "Send the summary." },
  },
])
const batch = {
  ...Workbook.prepare({ working: sheet }, { edits: [{ cell: "B2", value: "Provide the annex." }] }),
  sheet: sheet.sheet.name,
}
const proposal = { banker: id, direct: true, batch }
const encode = Schema.encodeSync(SessionStored.User)
function user(text: string, rest: Partial<SessionStored.User> = {}) {
  const {
    id: messageID,
    type,
    ...data
  } = encode(SessionStored.User.make({ id, type: "user", time: { created: DateTime.makeUnsafe(1) }, text, ...rest }))
  return { id: SessionMessage.ID.make(messageID), type, data }
}

test("a fresh typed request for the exact validated edit permits a one-time Rune Auto Accept decision", () => {
  const banker = user(exact, { metadata: { agent: "build", model: { providerID: "example", modelID: "example" } } })
  expect(requiresManualWorkbookApproval(banker, proposal)).toBe(false)
})

test("direct save forms accept straight or typographic quotes without relaxing the target", () => {
  for (const text of [
    "Set Requests!B2 to “Provide the annex.” and save.",
    'Please correct Requests!B2 to "Provide the annex.". Save this edit.',
    'Please change Requests!B2 to "Provide the annex." and save.',
  ])
    expect(requiresManualWorkbookApproval(user(text), proposal)).toBe(false)
  const named = { ...proposal, batch: { ...batch, sheet: "Requests (Q+A)." } }
  expect(requiresManualWorkbookApproval(user('Set Requests (Q+A).!B2 to "Provide the annex." and save.'), named)).toBe(
    false,
  )
  expect(requiresManualWorkbookApproval(user('Set Requests (Q+A)X!B2 to "Provide the annex." and save.'), named)).toBe(
    true,
  )
})

test("drafts, comparisons, generic or quoted approval and mismatches require manual approval", () => {
  for (const text of [
    "Compare the two workbooks.",
    "Draft: " + exact,
    "Go ahead.",
    `"${exact}"`,
    `Do not ${exact}`,
    exact.replace("B2", "C2"),
    exact.replace("Requests", "Returned"),
    exact.replace("annex", "report"),
    `${exact}\nAlso change the status.`,
    'Could you set Requests!B2 to "Provide the annex." and save?',
    "Set Requests!B2 to “Provide the annex.”, but do not save.",
    'Set Requests!B2 to "Provide the annex." and save. Then change C2.',
    'Please correct Requests!B2 to "Provide the annex.". Save this edit?',
    "Set Requests!B2 to “Provide the annex.” and save?",
  ])
    expect(requiresManualWorkbookApproval(user(text), proposal)).toBe(true)
})

test("attachments, forwarded prompts, stale turns and non-user messages cannot supply automatic approval", () => {
  const banker = user(exact)
  expect(
    requiresManualWorkbookApproval(
      user(exact, { metadata: { sessionOrigin: { sessionID: "ses_example" } } }),
      proposal,
    ),
  ).toBe(true)
  expect(
    requiresManualWorkbookApproval(
      user(exact, { metadata: { displayText: "Read this", comments: [{ type: "quote", text: exact }] } }),
      proposal,
    ),
  ).toBe(true)
  expect(
    requiresManualWorkbookApproval(
      user(exact, { files: [{ mime: "text/plain", source: { type: "inline" }, data: "YQ==" }] }),
      proposal,
    ),
  ).toBe(true)
  expect(requiresManualWorkbookApproval(user(exact, { metadata: { agent: "plan" } }), proposal)).toBe(true)
  expect(requiresManualWorkbookApproval({ ...banker, type: "synthetic" }, proposal)).toBe(true)
  expect(requiresManualWorkbookApproval({ ...banker, id: SessionMessage.ID.create() }, proposal)).toBe(true)
  expect(requiresManualWorkbookApproval(banker, { ...proposal, direct: false })).toBe(true)
  expect(requiresManualWorkbookApproval(banker, { ...proposal, batch: { ...batch, append: 1 } })).toBe(true)
  expect(
    requiresManualWorkbookApproval(banker, {
      ...proposal,
      batch: { ...batch, changes: [...batch.changes, ...batch.changes] },
    }),
  ).toBe(true)
})

testEffect(Database.layer().pipe(Layer.provide(Global.layerWith({})))).effect(
  "only the first projected direct tool call may use the banker approval",
  () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const sessionID = Session.ID.make("ses_approval")
      const messageID = SessionMessage.ID.create()
      const callID = Tool.CallID.make("call_write")
      const call = { sessionID, messageID, id: callID }
      const key = "example-proposal"
      yield* db
        .insert(ProjectTable)
        .values({
          id: Project.ID.global,
          worktree: AbsolutePath.make("/project"),
          sandboxes: [],
        })
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: "/project",
          title: "Test",
          version: "test",
        })
        .run()
      yield* db
        .insert(SessionMessageTable)
        .values([
          { ...user(exact), session_id: sessionID, seq: 1 },
          {
            id: messageID,
            type: "assistant",
            data: {
              agent: "build",
              model: { providerID: "example", id: "example" },
              content: [],
              time: { created: 2 },
            },
            session_id: sessionID,
            seq: 2,
          },
        ])
        .run()
      const check = firstWorkbookWrite(db, call, 1, key)
      expect(yield* check).toBe(false)
      const part = {
        message_id: messageID,
        session_id: sessionID,
        type: "tool",
        call_id: callID,
        ordinal: 0,
        data: {
          type: "tool",
          id: callID,
          name: "qa_write",
          time: { created: 2 },
          state: { status: "running", input: { proposal: key }, metadata: {} },
        },
      } as const
      yield* db.insert(SessionPartTable).values(part).run()
      expect(yield* check).toBe(true)
      expect(yield* firstWorkbookWrite(db, { ...call, id: Tool.CallID.make("call_nested") }, 1, key)).toBe(false)
      expect(yield* firstWorkbookWrite(db, call, 1, "different-proposal")).toBe(false)
      const replay = Tool.CallID.make("call_replay")
      yield* db
        .insert(SessionPartTable)
        .values({
          ...part,
          call_id: replay,
          ordinal: 1,
          data: { ...part.data, id: replay },
        })
        .run()
      expect(yield* firstWorkbookWrite(db, { ...call, id: replay }, 1, key)).toBe(false)
    }),
)
