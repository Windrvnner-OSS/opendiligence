export * as Calc from "./calc.js"

import { mkdtemp, readFile, readdir, readlink, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import { Hash } from "@opencode/util/hash"
import type { AppProcess } from "@opencode/util/process"
import { Effect, Schema } from "effect"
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
  readonly close?: boolean
}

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
  if (request.close) return JSON.stringify({ closed: true, digest })
  const engine = yield* Effect.tryPromise({ try: runtime, catch: unavailable })
  const cwd = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => mkdtemp(path.join(tmpdir(), "od-calc-")), catch: unavailable }),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true, maxRetries: 3 })),
  )
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    TEMP: cwd,
    TMP: cwd,
    ...(process.platform === "linux" && { LD_LIBRARY_PATH: engine.program }),
    ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot, USERPROFILE: cwd }),
  }
  const args = ["-I", "-S", "-B", path.join(engine.root, "worker.py"), ext]
  const { outputs, changes, scenarios } = request
  const result = yield* proc
    .run(ChildProcess.make(engine.python, args, { cwd, env, extendEnv: false }), {
      stdin: Buffer.concat([Buffer.from(JSON.stringify({ outputs, changes, scenarios }) + "\n"), bytes]),
      timeout: "5 minutes",
      maxOutputBytes: 16 * 1024 * 1024,
      maxErrorBytes: 0,
    })
    .pipe(
      Effect.mapError(
        () =>
          new ToolFailure({ message: "Calc could not start or exceeded five minutes. Retry with fewer scenarios." }),
      ),
    )
  if (result.exitCode || result.stdoutTruncated)
    return yield* new ToolFailure({ message: "Calc could not complete this workbook within the app's limits." })
  const answer = yield* decodeResult(result.stdout.toString("utf8")).pipe(Effect.mapError(unavailable))
  if (typeof answer.refused === "string") return yield* new ToolFailure({ message: answer.refused })
  return JSON.stringify({ ...answer, digest })
}, Effect.scoped)

const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))
