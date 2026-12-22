// Loosens two limits and logs times, to tell a slow MCP or qa child from a hung one. Never merge.
import { appendFileSync } from "node:fs"
const edit = async (file: string, from: string, to: string) => {
  const text = await Bun.file(file).text()
  if (!text.includes(from)) throw new Error("no match in " + file)
  await Bun.write(file, text.replace(from, to))
}
await edit("test/lib/eventually.ts", "Date.now() + 10_000", "Date.now() + 90_000")
await edit("test/mcp/fixture/stdio.ts", "const spec: StdioSpec", 'appendFileSync(process.env.PROBE_LOG!, `child loaded at ${Date.now()} after ${Math.round(process.uptime() * 1000)}ms\\n`)\nconst spec: StdioSpec')
await edit("test/mcp/harness.ts", "settled: (name: string) =>\n          first(", "settled: (name: string) =>\n          Effect.sync(() => { require('node:fs').appendFileSync(process.env.PROBE_LOG!, `wait starts at ${Date.now()}\\n`) }).pipe(Effect.andThen(first(")
await edit("test/mcp/harness.ts", "Option.toArray(Option.fromNullishOr(value && settledOf(value))))),\n          ),", "Option.toArray(Option.fromNullishOr(value && settledOf(value))))),\n          )), Effect.tap(() => Effect.sync(() => { require('node:fs').appendFileSync(process.env.PROBE_LOG!, `wait ends at ${Date.now()}\\n`) }))),")
await edit("test/diligence/qa-guard.test.ts", '"25000"', '"110000"')
await edit("script/test.ts", "--timeout=30000", "--timeout=120000")
void appendFileSync
