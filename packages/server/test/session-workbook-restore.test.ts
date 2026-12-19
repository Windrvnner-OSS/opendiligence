import { expect } from "bun:test"
import { Session } from "@opencode/schema/session"
import { Effect, Schema } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("workbook restore accepts only an opaque save ID and refuses unavailable recovery", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (path: string, method: string, payload: object) =>
      Effect.promise(() =>
        handler(
          new Request(`http://opencode.local${path}`, {
            method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        ),
      )
    const created = yield* request("/api/session", "POST", {})
    expect(created.status).toBe(200)
    const { data } = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.toEncoded(Session.Info) }))(
      yield* Effect.promise(() => created.json()),
    )
    const restore = `/api/experimental/session/${data.id}/workbook/restore`
    expect((yield* request(restore, "POST", { saveID: "Working.xlsx" })).status).toBe(400)
    const saveID = crypto.randomUUID()
    expect((yield* request(`/api/session/${data.id}/workbook/restore`, "POST", { saveID })).status).toBe(404)
    const refused = yield* request(restore, "POST", { saveID })
    expect(refused.status).toBe(200)
    expect(yield* Effect.promise(() => refused.json())).toEqual({ status: "unavailable" })
    expect((yield* request(`/api/session/${data.id}`, "PATCH", { archived: true })).status).toBe(204)
    const archived = yield* request(restore, "POST", { saveID })
    expect(archived.status).toBe(200)
    expect(yield* Effect.promise(() => archived.json())).toEqual({ status: "stale" })
  }).pipe(Effect.scoped),
)
