import path from "node:path"
import { expect } from "bun:test"
import { tmpdir } from "./tmpdir"

type Connection = { credentialID: string; [key: string]: unknown }

// An installation that is still in setup, or one that is locked to a connection.
export const install = (file: string, connection?: Connection) =>
  Bun.write(
    file,
    JSON.stringify({
      id: crypto.randomUUID(),
      state: connection ? "locked" : "setup",
      connection: connection && {
        providerID: "openai",
        method: "key",
        baseURL: "https://api.openai.com/v1",
        identity: "synthetic-workbook-test",
        ...connection,
      },
    }),
  )

export const installation = async (connection?: Connection) => {
  const dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await install(file, connection)
  return { ...dir, file }
}

// Core selects its runtime profile at startup, so tests of the installed app run in their own process. Each test there
// gets 25s, so that a hang is reported there.
export async function runInstalled(
  file: string,
  args: string[],
  options: {
    bun?: string
    cwd?: string
    env?: Record<string, string | undefined>
    exit?: number
    timeout?: number
  } = {},
) {
  const child = Bun.spawn(
    [
      options.bun ?? process.execPath,
      "test",
      "--preload",
      path.join(import.meta.dir, "../diligence/preload.ts"),
      "--timeout",
      String(options.timeout ?? 25_000),
      ...args,
    ],
    {
      cwd: options.cwd ?? path.join(import.meta.dir, "../.."),
      env: { ...(options.env ?? process.env), OPENDILIGENCE_INSTALLATION: file },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [status, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ])
  expect(status, stderr + stdout).toBe(options.exit ?? 0)
}
