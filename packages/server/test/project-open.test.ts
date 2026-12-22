import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("a regular server install opens every folder at its own address", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const open = (body: object) =>
      Effect.promise(() =>
        handler(
          new Request("http://opencode.local/api/experimental/project/open", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      )
    const reply = yield* open({ directory: "/deals/atlas" })
    expect(reply.status).toBe(200)
    expect(yield* Effect.promise(() => reply.json())).toEqual({
      directory: "/deals/atlas",
      status: "unchanged",
      previous: [],
    })
    expect((yield* open({})).status).toBe(400)
  }).pipe(Effect.scoped),
)

test.each(["deal_changes,same_deal", "deal_changes"])(
  "a desktop install joins a deal's addresses with %s",
  async (flags) => {
    await using dir = await tmpdir()
    const installation = path.join(dir.path, "installation.json")
    const id = crypto.randomUUID()
    await Bun.write(installation, JSON.stringify({ id, state: "setup" }))
    // The backend creates the installation's profile folder before the service starts.
    await mkdir(path.join(dir.path, id))
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--preload",
        "../core/test/diligence/preload.ts",
        "--timeout",
        "25000",
        "./test/fixture/project-open.ts",
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          OPENCODE_CLIENT: undefined,
          OPENCODE_FLAGS: flags,
          OPENDILIGENCE_INSTALLATION: installation,
        },
        stderr: "pipe",
      },
    )
    const output = await new Response(child.stderr).text()
    expect(await child.exited, output).toBe(0)
  },
  30000,
)
