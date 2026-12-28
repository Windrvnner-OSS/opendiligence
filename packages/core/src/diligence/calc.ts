export * as Calc from "./calc.js"

import { mkdtemp, readFile, readdir, readlink, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import { Hash } from "@opencode/util/hash"
import type { AppProcess } from "@opencode/util/process"
import { Cause, Effect, Exit, Queue, Schema, Scope, Semaphore, Stream } from "effect"
import { ChildProcess } from "effect/process"

declare const OPENDILIGENCE_CALC_SHA256: string
const Manifest = Schema.Struct({
  program: Schema.String,
  python: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
  links: Schema.Record(Schema.String, Schema.String),
})
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))
const unavailable = () =>
  new ToolFailure({ message: "The bundled Calc component is missing or damaged. Reinstall OpenDiligence." })

// Only unpackaged test runs take a directory from the environment. An installed service
// authenticates its private runtime with a digest built into the binary.
async function runtime() {
  const packaged = typeof OPENDILIGENCE_CALC_SHA256 === "string"
  const pin = packaged ? OPENDILIGENCE_CALC_SHA256 : process.env.OPENDILIGENCE_CALC_SHA256
  const root = packaged
    ? path.join(path.dirname(await realpath(process.execPath)), "engines", "calc")
    : process.env.OPENDILIGENCE_CALC_DIR
  if (!pin || !root || !path.isAbsolute(root)) throw unavailable()
  const raw = await readFile(path.join(root, "manifest.json"))
  if (Hash.sha256(raw) !== pin) throw unavailable()
  const manifest = decode(raw.toString("utf8"))
  // Extra modules on the interpreter's search path can run too. Check the whole tree,
  // including the framework symlinks, before starting Python.
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const names = new Set([...Object.keys(manifest.files), ...Object.keys(manifest.links)])
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    const file = path.join(entry.parentPath, entry.name)
    const name = path.relative(root, file).split(path.sep).join("/")
    if (name === "manifest.json" && entry.isFile()) continue
    if (!names.delete(name)) throw unavailable()
    if (entry.isSymbolicLink()) {
      if ((await readlink(file)) !== manifest.links[name]) throw unavailable()
    } else if (!entry.isFile() || Hash.sha256(await readFile(file)) !== manifest.files[name]) throw unavailable()
  }
  if (names.size) throw unavailable()
  return { root, python: path.join(root, manifest.python), program: path.join(root, manifest.program) }
}

export type Change = readonly [cell: string, value: string | number | boolean]
export type Request = {
  readonly scenarios: ReadonlyArray<ReadonlyArray<Change>>
  readonly outputs: ReadonlyArray<string>
  readonly changes: ReadonlyArray<Change>
  readonly expected?: string
  readonly verifyOnly?: boolean
  readonly live?: { manager: Manager; id: string; source: string; reset: boolean; project: string; revision: string }
}

const failed = () =>
  new ToolFailure({ message: "Calc could not complete the request. Check the workbook and retry with fewer changes." })
const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))

const launch = Effect.fnUntraced(function* (proc: AppProcess.Interface, ext: string, session: boolean) {
  const engine = yield* Effect.tryPromise({ try: runtime, catch: unavailable })
  const cwd = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => mkdtemp(path.join(tmpdir(), "od-calc-")), catch: unavailable }),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true, maxRetries: 3 })),
  )
  const env = {
    PATH: "",
    HOME: cwd,
    TMPDIR: cwd,
    TEMP: cwd,
    TMP: cwd,
    ...(process.platform === "linux" && { LD_LIBRARY_PATH: engine.program }),
    ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot, USERPROFILE: cwd }),
  }
  const args = ["-I", "-S", "-B", path.join(engine.root, "worker.py"), ext]
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const handle = yield* proc
    .spawn(
      ChildProcess.make(engine.python, session ? [...args, "--session"] : args, {
        cwd,
        env,
        extendEnv: false,
        stdin: { stream: Stream.fromQueue(input), endOnDone: true },
        stdout: "pipe",
        stderr: "ignore",
        forceKillAfter: "2 seconds",
      }),
    )
    .pipe(Effect.mapError(failed))
  // EOF gives Calc time to dispose its document before the process group and profile are removed.
  yield* Effect.addFinalizer(() =>
    Queue.end(input).pipe(Effect.andThen(handle.exitCode), Effect.timeoutOption("3 seconds"), Effect.ignore),
  )
  const pull = yield* Stream.toPull(handle.stdout)
  const send = Effect.fnUntraced(function* (request: Request, changes: readonly Change[], bytes?: Uint8Array) {
    const header = { outputs: request.outputs, changes, scenarios: request.scenarios, byteLength: bytes?.length }
    yield* Queue.offer(input, Buffer.from(JSON.stringify(header) + "\n"))
    if (bytes) yield* Queue.offer(input, bytes)
    if (!session) yield* Queue.end(input)
    const parts: Uint8Array[] = []
    let size = 0
    while (true) {
      const chunks = yield* pull.pipe(Effect.mapError(failed))
      for (const chunk of chunks) {
        size += chunk.length
        if (size > 16 * 1024 * 1024)
          return yield* new ToolFailure({
            message: "Calc exceeded its 16 MiB transfer budget. Split the output ranges or scenarios.",
          })
        parts.push(chunk)
        if (chunk.includes(10)) {
          const answer = yield* decodeResult(Buffer.concat(parts).toString("utf8")).pipe(Effect.mapError(failed))
          if (typeof answer.refused === "string") return yield* new ToolFailure({ message: answer.refused })
          return answer
        }
      }
    }
  })
  return { send, running: handle.isRunning }
})

