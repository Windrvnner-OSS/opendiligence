import path from "node:path"
import fs from "node:fs/promises"
import { Effect } from "effect"
import { it } from "../lib/effect"
import { tmpdir } from "../fixture/tmpdir"
import { pdfOf } from "../fixture/pdf"
import { ServerFetch } from "../../../server/src/fetch"

const room = await tmpdir("deal-")
const at = (f: string) => path.join(room.path, f)
it.live("claim 8", () =>
  Effect.gen(function* () {
    yield* Effect.promise(async () => {
      await Bun.write(at("VDR/Fees.txt"), "one\ntwo\nthree\n")
      await Bun.write(at("VDR/Terms.pdf"), pdfOf(3))
      await fs.copyFile(process.env.MODEL_XLSX!, at("VDR/Model.xlsx"))
    })
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (p: string, method = "GET", body?: unknown) =>
      Effect.promise(async () => {
        const r = await handler(
          new Request(`http://opencode.local${p}`, {
            method,
            headers: { "content-type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
          }),
        )
        const text = await r.text()
        if (!r.ok) console.log(method, p, r.status, text)
        return text ? JSON.parse(text) : undefined
      })
    const session = (yield* request("/api/session", "POST", { location: { directory: room.path } })).data
    yield* request(`/api/project/${session.projectID}`, "PATCH", { selection: { folders: ["VDR"], files: [] } })
    const second = (yield* request("/api/session", "POST", { location: { directory: room.path } })).data
    const cite = (label: string, file: string, location: string) =>
      request(
        `/api/experimental/session/${second.id}/citation?file=${encodeURIComponent(file)}&location=${encodeURIComponent(location)}`,
      ).pipe(
        Effect.tap((r) =>
          Effect.sync(() =>
            console.log(
              `${label.padEnd(44)} ${file} ${location.padEnd(16)} => ${JSON.stringify({ ...r, directory: undefined, version: undefined })}`,
            ),
          ),
        ),
      )
    const all = (label: string) =>
      Effect.gen(function* () {
        yield* cite(label, "VDR/Fees.txt", "L2")
        yield* cite(label, "VDR/Terms.pdf", "Page 2")
        yield* cite(label, "VDR/Model.xlsx", "Cash Flow!B2")
      })
    console.log("engine:", process.env.OPENDILIGENCE_OFFICE_ENGINE ?? "(unset)")
    // Unreadable first: once read, a workbook's extraction is kept in memory.
    const mode = (m: number) =>
      Effect.promise(() => Promise.all(["Fees.txt", "Terms.pdf", "Model.xlsx"].map((f) => fs.chmod(at("VDR/" + f), m))))
    yield* mode(0)
    const denied = yield* Effect.tryPromise(() => fs.readFile(at("VDR/Fees.txt"))).pipe(Effect.result)
    console.log("can this process read the files?", denied._tag)
    yield* all("there, but can't be read")
    yield* mode(0o644)
    yield* all("fine")
    yield* cite("cited place gone", "VDR/Fees.txt", "L99")
    yield* cite("cited place gone", "VDR/Terms.pdf", "Page 9")
    yield* cite("cited place gone", "VDR/Model.xlsx", "Cash Flow!Z99")
    yield* Effect.promise(() => fs.rename(at("VDR"), at("away")))
    yield* all("file gone / drive offline")
  }).pipe(Effect.scoped),
)
