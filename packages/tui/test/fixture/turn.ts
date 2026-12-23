// Waits for state the test can read but not await. It checks again after each full turn of the event loop
// (`setImmediate`, which stays real under `jest.useFakeTimers()`), with no wall-clock deadline that a loaded runner
// can miss. A condition that never holds hangs until the test timeout, which names the test.
export const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

const waits = new Set<{ ended: boolean }>()

export async function until(
  check: () => boolean | Promise<boolean>,
  options: { readonly next?: () => Promise<void>; readonly describe?: () => string } = {},
) {
  const wait = { ended: false }
  waits.add(wait)
  try {
    while (!(await check())) {
      await (options.next ?? turn)()
      if (wait.ended) throw new Error(`Still waiting when the test ended.${options.describe?.() ?? ""}`)
    }
  } finally {
    waits.delete(wait)
  }
}

/**
 * Fails the waits that a test left behind when it timed out. Bun doesn't stop the body of such a test, so without this
 * its app would stay open beside the next tests. The error shows which wait it was.
 */
export function endWaits() {
  waits.forEach((wait) => {
    wait.ended = true
  })
}
