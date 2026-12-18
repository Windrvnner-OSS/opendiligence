import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("sheet discovery reports the workbook component is unavailable in a regular server install", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const path = "/api/experimental/project/example/workbook/sheets"
    const reply = yield* Effect.promise(() => handler(new Request(`http://opencode.local${path}?file=Requests.xlsx`)))
    expect(reply.status).toBe(503)
    expect(yield* Effect.promise(() => reply.json())).toMatchObject({
      _tag: "ServiceUnavailableError",
      service: "workbook",
    })
    const missing = yield* Effect.promise(() => handler(new Request(`http://opencode.local${path}`)))
    expect(missing.status).toBe(400)
  }).pipe(Effect.scoped),
)
