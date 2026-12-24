/**
 * A free loopback port for a server the test starts later, possibly more than once.
 *
 * A port from `port: 0` is up for grabs again as soon as its server stops: any test running alongside, or another case
 * of the same file, can be handed it. This one lies below the ports systems hand out (from 32768 on Linux, 49152 on
 * macOS and Windows) and the CLI's own Windows ports (from 0x7000). The port above it stays bound until the test
 * process exits, which keeps other callers off the pair, in other test processes too.
 */
export async function availablePort(): Promise<number> {
  const port = 20_000 + 2 * Math.floor(Math.random() * 4_000)
  const reservation = listen(port + 1)
  if (reservation === undefined) return availablePort()
  const server = listen(port)
  await server?.stop(true)
  if (server !== undefined) return port
  await reservation.stop(true)
  return availablePort()
}

function listen(port: number) {
  try {
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() })
    server.unref()
    return server
  } catch {
    return undefined
  }
}
