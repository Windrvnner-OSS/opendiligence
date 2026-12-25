// Temporary measurement, removed after the run. Tells a frozen test process from one that waits for something.
import { afterEach, beforeEach, expect } from "bun:test"
import { appendFileSync } from "node:fs"

const dir = process.env.PROBE_DIR
const state = globalThis as unknown as {
  probeBeat?: { active: number; start: number; waits: Map<object, () => string> }
}
if (dir && !state.probeBeat) {
  const probe = (state.probeBeat = { active: 0, start: 0, waits: new Map<object, () => string>() })
  const file = `${dir}/beat-${process.pid}.txt`
  const now = performance.now.bind(performance)
  const DateNow = Date.now.bind(Date)
  const log = (text: string) => {
    try {
      appendFileSync(file, `${new Date(DateNow()).toISOString().slice(11, 23)} pid=${process.pid} ${text}\n`)
    } catch {}
  }
  const name = () => {
    try {
      return (expect as unknown as { getState(): { currentTestName?: string } }).getState().currentTestName ?? "?"
    } catch {
      return "?"
    }
  }
  log(`START cwd=${process.cwd()}`)
  let last = now()
  let cpu = process.cpuUsage()
  let told = 0
  setInterval(() => {
    const time = now()
    const used = process.cpuUsage(cpu)
    const gap = time - last
    if (gap > 1500) log(`GAP ${Math.round(gap)} ms, own cpu ${Math.round((used.user + used.system) / 1000)} ms`)
    if (probe.active && time - probe.start > 8000 && time - told > 4000) {
      told = time
      const kinds = Object.entries(Object.groupBy(process.getActiveResourcesInfo(), (kind) => kind))
      log(
        `SLOW ${Math.round(time - probe.start)} ms active=${probe.active} cpu=${Math.round((used.user + used.system) / 1000)}/${Math.round(gap)} ms ` +
          `waits=${
            [...probe.waits.values()]
              .slice(-3)
              .map((show) => show())
              .join(" ; ") || "none"
          } ` +
          `resources=${kinds.map(([kind, list]) => `${kind}:${list?.length}`).join(",")} rss=${Math.round(process.memoryUsage.rss() / 1e6)}MB name=${name()}`,
      )
    }
    last = time
    cpu = process.cpuUsage()
  }, 250).unref()
  beforeEach(() => {
    probe.active++
    probe.start = now()
  })
  afterEach(() => {
    probe.active--
    const took = now() - probe.start
    if (took > 5000) log(`TOOK ${Math.round(took)} ms name=${name()}`)
  })
}
