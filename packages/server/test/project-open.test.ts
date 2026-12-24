import { expect, test } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { installation, runInstalled } from "../../core/test/fixture/installed"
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

test("a desktop install joins a deal's addresses", async () => {
  await using app = await installation()
  await runInstalled(app.file, ["./test/fixture/project-open.ts"], {
    cwd: path.join(import.meta.dir, ".."),
    env: { ...process.env, OPENCODE_CLIENT: undefined },
  })
}, 30_000)
