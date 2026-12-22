import { spawn } from "node:child_process"
const ids: number[] = []
for (let i = 0; i < 60; i++) {
  const parent = spawn("cmd.exe", ["/d", "/c", "start /b ping -n 900 127.0.0.1 >nul"], { stdio: "ignore", windowsHide: true })
  ids.push(parent.pid!)
  await new Promise((resolve) => parent.once("exit", resolve))
}
await Bun.write(Bun.stdout, JSON.stringify(ids))
process.exit(0)
