export * as SocksRelay from "./socks-relay"

import { lookup } from "node:dns/promises"
import { createServer } from "node:net"
import { pipeline } from "node:stream"
import { ProxyLogin } from "@opencode/server/installation"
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
  const server = createServer((client) =>
    client
      .on("error", () => client.destroy())
      .once("data", async (head) => {
        const [, host, port] = head.toString().match(/^CONNECT (\S+):(\d+) /) ?? []
        const opened = host ? await open(proxy, plain(host), Number(port)) : 400
        // SOCKS 5 has one kind of sign-in with a name and password.
        const asks = opened === 407 ? "Proxy-Authenticate: Basic\r\n" : ""
        if (typeof opened === "number") return client.end(`HTTP/1.1 ${opened} No connection\r\n${asks}\r\n`)
        client.write("HTTP/1.1 200 Connection established\r\n\r\n")
        pipeline(client, opened, client, () => {})
      }),
  )
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  server.unref()
  const listening = server.address()
  return `http://127.0.0.1:${listening && typeof listening === "object" ? listening.port : 0}`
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
  const login = type === 5 ? ProxyLogin.get(`${proxy.protocol}//${proxy.host}`) : undefined
  return SocksClient.createConnection({
    command: "connect",
    proxy: {
      host: plain(proxy.hostname),
      port: Number(proxy.port) || 1080,
      type,
      userId: login?.username,
      password: login?.password,
    },
    destination: { host: target, port },
  }).then(
    (opened) => opened.socket,
    (error: Error) => (/authentication/i.test(error.message) ? 407 : /rejected/.test(error.message) ? 502 : 504),
  )
}

const plain = (host: string) => host.replace(/^\[|\]$/g, "")
