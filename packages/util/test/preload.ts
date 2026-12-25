import "./probe-heartbeat.js"
import { mock } from "bun:test"

// Until 1.5.0, Bun blocks the thread in `expect(promise).rejects` and `.resolves` until the promise settles. If that
// takes a callback queued beside the test's own, the suite hangs and even the test's timeout can't end it. This waits
// for the promise first, so Bun's own matcher always gets a settled one. Delete it when the repository uses Bun 1.5.0.
type Matchers = Record<string, (...args: unknown[]) => unknown> & { readonly not: Matchers }

const bun = await import("bun:test")

function settled(promise: Promise<unknown>, matchers: () => Matchers): Matchers {
  return new Proxy({} as Matchers, {
    get: (_, name: string) =>
      name === "not"
        ? settled(promise, () => matchers().not)
        : async (...args: unknown[]) => {
            await Promise.allSettled([promise])
            return matchers()[name]!(...args)
          },
  })
}

const expect = new Proxy(bun.expect, {
  // `expect.not` only works when read from Bun's own function.
  get: (target, name: string) => (target as unknown as Record<string, unknown>)[name],
  apply(target, _, args: [actual?: unknown, message?: string]) {
    const promise = args[0]
    if (!(promise instanceof Promise)) return target(...args)
    return new Proxy(target(...args) as unknown as Matchers, {
      get(matchers, name: string) {
        if (name === "rejects" || name === "resolves")
          return settled(promise, () => matchers[name] as unknown as Matchers)
        const value: unknown = matchers[name]
        return typeof value === "function" ? value.bind(matchers) : value
      },
    })
  },
})

mock.module("bun:test", () => ({ ...bun, expect }))
