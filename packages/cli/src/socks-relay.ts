export * as SocksRelay from "./socks-relay"

import { randomBytes } from "node:crypto"
import { lookup } from "node:dns/promises"
import { createServer, type Socket } from "node:net"
import { pipeline } from "node:stream"
import { ProxyLogin } from "@opencode/server/installation"
import { SocksClient } from "socks"

/**
 * Bun's `fetch` can't use a SOCKS proxy, but it can use an HTTP one. This is an HTTP proxy, on this computer only, that
 * opens each connection through the SOCKS proxy. Requests stay encrypted on the way through.
 */
export function make() {
  const relays = new Map<string, Promise<string>>()
  // Every program on this computer can reach the relay, but only this one may use the SOCKS proxy and its sign-in.
  const password = "Basic " + randomBytes(32).toString("base64")
  return async (proxy: string) => {
    const relay = relays.get(proxy) ?? start(new URL(proxy), password)
    relays.set(proxy, relay)
    return { url: await relay, headers: { "Proxy-Authorization": password } }
  }
}

async function start(proxy: URL, password: string) {
  const server = createServer((client) =>
    client
      .on("error", () => client.destroy())
      .once("data", (head) => void serve(proxy, password, client, head.toString()).catch(() => client.destroy())),
  )
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  server.unref()
  const listening = server.address()
  return `http://127.0.0.1:${listening && typeof listening === "object" ? listening.port : 0}`
}

async function serve(proxy: URL, password: string, client: Socket, head: string) {
  if (head.match(/^Proxy-Authorization: (.+)\r$/im)?.[1] !== password) return client.destroy()
  const [, host, port] = head.match(/^CONNECT (\S+):(\d+) /) ?? []
  const opened = host ? await open(proxy, plain(host), Number(port)) : 400
  // SOCKS 5 has one kind of sign-in with a name and password.
  const asks = opened === 407 ? "Proxy-Authenticate: Basic\r\n" : ""
  if (typeof opened === "number") return client.end(`HTTP/1.1 ${opened} No connection\r\n${asks}\r\n`)
  // The request was stopped, or ran out of time, while the proxy still connected.
  if (client.destroyed) return opened.destroy()
  client.write("HTTP/1.1 200 Connection established\r\n\r\n")
  pipeline(client, opened, client, () => {})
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
