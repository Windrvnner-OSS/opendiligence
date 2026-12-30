export * as Citation from "./citation.js"

import path from "node:path"
import type { Session } from "@opencode/schema/session"
import { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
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
      if (!Diligence.desktop || Installation.active()?.state !== "locked") return unavailable
      const absolute = path.isAbsolute(input.file)
      if (
        !absolute &&
        input.file.split("/").some((part) => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part))
      )
        return unavailable
      const scope = yield* Diligence.scopeFor(db, sessionID, { file: input.file })
      if (!scope || (absolute && !scope.attachments?.includes(path.resolve(input.file)))) return unavailable
      const file = yield* Effect.tryPromise(() => Diligence.resolveRead(scope, input.file, "file"))
      const access = yield* FileAccess.Service
      const target = yield* access.resolve({ path: file, kind: "file" })
      if (
        target.absolute !== file ||
        target.environment.id !== Environment.localID ||
        (target.externalDirectory && !absolute)
      )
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
      // The viewer keeps an open copy while this is unchanged, so a citation on a share is not downloaded again.
      const info = yield* target.environment.files.stat(target.absolute)
      return { ...result, directory: scope.root, version: Environment.versionOf(info) }
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => unavailable)),
  )
})
