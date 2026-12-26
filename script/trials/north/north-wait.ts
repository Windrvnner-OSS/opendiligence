// A stand-in for North that answers after 6.5 minutes. Two requests, made the way send.ts makes them.
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch() {
    await Bun.sleep(390_000)
    return Response.json({ answer: "arrived" })
  },
})
const ask = async (name: string, init: BunFetchRequestInit) => {
  const start = Date.now()
  const seconds = () => Math.round((Date.now() - start) / 1000) + "s"
  const request = new Request(`http://127.0.0.1:${server.port}/v1/chat`, { method: "POST", body: "{}" })
  await fetch(request, { redirect: "error", signal: AbortSignal.any([new AbortController().signal, request.signal]), ...init })
    .then(async (response) => console.log(`${name}: ${response.status} ${await response.text()} after ${seconds()}`))
    .catch((error) => console.log(`${name}: CUT OFF after ${seconds()} (${error.name}: ${error.message})`))
}
await Promise.all([ask("current version", {}), ask("with the fix", { timeout: false })])
await server.stop(true)
