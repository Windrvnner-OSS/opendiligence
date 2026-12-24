export * as VersionNotice from "./version-notice"

import { stat } from "node:fs/promises"
import path from "node:path"
import { Effect, Option, Schedule, Schema } from "effect"

// The list, because `releases/latest` leaves out pre-releases, and every beta is one.
export const RELEASES = "https://api.github.com/repos/Windrvnner-OSS/opendiligence/releases?per_page=20"
const DAY = 24 * 60 * 60 * 1000
const decode = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ tag_name: Schema.String, draft: Schema.Boolean })),
)

/**
 * Tells the app about a newer release, at most once a day. The request names no user, installation or version. It fails
 * without a word, and an attempt that got no answer is made again an hour later.
 */
export function watch(input: {
  readonly profile: string
  /** The service's version, `2.5.1-od.0.1.3.g1234567`: the app's own stands after `od`. */
  readonly version: string
  readonly notify: (version: string) => Effect.Effect<void>
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>
}) {
  const current = input.version.match(/-od\.(\d+\.\d+\.\d+)\./)?.[1]
  // A development build has no version to compare.
  if (!current) return Effect.void
  const stamp = path.join(input.profile, "version-notice")
  const check = Effect.gen(function* () {
    const last = yield* Effect.promise(() => stat(stamp).catch(() => undefined))
    // A clock that was set back must not stop the notice for longer than a day.
    if (last && Math.abs(Date.now() - last.mtimeMs) < DAY) return
    const response = yield* Effect.tryPromise(() =>
      (input.fetch ?? fetch)(RELEASES, {
        headers: { accept: "application/vnd.github+json", "user-agent": "OpenDiligence" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      }),
    )
    yield* Effect.tryPromise(() => Bun.write(stamp, ""))
    if (!response.ok) return
    const newest = newer(current, yield* Effect.tryPromise(() => response.json()))
    if (newest) yield* input.notify(newest)
  }).pipe(Effect.ignoreCause)
  return check.pipe(Effect.repeat(Schedule.spaced("1 hour")), Effect.delay("30 seconds"), Effect.asVoid)
}

/** The newest version in GitHub's answer that is newer than `current`, without its `-beta`. */
export function newer(current: string, releases: unknown) {
  return Option.getOrElse(decode(releases), () => [])
    .flatMap((release) => (release.draft ? [] : (release.tag_name.match(/^v(\d{1,6}\.\d{1,6}\.\d{1,6})(?:-[\w.]+)?$/)?.[1] ?? [])))
    .filter((version) => Bun.semver.order(version, current) === 1)
    .toSorted(Bun.semver.order)
    .at(-1)
}
