import { expect, test } from "bun:test"
import { utimes } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { RELEASES, newer, watch } from "../src/version-notice"
import { it } from "../../core/test/lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const release = (tag_name: string, draft = false) => ({ tag_name, draft, prerelease: true })

test("finds the newest beta by its number, not by its place in the list", () => {
  const releases = [release("v0.1.9-beta"), release("v0.1.10-beta"), release("v0.2.0-beta", true), release("v0.1.2-beta")]
  expect(newer("0.1.3", releases)).toBe("0.1.10")
  expect(newer("0.1.10", releases)).toBeUndefined()
  expect(newer("0.1.3", [release("v0.1.3-beta"), release("nightly"), release("v9.9.9 <script>")])).toBeUndefined()
  expect(newer("0.1.3", { message: "API rate limit exceeded" })).toBeUndefined()
})

it.effect("asks once a day, sends nothing about the user, and stays silent when it fails", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const requests: [string, RequestInit][] = []
    const notices: string[] = []
    const answers = [
      () => Promise.reject(new Error("offline")),
      () => Promise.resolve(Response.json([release("v0.1.4-beta")])),
      () => Promise.resolve(new Response("no", { status: 403 })),
    ]
    yield* watch({
      profile: dir.path,
      version: "2.5.1-od.0.1.3.g1234567",
      notify: (version) => Effect.sync(() => notices.push(version)),
      fetch: (url, init) => {
        requests.push([url, init])
        return answers[requests.length - 1]()
      },
    }).pipe(Effect.forkScoped({ startImmediately: true }))
    const settle = TestClock.withLive(Effect.sleep("50 millis"))
    yield* TestClock.adjust("29 seconds")
    yield* settle
    expect(requests).toHaveLength(0)
    yield* TestClock.adjust("1 second")
    yield* settle
    expect(notices).toEqual([])
    yield* TestClock.adjust("1 hour")
    yield* settle
    expect(notices).toEqual(["0.1.4"])
    yield* TestClock.adjust("1 hour")
    yield* settle
    expect(requests).toHaveLength(2)
    yield* Effect.promise(() => utimes(path.join(dir.path, "version-notice"), 0, 0))
    yield* TestClock.adjust("1 hour")
    yield* settle
    expect(requests).toHaveLength(3)
    expect(notices).toHaveLength(1)
    for (const [url, init] of requests) {
      expect(url).toBe(RELEASES)
      expect(init.headers).toEqual({ accept: "application/vnd.github+json", "user-agent": "OpenDiligence" })
      expect(init.body).toBeUndefined()
    }
  }),
)
