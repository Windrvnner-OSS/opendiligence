import { expect } from "bun:test"
import { Session } from "@opencode/schema/session"
import { Effect, Schema } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("session citations require a file, a real chat and a locked desktop installation", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (path: string, init?: RequestInit) =>
      Effect.promise(() => handler(new Request(`http://opencode.local${path}`, init)))
    const created = yield* request("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    const { data } = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.toEncoded(Session.Info) }))(
      yield* Effect.promise(() => created.json()),
    )
    const check = `/api/experimental/session/${data.id}/citation`
    expect((yield* request(check)).status).toBe(400)
    expect((yield* request(`/api/experimental/session/${Session.ID.create()}/citation?file=report.pdf`)).status).toBe(
      404,
    )
    const result = yield* request(check + "?file=report.pdf&location=Page%202")
    expect(result.status).toBe(200)
    expect(yield* Effect.promise(() => result.json())).toEqual({ status: "unavailable" })
  }).pipe(Effect.scoped),
)
