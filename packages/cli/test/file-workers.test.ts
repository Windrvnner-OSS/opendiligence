import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const shellEnv = path.join(import.meta.dir, "../../desktop/apps/desktop/src/workspace/servers/sidecar/shell_env.rs")

// Opening a FIFO that nobody writes to holds a file worker, like a file on a network drive that hangs.
const script = `
  const fs = require("node:fs/promises")
  for (const file of process.argv.slice(1)) fs.readFile(file)
  await fs.readFile("/etc/hosts")
  console.log("read")
  process.kill(process.pid, "SIGKILL")
`

// Windows has no FIFO files.
test.skipIf(process.platform === "win32")(
  "Bun reads files while others hang, with the app's worker count",
  async () => {
    const workers = (await Bun.file(shellEnv).text()).match(/"UV_THREADPOOL_SIZE"\.to_owned\(\), "(\d+)"/)?.[1]
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "file-workers-"))
    await using _ = { [Symbol.asyncDispose]: () => fs.rm(dir, { recursive: true, force: true }) }
    const files = Array.from({ length: Number(workers) - 1 }, (_, i) => path.join(dir, String(i)))
    expect(Bun.spawnSync(["mkfifo", ...files]).exitCode).toBe(0)
    const child = Bun.spawnSync([process.execPath, "-e", script, ...files], {
      env: { ...process.env, UV_THREADPOOL_SIZE: workers },
      timeout: 10_000,
      killSignal: "SIGKILL",
    })
    expect(child.stdout.toString()).toBe("read\n")
  },
  20_000,
)
