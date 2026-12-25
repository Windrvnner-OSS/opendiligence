import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { endable, turn, until } from "./turn"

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
      const done = () => {
        renderer.off("frame", done)
        renderer.off("destroy", done)
        resolve()
      }
      renderer.on("frame", done)
      renderer.on("destroy", done)
      if (!state.isRunning) void renderer.idle().then(done)
    })
  const describe = () =>
    renderer.isDestroyed
      ? " The renderer is destroyed."
      : ` ${rendererState(renderer)} Last frame:\n${setup.captureCharFrame()}`
  // As in OpenTUI's waits, what the last key or click queued runs before each check.
  const wait = (check: () => boolean | Promise<boolean>) => until(() => turn().then(check), { next, describe })

  return {
    ...setup,
    // OpenTUI's own, which sometimes never return on Windows (#503).
    flush: (...args: Parameters<typeof setup.flush>) => endable(() => setup.flush(...args), describe),
    waitForVisualIdle: (...args: Parameters<typeof setup.waitForVisualIdle>) =>
      endable(() => setup.waitForVisualIdle(...args), describe),
    renderOnce: () => endable(() => setup.renderOnce(), describe),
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

// What could still bring the next frame, from OpenTUI's private fields.
function rendererState(renderer: TestRendererSetup["renderer"]) {
  const session = renderer["nativeSession"]
  return `Renderer: ${JSON.stringify({
    ...renderer.getSchedulerState(),
    control: renderer.controlState,
    live: renderer.liveRequestCount,
    frame: renderer.frameId,
    pending: Object.entries({
      frameTimer: renderer["renderTimeout"],
      queuedFrame: renderer["cancelReadyFrame"],
      frameAfterOutput: renderer["outputIdleRenderScheduled"],
      frameRequest: renderer["immediateRerenderRequested"],
      terminalTransition: renderer["nativeTerminalTransition"],
      resize: renderer["nativeResizeWait"],
      sessionTurn: session["scheduled"],
      output: session["output"],
      outputDrain: session["blocked"],
      outputIdle: session["idleWait"],
      presentation: session["presentationWait"],
    }).flatMap(([name, value]) => (value ? [name] : [])),
  })}`
}
