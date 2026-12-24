import { afterAll, beforeAll, expect, test } from "bun:test"
import { once } from "node:events"
import net from "node:net"
import { SocksRelay } from "../src/socks-relay"
import { failure } from "../../core/test/lib/failure"

// SOCKS 5. It hands each connection to the test, which decides when to answer.
const requests: net.Socket[] = []
const socks = net.createServer((socket) =>
  socket
    .on("error", () => {})
    .once("data", () => {
      socket.once("data", () => (requests.push(socket), socks.emit("request"))).write(Buffer.from([5, 0]))
    }),
)
const opened = Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
const relay = SocksRelay.make()
let via: Awaited<ReturnType<typeof relay>>
const environment = Object.entries(process.env).filter(([name]) => /_PROXY$/i.test(name))
beforeAll(async () => {
  for (const [name] of environment) delete process.env[name]
  await once(socks.listen(0, "127.0.0.1"), "listening")
  const listening = socks.address()
  via = await relay(`socks5://127.0.0.1:${listening && typeof listening === "object" ? listening.port : 0}`)
})
afterAll(() => {
  Object.assign(process.env, Object.fromEntries(environment))
  socks.close()
})

/** What another program on this computer gets from the relay. */
const stranger = async (headers = "") => {
  const socket = net.connect(Number(new URL(via.url).port), "127.0.0.1")
  const received: Buffer[] = []
  socket.on("data", (data) => received.push(data)).write(`CONNECT api.example.test:443 HTTP/1.1\r\n${headers}\r\n`)
  await once(socket, "close")
  return Buffer.concat(received).toString()
}

test("serves only this program", async () => {
  requests.length = 0
  expect(await stranger()).toBe("")
  expect(await stranger("Proxy-Authorization: Basic cmVsYXk6Z3Vlc3M=\r\n")).toBe("")
  expect(requests).toHaveLength(0)
})

test("goes on when a request is stopped while the proxy still connects", async () => {
  requests.length = 0
  const stop = new AbortController()
  const asked = once(socks, "request")
  const request = failure(fetch("https://api.example.test/", { proxy: via, signal: stop.signal }))
  await asked
  stop.abort()
  expect(await request).toMatchObject({ name: "AbortError" })
  // By the time the relay has turned this one away, it has seen the other one close.
  await stranger()
  const [stopped] = requests
  const closed = once(stopped, "close")
  stopped.write(opened)
  await closed

  const again = once(socks, "request")
  const next = failure(fetch("https://api.example.test/", { proxy: via }))
  await again
  const hello = once(requests[1], "data")
  requests[1].write(opened)
  expect((await hello)[0][0]).toBe(22)
  requests[1].destroy()
  await next
})
