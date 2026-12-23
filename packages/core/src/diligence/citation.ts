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
      if (
        !Diligence.desktop ||
        Installation.current()?.state !== "locked" ||
        !(yield* Flag.enabled("document_readers"))
      )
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
      const result = input.location
        ? yield* Documents.locate(proc, target.environment.files, target.absolute, input.location)
        : { status: "available" as const }
      // A document reader can run while the user changes the selection.
      const current = yield* Diligence.scopeFor(db, sessionID, "chat")
      if (
        !current ||
        current.root !== scope.root ||
        current.projectId !== scope.projectId ||
        current.revision !== scope.revision ||
        Installation.current()?.state !== "locked"
      )
        return unavailable
      yield* Effect.tryPromise(() => Diligence.resolveRead(current, input.file, "file"))
      // The viewer keeps an open copy while this is unchanged, so a citation on a share is not downloaded again.
      const info = yield* target.environment.files.stat(target.absolute)
      return { ...result, directory: current.root, version: `${info.size}:${info.mtimeMs}` }
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => unavailable)),
  )
})
