import { type EnsureTiming, withEnsureTiming } from "../../src/service-timing"

const timing: Partial<EnsureTiming> = {
  pollInterval: 20,
  requestTimeout: 100,
  // Spawn delays keep the product's values. Most fixture modes take no lock, so a second process, started because the
  // first was slow, would overwrite its registration. Tests about contention pass their own spawnDelay.
  stopPollInterval: 5,
  stopPollAttempts: 30,
}

export function accelerate<A extends object, B>(fn: (options?: A) => B) {
  return (options: A, overrides?: Partial<EnsureTiming>) =>
    fn(withEnsureTiming(options, overrides === undefined ? timing : { ...timing, ...overrides }))
}

export async function waitForExit(pid: number) {
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await Bun.sleep(5)
  }
  throw new Error(`Timed out waiting for process ${pid}`)
}
