// Waits for state the test can read but not await. It checks again after each full turn of the event loop
// (`setImmediate`, which stays real under `jest.useFakeTimers()`), with no wall-clock deadline that a loaded runner
// can miss. A condition that never holds hangs until the test timeout, which names the test.
export const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

const stuck = Symbol()
const waits = new Set<{ ended: boolean; readonly end: (value: typeof stuck) => void }>()

export function until(
  check: () => boolean | Promise<boolean>,
  options: { readonly next?: () => Promise<void>; readonly describe?: () => string } = {},
) {
  return endable(async (wait) => {
    while (!wait.ended && !(await check())) await (options.next ?? turn)()
  }, options.describe)
}

/** Runs a wait that `endWaits` can fail, even when something it awaits never returns. */
export async function endable<A>(run: (wait: { readonly ended: boolean }) => Promise<A>, describe?: () => string) {
  const ended = Promise.withResolvers<typeof stuck>()
  const wait = { ended: false, end: ended.resolve }
  waits.add(wait)
  try {
    const result = await Promise.race([ended.promise, run(wait)])
    // Thrown here and not in `endWaits`, so the stack shows the line that waited.
    if (result === stuck) throw new Error(`Still waiting when the test ended.${describe?.() ?? ""}`)
    return result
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
    wait.end(stuck)
  })
}