// A location retains at most one live model. Switching conversations or workbooks evicts
// the process, never the other conversation's saved edits. No listening service is involved.
interface Manager {
  ask: (
    proc: AppProcess.Interface,
    ext: string,
    bytes: Uint8Array,
    request: Request,
    digest: string,
    live: NonNullable<Request["live"]>,
  ) => Effect.Effect<Readonly<Record<string, Schema.Json>>, ToolFailure>
  close: (id: string) => Effect.Effect<void>
}
export const make = Effect.gen(function* () {
  const lock = Semaphore.makeUnsafe(1)
  const parent = yield* Effect.scope
  let active:
    | {
        id: string
        key: string
        project: string
        revision: string
        scope: Scope.Closeable
        worker: Effect.Success<ReturnType<typeof launch>>
        edits: readonly Change[]
      }
    | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const discard = Effect.fnUntraced(function* (id?: string) {
    if (!active || (id && active.id !== id)) return
    clearTimeout(timer)
    const scope = active.scope
    active = undefined
    yield* Scope.close(scope, Exit.void)
  })
  yield* Effect.addFinalizer(() => discard())
  const close = (id: string) => discard(id).pipe(lock.withPermit)
  const ask = Effect.fnUntraced(
    function* (
      proc: AppProcess.Interface,
      ext: string,
      bytes: Uint8Array,
      request: Request,
      digest: string,
      live: NonNullable<Request["live"]>,
    ) {
      const key = JSON.stringify([live.id, live.source, live.revision, digest])
      clearTimeout(timer)
      if (
        active &&
        (live.reset ||
          active.key !== key ||
          !(yield* active.worker.running.pipe(Effect.orElseSucceed(() => false))) ||
          JSON.stringify(active.edits) !== JSON.stringify(request.changes.slice(0, active.edits.length)))
      )
        yield* discard()
      const fresh = !active
      if (!active) {
        const scope = yield* Scope.fork(parent)
        const worker = yield* launch(proc, ext, true).pipe(
          Scope.provide(scope),
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
        )
        active = { id: live.id, project: live.project, revision: live.revision, key, scope, worker, edits: [] }
      }
      const answer = yield* active.worker.send(
        request,
        request.changes.slice(active.edits.length),
        fresh ? bytes : undefined,
      )
      active.edits = request.changes
      const current = active
      timer = setTimeout(
        () =>
          Effect.runFork(Effect.suspend(() => (active === current ? discard() : Effect.void)).pipe(lock.withPermit)),
        120000,
      )
      timer.unref()
      return answer
    },
    Effect.onError(() => discard()),
    lock.withPermit,
  )
  const revoke = (project: string, revision: string) =>
    Effect.suspend(() => (active?.project === project && active.revision !== revision ? discard() : Effect.void)).pipe(
      lock.withPermit,
    )
  return { ask, close, revoke }
})

export const run = Effect.fn("Calc.run")(function* (
  proc: AppProcess.Interface,
  ext: string,
  bytes: Uint8Array,
  request: Request,
) {
  const digest = Hash.sha256(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  if (request.expected && request.expected !== digest)
    return yield* new ToolFailure({
      message: "The source workbook has changed. Confirm the new inputs before resetting the working copy.",
    })
  if (request.verifyOnly) return JSON.stringify({ digest })
  const live = request.live
  const call = live
    ? live.manager.ask(proc, ext, bytes, request, digest, live)
    : launch(proc, ext, false).pipe(
        Effect.flatMap((worker) => worker.send(request, request.changes, bytes)),
        Effect.scoped,
      )
  const answer = yield* call.pipe(Effect.timeoutOrElse({ duration: "5 minutes", orElse: () => Effect.fail(failed()) }))
  return JSON.stringify({ ...answer, digest })
})
