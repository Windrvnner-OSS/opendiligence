// Each short-lived parent starts one detached ping with a console of its own, then exits.
import { spawn } from "node:child_process"
const code = `const c = require("node:child_process").spawn("ping", ["-n", "900", "127.0.0.1"], { detached: true, stdio: "ignore", windowsHide: true }); c.unref(); process.exit(0)`
const start = async () => {
  const parent = spawn("node", ["-e", code], { stdio: "ignore", windowsHide: true })
  await new Promise((resolve) => parent.once("exit", resolve))
  return parent.pid!
}
const ids: number[] = []
for (let i = 0; i < 15; i++) ids.push(...(await Promise.all([start(), start(), start(), start()])))
await Bun.write(Bun.stdout, JSON.stringify(ids))
process.exit(0)
