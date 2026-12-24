export * as ProxyScript from "./proxy-script"

import { createSocket } from "node:dgram"
import { lookup } from "node:dns/promises"
import { connect, isIP } from "node:net"
import { networkInterfaces } from "node:os"
// @ts-ignore Bun embeds static file imports when compiling the CLI.
import engine from "quickjs-wasi/quickjs.wasm" with { type: "file" }

/** Picks the proxy for an address, or none to connect directly. */
type Find = (url: URL) => Promise<string | undefined>

// Where automatic detection looks for a script, as browsers do.
const DETECTED = "http://wpad/wpad.dat"

/** Loads the computer's setup script (PAC), and again when the network changes or after an hour. */
export function make(send: typeof fetch) {
  let loaded: { readonly key: string; expires: number; readonly find: Promise<Find | undefined> } | undefined
  return async (settings: { readonly script?: string; readonly detect?: boolean }) => {
    const sources = [settings.detect ? DETECTED : undefined, settings.script].filter((source) => source !== undefined)
    if (!sources.length) return
    const key = JSON.stringify([sources, networkInterfaces()])
    if (loaded?.key === key && loaded.expires > Date.now()) return loaded.find
    const entry = { key, expires: Date.now() + 3_600_000, find: first(send, sources) }
    loaded = entry
    const find = await entry.find
    // A script the computer names should be there, so ask again soon.
    if (!find && settings.script) entry.expires = Date.now() + 30_000
    return find
  }
}

async function first(send: typeof fetch, sources: readonly string[]) {
  for (const source of sources) {
    const find = await load(send, source).catch(() => undefined)
    if (find) return find
  }
}

async function load(send: typeof fetch, source: string): Promise<Find> {
  const response = await send(source, { signal: AbortSignal.timeout(source === DETECTED ? 2_000 : 10_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const { createPacResolver } = await import("pac-resolver")
  const { QuickJS } = await import("quickjs-wasi")
  const own = await ownAddress(new URL(source).hostname)
  let started = Date.now()
  let names = new Map<string, string | null>()
  let missing = new Set<string>()
  const address = (host: string) => {
    if (isIP(host)) return host
    if (!names.has(host)) missing.add(host)
    return names.get(host) ?? null
  }
  const vm = await QuickJS.create({
    wasm: await Bun.file(engine).arrayBuffer(),
    interruptHandler: () => Date.now() - started > 1_000,
  })
  // The library's own versions of these pause the script, which then can't be stopped safely, and find this
  // computer's address by connecting to a Google server.
  const run = createPacResolver(vm, await response.text(), {
    sandbox: {
      alert: () => {},
      dnsResolve: address,
      isResolvable: (host: string) => address(host) !== null,
      isInNet: (host: string, network: string, mask: string) => {
        const found = address(host)
        return found !== null && (bits(found) & bits(mask)) === (bits(network) & bits(mask))
      },
      myIpAddress: () => own,
    },
  })
  return async (url) => {
    const known = new Map<string, string | null>()
    // The script runs to its end each time. If it asked for a name, look that up and run it again.
    for (let round = 0; round < 10; round++) {
      names = known
      missing = new Set()
      started = Date.now()
      // As in browsers, the script sees the server but not the rest of the address, and an error means a direct connection.
      const answer = run(new URL(url.origin)).catch(() => "DIRECT")
      const asked = [...missing]
      if (!asked.length) return pick(await answer)
      await Promise.all(
        asked.map(async (host) =>
          known.set(
            host,
            await lookup(host, { family: 4 }).then(
              (found) => found.address,
              () => null,
            ),
          ),
        ),
      )
    }
  }
}

const bits = (address: string) => address.split(".").reduce((total, part) => (total << 8) | Number(part), 0)

/** This computer's address on the way to `host`. Connecting a UDP socket sends nothing. */
const ownAddress = (host: string) =>
  new Promise<string>((resolve) => {
    const socket = createSocket("udp4")
    const done = (address: string) => {
      socket.close()
      resolve(address)
    }
    socket.once("error", () => done("127.0.0.1"))
    socket.connect(80, host, () => done(socket.address().address))
  })

const schemes = new Map([
  ["proxy", "http"],
  ["http", "http"],
  ["https", "https"],
  ["socks", "socks5"],
  ["socks4", "socks4"],
  ["socks5", "socks5"],
])

/** The first server in a script's answer that can be reached, such as `PROXY a:8080; PROXY b:8080; DIRECT`. */
async function pick(answer: string) {
  const routes = String(answer ?? "DIRECT")
    .split(";")
    .flatMap((entry) => {
      const [kind, server] = entry.trim().split(/\s+/)
      const scheme = schemes.get(kind.toLowerCase())
      return scheme && server ? [`${scheme}://${server}`] : kind.toUpperCase() === "DIRECT" ? [undefined] : []
    })
  // Requests can't use SOCKS, so it counts only when the script offers nothing else.
  const usable = routes.filter((route) => !route?.startsWith("socks"))
  const choices = usable.length ? usable : routes
  for (const route of choices.slice(0, -1)) if (!route || (await answers(new URL(route)))) return route
  return choices.at(-1)
}

const answers = (proxy: URL) =>
  new Promise<boolean>((resolve) => {
    const port = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80)
    const socket = connect({ host: proxy.hostname.replace(/^\[|\]$/g, ""), port, timeout: 3_000 })
    const done = (up: boolean) => {
      socket.destroy()
      resolve(up)
    }
    socket.once("connect", () => done(true))
    socket.once("timeout", () => done(false))
    socket.once("error", () => done(false))
  })
