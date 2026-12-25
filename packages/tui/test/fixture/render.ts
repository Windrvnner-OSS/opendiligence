import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { turn, until } from "./turn"

export type TestSetup = ReturnType<typeof withWaits>

const create = async (...args: Parameters<typeof createTestRenderer>) => withWaits(await createTestRenderer(...args))
const render = async (...args: Parameters<typeof testRender>) => withWaits(await testRender(...args))

export { create as createTestRenderer, render as testRender }

// OpenTUI's own waits give up after 20 frames, or at once when no frame is scheduled. Server replies, highlighting and
// timers aren't tied to frames, so on a loaded runner they can come later than that. These wait until the condition
// holds; the test's own limit ends one that never does, and the error then shows the last frame.
export function withWaits(setup: TestRendererSetup) {
  const renderer = setup.renderer
  const next = () =>
    new Promise<void>((resolve) => {
      const state = renderer.getSchedulerState()
      if (!state.isRunning && !state.isRendering && !state.hasScheduledRender) return setImmediate(resolve)
      const probe = (globalThis as any).probeBeat?.waits as Map<object, any> | undefined
      const token = {}
      probe?.set(
        token,
        () =>
          `next(from ${JSON.stringify(state)} now ${JSON.stringify(renderer.getSchedulerState())} destroyed=${renderer.isDestroyed})`,
      )
      const done = () => {
        probe?.delete(token)
        renderer.off("frame", done)
        renderer.off("destroy", done)
        resolve()
      }
      renderer.on("frame", done)
      renderer.on("destroy", done)
      if (!state.isRunning) void renderer.idle().then(done)
    })
  // As in OpenTUI's waits, what the last key or click queued runs before each check.
  const wait = (check: () => boolean | Promise<boolean>) =>
    until(() => turn().then(check), {
      next,
      describe: () =>
        renderer.isDestroyed ? " The renderer is destroyed." : ` Last frame:\n${setup.captureCharFrame()}`,
    })

  return {
    ...setup,
    waitFor: wait,
    waitForFrame: async (predicate: (frame: string) => boolean | Promise<boolean>) => {
      const last = { frame: "" }
      await wait(() => {
        if (renderer.isDestroyed) throw new Error("The renderer was destroyed while the test waited for a frame.")
        if (renderer.getSchedulerState().isRendering) return false
        last.frame = setup.captureCharFrame()
        return predicate(last.frame)
      })
      return last.frame
    },
  }
}
