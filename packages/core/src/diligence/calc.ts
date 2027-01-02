export * as Calc from "./calc.js"

import { mkdtemp, readFile, readdir, readlink, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import type { FileError } from "@opencode/core/environment/files"
import type { FileSystem } from "@opencode/core/filesystem"
import type { Tool } from "@opencode/schema/tool"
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
  // Bun's recursive readdir also lists files beneath directory symlinks as extra paths.
  const entries = await readdir(root, { withFileTypes: true })
  const names = new Set([...Object.keys(manifest.files), ...Object.keys(manifest.links)])
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name)
    if (entry.isDirectory()) {
      entries.push(...(await readdir(file, { withFileTypes: true })))
      continue
    }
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
  readonly macro?: string
  readonly checkSource?: (digest: string) => Effect.Effect<void, ToolFailure>
  readonly verifyOnly?: boolean
  readonly reuse?: boolean
  readonly pageStamp?: string
  readonly progress?: Tool.Context["progress"]
  readonly live?: {
    manager: Manager
    id: string
    source: string
    reset: boolean
    project: string
    revision: string
    replay: readonly Change[]
  }
}

const failed = () => new ToolFailure({ message: "Calc could not complete the request. Check the workbook and retry." })
const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))

const worker = Effect.gen(function* () {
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
  const args = ["-I", "-S", "-B", path.join(engine.root, "worker.py")]
  return { python: engine.python, args, options: { cwd, env, extendEnv: false, forceKillAfter: "2 seconds" } as const }
})

