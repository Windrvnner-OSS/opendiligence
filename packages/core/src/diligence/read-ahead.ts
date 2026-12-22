export * as ReadAhead from "./read-ahead.js"

import { Project } from "@opencode/schema/project"
import { AppProcess } from "@opencode/util/process"
import { Effect, Semaphore, Stream } from "effect"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { Ripgrep } from "../ripgrep.js"
import { RipgrepBinary } from "../ripgrep/binary.js"
import { ignored } from "./archive.js"
import { Documents } from "./documents.js"
import { SavedText } from "./saved-text.js"
import { Diligence } from "./scope.js"

// Shared by all open deals. Leaves half of the extractions that can run at once to searches and reads.
const turns = Semaphore.makeUnsafe(2)

/** Reads a deal's documents when it is opened or its selection changes, so that searches find their text saved. */
export const Plugin = {
  id: "opencode.deal.read_ahead",
  effect: Effect.fn("ReadAhead.Plugin")(function* () {
    if (!Diligence.desktop || !(yield* Flag.enabled("document_readers"))) return
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    const deal = location.project.id
    if (location.workspaceID || environment.id !== Environment.localID || deal.startsWith("scratch-")) return
    const db = (yield* Database.Service).db
    const proc = yield* AppProcess.Service
    const ripgrep = yield* Ripgrep.Service
    const binary = yield* RipgrepBinary.Service
    const access = yield* FileAccess.Service
    const store = yield* SavedText.Service
    const bus = yield* Bus.Service

    const read = Effect.gen(function* () {
      // The app ships ripgrep. Without a copy, only a search downloads one.
      if (!(yield* binary.installed)) return
      const scope = yield* Diligence.current(db, deal, location.project.directory)
      const removals = store.removals(deal)
      const files = yield* ripgrep.glob({
        environment,
        cwd: scope.root,
        targets: yield* Effect.promise(() => Diligence.searchTargets(scope, ".")),
        exclude: ignored,
        hidden: true,
        pattern: "**/*",
        limit: Number.POSITIVE_INFINITY,
      })
      yield* Effect.forEach(
        files.filter((file) => Documents.supports(file.path)),
        (file) =>
          Effect.gen(function* () {
            if (store.removals(deal) !== removals || !(yield* Diligence.isCurrent(db, scope))) return
            const absolute = yield* Effect.tryPromise(() => Diligence.resolveRead(scope, file.path, "file"))
            const source = yield* access.resolve({ path: absolute })
            if (source.environment.id !== Environment.localID || source.absolute !== absolute) return
            yield* Documents.save(proc, source.environment.files, source.absolute, file.path, {
              store,
              deal,
              removals,
            }).pipe(turns.withPermit)
            // Whoever searches or reads a file is told what is wrong with it.
          }).pipe(Effect.ignore),
        { concurrency: 2, discard: true },
      )
    }).pipe(Effect.ignoreCause({ log: "Warn", message: "Could not read the deal's documents ahead" }))

    yield* bus.subscribe(Project.Event.Updated).pipe(
      Stream.filter(({ data }) => data.id === deal && !!data.selection),
      Stream.map(() => undefined),
      Stream.merge(Stream.make(undefined)),
      Stream.switchMap(() => Stream.fromEffect(read)),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
}
