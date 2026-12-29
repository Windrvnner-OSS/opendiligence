export * as SocksRelay from "./socks-relay"

import { lookup } from "node:dns/promises"
import { createServer } from "node:http"
import { pipeline } from "node:stream"
import { SocksClient } from "socks"

/**
 * Bun's `fetch` can't use a SOCKS proxy, but it can use an HTTP one. This is an HTTP proxy, on this computer only, that
 * opens each connection through the SOCKS proxy. Requests stay encrypted on the way through.
 */
export function make() {
  const relays = new Map<string, Promise<string>>()
  return (proxy: string) => {
    const relay = relays.get(proxy) ?? start(new URL(proxy))
    relays.set(proxy, relay)
    return relay
  }
}

async function start(proxy: URL) {
  const credentials = `local:${crypto.randomUUID()}`
  const authorization = `Basic ${Buffer.from(credentials).toString("base64")}`
  const server = createServer((_, response) => response.writeHead(400).end())
  server.on("connect", async (request, client, head) => {
    client.on("error", () => client.destroy())
    if (request.headers["proxy-authorization"] !== authorization)
      return client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
    const [, host, port] = request.url?.match(/^(\S+):(\d+)$/) ?? []
    const opened = host ? await open(proxy, plain(host), Number(port)) : 400
    // The caller can stop or time out while the SOCKS handshake is outstanding.
    if (client.destroyed || client.readableEnded || !client.writable) {
      if (typeof opened !== "number") opened.destroy()
      return
    }
    if (typeof opened === "number") return client.end(`HTTP/1.1 ${opened} No connection\r\n\r\n`)
    client.write("HTTP/1.1 200 Connection established\r\n\r\n")
    if (head.length) opened.write(head)
    pipeline(client, opened, client, () => {})
  })
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  server.unref()
  const listening = server.address()
  return `http://${credentials}@127.0.0.1:${listening && typeof listening === "object" ? listening.port : 0}`
}

/** The connection, or the HTTP status that says why there is none. */
async function open(proxy: URL, host: string, port: number) {
  const type = proxy.protocol === "socks4:" ? 4 : 5
  // SOCKS 4 takes only an address. With SOCKS 5, the proxy looks the name up.
  const target =
    type === 5
      ? host
      : await lookup(host, { family: 4 }).then(
          (found) => found.address,
          () => undefined,
        )
  if (!target) return 502
  return SocksClient.createConnection({
    command: "connect",
    proxy: { host: plain(proxy.hostname), port: Number(proxy.port) || 1080, type },
    destination: { host: target, port },
  }).then(
    (opened) => opened.socket,
    (error: Error) => (/authentication/i.test(error.message) ? 407 : /rejected/.test(error.message) ? 502 : 504),
  )
}

const plain = (host: string) => host.replace(/^\[|\]$/g, "")
