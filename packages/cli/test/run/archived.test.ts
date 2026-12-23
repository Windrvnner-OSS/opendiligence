import { NodeServices } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { Command } from "effect/cli"
import { Commands } from "../../src/commands/commands"
import run from "../../src/commands/handlers/run"
import { tmpdir } from "../fixture/tmpdir"

// Without a terminal, the run would read the test process's own stdin.
const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY")

afterEach(() => {
  mock.restore()
  process.exitCode = 0
  Object.defineProperty(process.stdin, "isTTY", stdin ?? { value: undefined, configurable: true, writable: true })
})

// Runs in this process: only the order of the requests matters, and a CLI process took over 20 seconds to load on a busy
// Windows runner. `process.test.ts` covers `run` in a real process.
test("run --archived archives the new session before subscribing to its prompt", async () => {
  await using root = await tmpdir()
  const requests: { method: string; path: string; body?: unknown }[] = []
  const directory = process.cwd()
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = await request.text()
      requests.push({ method: request.method, path: url.pathname, body: text ? JSON.parse(text) : undefined })
      if (url.pathname === "/api/info")
        return Response.json({ version: "test", pid: 0, urls: [], paths: { tmp: directory } })
      if (request.method === "GET" && url.pathname === "/api/location") return Response.json(location)
      if (request.method === "POST" && url.pathname === "/api/session")
        return Response.json({
          data: {
            id: "ses_archived",
            projectID: "project",
            location: { directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
          },
        })
      if (request.method === "PATCH" && url.pathname === "/api/session/ses_archived")
        return new Response(null, { status: 204 })
      // Fail the event stream so the run stops before admitting its prompt.
      return new Response(null, { status: 503 })
    },
  })
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
  const output: string[] = []
  const write = (chunk: string | Uint8Array) => {
    output.push(String(chunk))
    return true
  }
  spyOn(process.stdout, "write").mockImplementation(write)
  spyOn(process.stderr, "write").mockImplementation(write)

  await Effect.runPromise(
    Command.runWith(Commands.commands.run.spec.pipe(Command.withHandler(run)), { version: "test" })([
      "--server",
      server.url.toString(),
      "--archived",
      "--format",
      "json",
      "review this diff",
    ]).pipe(
      Effect.scoped,
      Effect.provide(Global.layerWith({ config: root.path, state: root.path })),
      Effect.provide(NodeServices.layer),
    ),
  )

  const update = requests.findIndex((item) => item.method === "PATCH")
  const subscribe = requests.findIndex((item) => item.path === "/api/event")
  expect({ update: requests[update], output }).toMatchObject({
    update: { path: "/api/session/ses_archived", body: { archived: true } },
  })
  expect(subscribe).toBeGreaterThan(update)
  expect(requests.some((item) => item.path.endsWith("/prompt"))).toBe(false)
})
