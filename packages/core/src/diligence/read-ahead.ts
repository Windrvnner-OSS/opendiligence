export * as ReadAhead from "./read-ahead.js"

import fs from "node:fs/promises"
import { Project } from "@opencode/schema/project"
import { AppProcess } from "@opencode/util/process"
import { Effect, Semaphore, Stream } from "effect"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { Location } from "../location.js"
import { Ripgrep } from "../ripgrep.js"
import { RipgrepBinary } from "../ripgrep/binary.js"
import { ignored } from "./archive.js"
import { Documents } from "./documents.js"
import { SameDeal } from "./same-deal.js"
import { SavedText } from "./saved-text.js"
import { Diligence } from "./scope.js"

// Shared by all open deals. Leaves half of the extractions that can run at once to searches and reads.
const turns = Semaphore.makeUnsafe(2)

/** Reads a deal's documents when it is opened or its selection changes, so that searches find their text saved. */
export const Plugin = {
  id: "opencode.deal.read_ahead",
  effect: Effect.fn("ReadAhead.Plugin")(function* () {
    if (!Diligence.desktop) return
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

    // A look at a drive that hangs holds some of Bun's few file workers until the drive answers, even if its fiber was
    // interrupted. So the deal's next look waits for the last one to end.
    const last = { look: Promise.resolve<unknown>(undefined) }
    const look = <A>(use: () => Promise<A>) =>
      Effect.promise((signal) => {
        const next = last.look.then(() => (signal.aborted ? Promise.reject(signal.reason) : use()))
        last.look = next.catch(() => undefined)
        return next
      })

    // Also catches what an earlier attempt or version left behind.
    const clean = Effect.gen(function* () {
      const scope = yield* Diligence.current(db, deal, location.project.directory)
      yield* store.removeFiles(deal, (files) => look(() => gone(scope, files)))
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("Saved document text could not be deleted", cause)))

    const read = Effect.gen(function* () {
      yield* clean
      // The app ships ripgrep. Without a copy, only a search downloads one.
      if (!(yield* binary.installed)) return
      const scope = yield* Diligence.current(db, deal, location.project.directory)
      const removals = store.removals(deal)
      const files = yield* ripgrep.glob({
        environment,
        cwd: scope.root,
        targets: yield* look(() => Diligence.searchTargets(scope, ".")),
        exclude: ignored,
        hidden: true,
        pattern: "**/*",
        limit: Number.POSITIVE_INFINITY,
      })
      yield* SameDeal.remember(scope, files.map((file) => file.path).sort())
      yield* Effect.forEach(
        files.filter((file) => Documents.supports(file.path)),
        (file) =>
          Effect.gen(function* () {
            if (store.removals(deal) !== removals) return
            const latest = yield* Diligence.current(db, deal, scope.root)
            const absolute = yield* Effect.tryPromise(() => Diligence.resolveRead(latest, file.path, "file"))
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

/** The files that are no longer selected, or no longer exist. */
async function gone(scope: Diligence.Scope, files: readonly string[]) {
  const missing: string[] = []
  const kept = files.filter((file) => Diligence.includes(scope, file))
  for (let i = 0; i < kept.length; i += 2)
    await Promise.all(
      kept.slice(i, i + 2).map((file) =>
        fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") missing.push(file)
        }),
      ),
    )
  // Files on a drive that isn't connected look deleted too. Then the deal folder is missing, or empty.
  const reachable = missing.length > 0 && (await fs.readdir(scope.root).catch(() => [])).length > 0
  return files.filter((file) => !Diligence.includes(scope, file) || (reachable && missing.includes(file)))
}
