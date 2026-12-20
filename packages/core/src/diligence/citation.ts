export * as Citation from "./citation.js"

import type { Session } from "@opencode/schema/session"
import { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { Flag } from "../flag.js"
import { Permission } from "../permission.js"
import { Documents } from "./documents.js"
import { Installation } from "./installation.js"
import { Diligence } from "./scope.js"

const unavailable = { status: "unavailable" } as const

// A click gives the viewer no durable grant. Even the fallback to the original
// file must pass through the current chat, selection and read denials again.
export const make = Effect.gen(function* () {
  const proc = yield* AppProcess.Service
  const db = (yield* Database.Service).db
  return Effect.fn("Citation.check")(
    function* (sessionID: Session.ID, input: { file: string; location?: string }) {
      if (!Diligence.desktop || Installation.active()?.state !== "locked" || !(yield* Flag.enabled("document_readers")))
        return unavailable
      if (input.file.split("/").some((part) => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part)))
        return unavailable
      const scope = yield* Diligence.scopeFor(db, sessionID, "chat")
      if (!scope) return unavailable
      const file = yield* Effect.tryPromise(() => Diligence.resolveRead(scope, input.file, "file"))
      const access = yield* FileAccess.Service
      const target = yield* access.resolve({ path: file, kind: "file" })
      if (target.absolute !== file || target.environment.id !== Environment.localID || target.externalDirectory)
        return unavailable
      const permission = yield* Permission.Service
      yield* permission.assertNotDenied({
        sessionID,
        agent: Agent.defaultID,
        action: "read",
        resources: [target.resource],
      })
      const valid =
        !input.location || (yield* Documents.locate(proc, target.environment.files, target.absolute, input.location))
      // A document reader can run while the user changes the selection.
      const current = yield* Diligence.scopeFor(db, sessionID, "chat")
      if (
        !current ||
        current.root !== scope.root ||
        current.projectId !== scope.projectId ||
        current.revision !== scope.revision ||
        Installation.active()?.state !== "locked"
      )
        return unavailable
      yield* Effect.tryPromise(() => Diligence.resolveRead(current, input.file, "file"))
      return { status: valid ? ("available" as const) : ("stale" as const), directory: current.root }
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => unavailable)),
  )
})
