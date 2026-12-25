import { expect, test } from "bun:test"
import { createTestRenderer } from "./fixture/render"
import { endWaits } from "./fixture/turn"

test.each(["flush", "waitForVisualIdle", "waitForFrame"] as const)(
  "%s that never returns fails with the renderer's state when the test ends",
  async (name) => {
    const setup = await createTestRenderer({ width: 20, height: 3 })
    try {
      setup.renderer.start()
      const wait = name === "waitForFrame" ? setup.waitForFrame(() => false) : setup[name]()
      // No frame follows the one that the wait counts on.
      setup.renderer.pause()
      endWaits()
      await expect(wait).rejects.toThrow(/Still waiting when the test ended\. Renderer: .*"control":"explicit_paused"/)
    } finally {
      setup.renderer.destroy()
    }
  },
)
