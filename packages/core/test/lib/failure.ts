/**
 * The error a promise is expected to fail with. Use it instead of `expect(promise).rejects`, which blocks the thread in
 * Bun until the promise settles. If the promise needs a callback that was queued beside the test's own, both wait
 * forever, and the test's time limit can't end it.
 */
export const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => Promise.reject(new Error("Expected the promise to fail")),
    (error) => error,
  )