// Preview runs never enter a model session. Only the bounded copy from the authorized read
// reaches Writer. The process and its private profile are gone before the viewer opens.
const previewLimit = 512 * 1024 * 1024
export const wordPreview = Effect.fn("Writer.preview")(
  function* (proc: AppProcess.Interface, file: FileSystem.File) {
    if (!file.size || file.size > previewLimit) return
    const job = yield* worker
    const command = ChildProcess.make(job.python, [...job.args, "--word-preview"], { ...job.options, stderr: "ignore" })
    const result = yield* proc.run(command, {
      stdin: file.stream({ bytesToRead: file.size }),
      maxOutputBytes: previewLimit,
      timeout: "90 seconds",
    })
    if (result.exitCode || result.stdoutTruncated || result.stdout.toString("ascii", 0, 5) !== "%PDF-") return
    return result.stdout
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
)

const launch = Effect.fnUntraced(function* (proc: AppProcess.Interface, ext: string, session: boolean) {
  const job = yield* worker
  const args = [...job.args, ext]
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const handle = yield* proc
    .spawn(
      ChildProcess.make(job.python, session ? [...args, "--session"] : args, {
        ...job.options,
        stdin: { stream: Stream.fromQueue(input), endOnDone: true },
        stdout: "pipe",
        stderr: "ignore",
      }),
    )
    .pipe(Effect.mapError(failed))
  // EOF gives Calc time to dispose its document before the process group and profile are removed.
  yield* Effect.addFinalizer(() =>
    Queue.end(input).pipe(Effect.andThen(handle.exitCode), Effect.timeoutOption("3 seconds"), Effect.ignore),
  )
  const pull = yield* Stream.toPull(handle.stdout)
  const send = Effect.fnUntraced(function* (request: Request, changes: readonly Change[], bytes?: Uint8Array) {
    const header = {
      outputs: request.outputs,
      changes,
      scenarios: request.scenarios,
      macro: request.macro,
      byteLength: bytes?.length,
      progress: !!request.progress,
    }
    yield* Queue.offer(input, Buffer.from(JSON.stringify(header) + "\n"))
    if (bytes) yield* Queue.offer(input, bytes)
    if (!session) yield* Queue.end(input)
    const parts: Uint8Array[] = []
    let size = 0
    while (true) {
      // The caller can interrupt a slow calculation. Progress and the final answer
      // are newline-delimited and can arrive in a single chunk.
      const chunks = yield* pull.pipe(Effect.mapError(failed))
      for (const chunk of chunks) {
        let start = 0
        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start)
          const part = chunk.subarray(start, newline < 0 ? chunk.length : newline + 1)
          size += part.length
          if (size > 16 * 1024 * 1024)
            return yield* new ToolFailure({
              message: "Calc exceeded its 16 MiB transfer budget. Split the output ranges or scenarios.",
            })
          parts.push(part)
          if (newline < 0) break
          const answer = yield* decodeResult(Buffer.concat(parts).toString("utf8")).pipe(Effect.mapError(failed))
          if (typeof answer.refused === "string") return yield* new ToolFailure({ message: answer.refused })
          if (typeof answer.progress !== "string") return answer
          if (request.progress) yield* request.progress({ status: answer.progress })
          parts.length = 0
          size = 0
          start = newline + 1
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
    load: Effect.Effect<Uint8Array, ToolFailure | FileError>,
    request: Request,
    stamp: Effect.Effect<string | undefined, FileError>,
    live: NonNullable<Request["live"]>,
  ) => Effect.Effect<Readonly<Record<string, Schema.Json>>, ToolFailure | FileError>
  close: (id: string, source?: string) => Effect.Effect<void>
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
        source: string
        stamp?: string
        digest: string
      }
    | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const discard = Effect.fnUntraced(function* (id?: string, source?: string) {
    if (!active || (id && active.id !== id) || (source && active.source !== source)) return
    clearTimeout(timer)
    const scope = active.scope
    active = undefined
    yield* Scope.close(scope, Exit.void)
  })
  yield* Effect.addFinalizer(() => discard())
  const close = (id: string, source?: string) => discard(id, source).pipe(lock.withPermit)
  const ask = Effect.fnUntraced(function* (
    proc: AppProcess.Interface,
    ext: string,
    load: Effect.Effect<Uint8Array, ToolFailure | FileError>,
    request: Request,
    stamp: Effect.Effect<string | undefined, FileError>,
    live: NonNullable<Request["live"]>,
  ) {
    const warm = Effect.gen(function* () {
      const version = yield* stamp
      const running = active && (yield* active.worker.running.pipe(Effect.orElseSucceed(() => false)))
      if (
        !active ||
        !running ||
        !request.reuse ||
        !version ||
        active.stamp !== version ||
        active.id !== live.id ||
        active.source !== live.source ||
        active.revision !== live.revision ||
        live.reset
      )
        return
      const current = active
      if (request.checkSource) yield* request.checkSource(current.digest)
      if (request.expected && request.expected !== current.digest)
        return yield* new ToolFailure({
          message: "The source workbook has changed. Confirm the new inputs before resetting the working copy.",
        })
      clearTimeout(timer)
      const answer = yield* current.worker
        .send(request, request.changes)
        .pipe(Effect.onError(() => discard(current.id, current.source)))
      const scheduled = setTimeout(
        () =>
          Effect.runFork(
            Effect.suspend(() => (active === current && timer === scheduled ? discard() : Effect.void)).pipe(
              lock.withPermit,
            ),
          ),
        120000,
      )
      timer = scheduled
      timer.unref()
      return { ...answer, digest: current.digest, stamp: version }
    }).pipe(lock.withPermit)
    const reused = yield* warm
    if (reused) return reused
    const version = yield* stamp
    const bytes = yield* load
    const after = yield* stamp
    if (version && after && version !== after)
      return yield* new ToolFailure({ message: "The source workbook changed during the read. Retry the read." })
    const stable = version && version === after ? version : undefined
    const digest = Hash.sha256(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    if (request.checkSource) yield* request.checkSource(digest)
    if ((request.expected || request.macro) && request.expected !== digest)
      return yield* new ToolFailure({
        message: "The source workbook has changed. Confirm the new inputs before resetting the working copy.",
      })
    return yield* Effect.gen(function* () {
      if (stable && (yield* stamp) !== stable)
        return yield* new ToolFailure({
          message: "The source workbook changed while waiting for Calc. Retry the read.",
        })
      return yield* Effect.gen(function* () {
        clearTimeout(timer)
        const running = active && (yield* active.worker.running.pipe(Effect.orElseSucceed(() => false)))
        const key = JSON.stringify([live.id, live.source, live.revision, digest])
        if (active && (live.reset || active.key !== key || !running)) yield* discard()
        const fresh = !active
        if (!active) {
          const scope = yield* Scope.fork(parent)
          const worker = yield* launch(proc, ext, true).pipe(
            Scope.provide(scope),
            Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
          )
          active = {
            id: live.id,
            project: live.project,
            revision: live.revision,
            key,
            scope,
            worker,
            source: live.source,
            stamp: stable,
            digest,
          }
        }
        const answer = yield* active.worker.send(
          request,
          fresh ? [...live.replay, ...request.changes] : request.changes,
          fresh ? bytes : undefined,
        )
        active.stamp = stable
        const current = active
        const scheduled = setTimeout(
          () =>
            Effect.runFork(
              Effect.suspend(() => (active === current && timer === scheduled ? discard() : Effect.void)).pipe(
                lock.withPermit,
              ),
            ),
          120000,
        )
        timer = scheduled
        timer.unref()
        return { ...answer, digest, ...(stable && { stamp: stable }) }
      }).pipe(Effect.onError(() => discard(live.id, live.source)))
    }).pipe(lock.withPermit)
  })
  const revoke = (project: string, revision: string) =>
    Effect.suspend(() => (active?.project === project && active.revision !== revision ? discard() : Effect.void)).pipe(
      lock.withPermit,
    )
  return { ask, close, revoke }
})

export const run = Effect.fn("Calc.run")(function* (
  proc: AppProcess.Interface,
  ext: string,
  load: Effect.Effect<Uint8Array, ToolFailure | FileError>,
  request: Request,
  stamp: Effect.Effect<string | undefined, FileError>,
) {
  const version = request.verifyOnly ? yield* stamp : undefined
  if (request.verifyOnly && version && request.pageStamp === version && request.expected)
    return JSON.stringify({ digest: request.expected, stamp: version })
  const live = request.live
  if (live) return JSON.stringify(yield* live.manager.ask(proc, ext, load, request, stamp, live))
  const current = yield* stamp
  const bytes = yield* load
  const after = yield* stamp
  if (current && after && current !== after)
    return yield* new ToolFailure({ message: "The source workbook changed during the read. Retry the read." })
  const stable = current && current === after ? current : undefined
  const digest = Hash.sha256(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  if (request.checkSource) yield* request.checkSource(digest)
  if ((request.expected || request.macro) && request.expected !== digest)
    return yield* new ToolFailure({
      message: "The source workbook has changed. Confirm the new inputs before resetting the working copy.",
    })
  if (request.verifyOnly) return JSON.stringify({ digest, stamp: stable })
  const answer = yield* launch(proc, ext, false).pipe(
    Effect.flatMap((worker) => worker.send(request, request.changes, bytes)),
    Effect.scoped,
  )
  return JSON.stringify({ ...answer, digest, stamp: stable })
})
