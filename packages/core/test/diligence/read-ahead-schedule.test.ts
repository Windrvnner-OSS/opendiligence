import { expect } from "bun:test"
import { ReadAhead } from "@opencode/core/diligence/read-ahead"
import { Effect, Option, Queue } from "effect"
import { TestClock } from "effect/testing"
import { it } from "../lib/effect"

it.effect("hourly refresh skips idle time and schedules after use", () =>
  Effect.gen(function* () {
    const wake = yield* Queue.sliding<void>(1)
    const activity = { used: false, running: false, wake }
    yield* ReadAhead.hourly(Effect.succeed(0), activity).pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("1 hour")
    expect(Option.isNone(yield* Queue.poll(wake))).toBe(true)
    activity.used = true
    yield* TestClock.adjust("1 hour")
    expect(Option.isSome(yield* Queue.poll(wake))).toBe(true)
    expect(activity.used).toBe(false)
    yield* TestClock.adjust("1 hour")
    expect(Option.isNone(yield* Queue.poll(wake))).toBe(true)
    activity.used = true
    activity.running = true
    yield* TestClock.adjust("1 hour")
    expect(Option.isNone(yield* Queue.poll(wake))).toBe(true)
    activity.running = false
    yield* TestClock.adjust("1 hour")
    expect(Option.isSome(yield* Queue.poll(wake))).toBe(true)
  }),
)
