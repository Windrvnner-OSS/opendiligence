// TEMPORARY diagnostics, on a working branch only. Never merged.
// two.ts ARM COPIES MINUTES
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const [arm, copies, minutes] = [process.argv[2]!, Number(process.argv[3]), Number(process.argv[4])]
const core = path.join(import.meta.dir, "../../packages/core")
const swap = async (file: string, from: string, to: string) => {
  const name = path.join(core, file)
  const text = (await readFile(name, "utf8")).replaceAll("\r\n", "\n")
  if (text.split(from).length !== 2) throw new Error(`Expected once in ${file}: ${from}`)
  await writeFile(name, text.replace(from, () => to))
}
if (arm.startsWith("deal")) {
  const src = "src/diligence/saved-text.ts"
  await swap(src, "Effect.catchCause(() => discard.pipe(Effect.andThen(connect))),", `Effect.tapCause((cause) => Effect.sync(() => process.stderr.write("PROBE first connect failed: " + String(cause).slice(0, 600) + "\\n"))),
        Effect.catchCause(() => discard.pipe(
          Effect.tapCause((cause) => Effect.sync(() => process.stderr.write("PROBE discard failed: " + String(cause).slice(0, 600) + "\\n"))),
          Effect.andThen(connect))),
        Effect.tapCause((cause) => Effect.sync(() => process.stderr.write("PROBE store unavailable: " + String(cause).slice(0, 600) + "\\n"))),`)
  const mark = (name: string) => `yield* Effect.sync(() => process.stderr.write("PROBE at " + Math.round(performance.now()) + " ${name}\\n"))\n`
  const test = "test/diligence/sidecar.ts"
  await swap(test, `    const pdf = path.join(import.meta.dir, "../fixtures/pdf/plain.pdf")
    yield* Effect.promise(async () => {
      await fs.mkdir(file(""), { recursive: true })
      await Promise.all(["a.pdf", "b.pdf"]`, `    const pdf = path.join(import.meta.dir, "../fixtures/pdf/plain.pdf")
    ${mark("test: plugins ready")}    yield* Effect.promise(async () => {
      await fs.mkdir(file(""), { recursive: true })
      await Promise.all(["a.pdf", "b.pdf"]`)
  await swap(test, `    // Nothing was asked yet: opening or selecting is enough.\n`, `    ${mark("test: files written and selected")}`)
  await swap(test, `        Effect.timeout("10 seconds"),
      )
    const reads = documentReads.length
`, `        Effect.timeout("20 seconds"),
      )
    ${mark("test: both saved")}    const reads = documentReads.length
`)
  await swap(test, `    const matches = (type: string) =>
      (found.output`, `    ${mark("test: searched")}    const matches = (type: string) =>
      (found.output`)
  const ahead = "src/diligence/read-ahead.ts"
  await swap(ahead, `      const removals = store.removals(deal)\n`, `      const removals = store.removals(deal)\n      ${mark('reader: start " + JSON.stringify(scope.folders) + "')}`)
  await swap(ahead, `      yield* Effect.forEach(
        files.filter`, `      ${mark('reader: listed " + files.length + "')}      yield* Effect.forEach(
        files.filter`)
  await swap(ahead, `            }).pipe(turns.withPermit)\n`, `            }).pipe(turns.withPermit)\n            ${mark('reader: done " + file.path + "')}`)
  await swap(ahead, `          }).pipe(Effect.ignore),`, `          }).pipe(Effect.tapCause((cause) => Effect.sync(() => process.stderr.write("PROBE reader: file failed " + String(cause).slice(0, 400) + "\\n"))), Effect.ignore),`)
  if (arm === "deal-new")
    await swap("test/diligence/sidecar.ts", "    const texts = Effect.promise(stored)", `    yield* saved.has("", [""])\n    const texts = Effect.promise(stored)`)
}
if (arm === "life")
  await swap("test/subagent-lifetime.test.ts", `yield* llm.wait(2).pipe(Effect.timeout("2 seconds"))`, `const t0 = performance.now()
          yield* llm.wait(2)
          process.stderr.write("PROBE wait " + outcome + " " + Math.round(performance.now() - t0) + "\\n")`)

const args = arm.startsWith("deal")
  ? ["--preload", "./test/diligence/preload.ts", "--timeout", "25000", "./test/diligence/sidecar.ts", ...(arm === "deal-suite" ? [] : ["-t", "large deal"])]
  : ["--timeout", "30000", "test/subagent-lifetime.test.ts"]
const end = Date.now() + minutes * 60_000
const counts = { pass: 0, fail: 0 }
const waits: number[] = []
await Promise.all(
  Array.from({ length: copies }, async (_, copy) => {
    while (Date.now() < end) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "probe-"))
      const file = path.join(dir, "installation.json")
      await writeFile(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
      const child = Bun.spawn([process.execPath, "test", ...args], {
        cwd: core,
        env: {
          ...process.env,
          ...(arm.startsWith("deal")
            ? { OPENCODE_CLIENT: undefined, OPENCODE_FLAGS: "document_readers,financial_modeling,live_access_expansion,deal_changes", OPENDILIGENCE_INSTALLATION: file }
            : {}),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      const code = await child.exited
      counts[code ? "fail" : "pass"]++
      const lines = (out + "\n" + err).replaceAll(/\x1b\[[0-9;]*m/g, "").split("\n")
      waits.push(...lines.flatMap((line) => /PROBE wait cancelled (\d+)/.exec(line)?.slice(1).map(Number) ?? []))
      const wanted = lines.filter((line) => /^PROBE|^\((pass|fail)\)|^error:|SQLiteError|unavailable|timed out/.test(line.trim()))
      if (arm.startsWith("deal")) {
        const at = lines.flatMap((line) => /^PROBE at (\d+) (.*)/.exec(line)?.slice(1) ?? [])
        const begin = at.findLastIndex((text) => text === "test: plugins ready")
        const steps = at.slice(begin - 1)
        const zero = Number(steps[0])
        console.log("STEPS " + Array.from({ length: steps.length / 2 }, (_, i) => `${Number(steps[2 * i]) - zero} ${steps[2 * i + 1]}`).join(" | ").slice(0, 900))
      }
      console.log(`#${counts.pass + counts.fail} copy ${copy} exit ${code}\n  ` + wanted.slice(0, 14).map((line) => line.slice(0, 500)).join("\n  "))
    }
  }),
)
const sorted = waits.toSorted((a, b) => a - b)
console.log(`RESULT ${arm}: pass ${counts.pass}, fail ${counts.fail}` + (sorted.length ? `; wait ms: median ${sorted[sorted.length >> 1]}, max ${sorted.at(-1)}, over 2 s: ${sorted.filter((ms) => ms > 2000).length} of ${sorted.length}` : ""))
