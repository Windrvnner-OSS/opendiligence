import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { ProviderRefresh } from "@opencode/core/plugin/provider/refresh"
import { TestClock } from "effect/testing"
import { testEffect } from "../lib/effect"
import { drain } from "../lib/clock"

const it = testEffect(AppNodeBuilder.build(Bus.node))

it.effect("asks again after a minute when a list failed to load, and then every ten minutes", () =>
  Effect.gen(function* () {
    let loads = 0
    let down = true
    const connection = { type: "env" as const, name: "TEST_KEY" }
    const list = yield* ProviderRefresh.start({
      integrationID: "test",
      initial: "none",
      active: Effect.succeed(connection),
      reload: Effect.void,
      load: () =>
        Effect.sync(() => {
          loads++
          return {
            connection,
            value: down ? "saved" : "current",
            failure: down ? { message: "Out.", retry: true } : undefined,
          }
        }),
    })
    yield* drain
    expect(loads).toBe(1)
    expect(list.current).toBe("saved")
    down = false
    yield* TestClock.adjust("1 minute")
    yield* drain
    expect(loads).toBe(2)
    expect(list.current).toBe("current")
    yield* TestClock.adjust("9 minutes")
    yield* drain
    expect(loads).toBe(2)
    yield* TestClock.adjust("1 minute")
    yield* drain
    expect(loads).toBe(3)
  }),
)
