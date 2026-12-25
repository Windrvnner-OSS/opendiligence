export * as SystemProxy from "./system-proxy"

import { dlopen } from "bun:ffi"
import { once } from "node:events"
import { existsSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import { BlockList, isIP } from "node:net"
import { Installation, ProxyLogin } from "@opencode/server/installation"
import { ProxyScript } from "./proxy-script"
import { SocksRelay } from "./socks-relay"
import { WindowsSignIn } from "./windows-sign-in"

/** The proxy this computer is set to use, as its own network settings give it. */
export interface Settings {
  readonly http?: string
  readonly https?: string
  /** For HTTPS without its own proxy. */
  readonly socks?: string
  /** Hosts that skip the proxy: names and addresses with `*`, subnets, or `<local>` for names without a dot. */
  readonly bypass: readonly string[]
  /** The address of a setup script (PAC), which picks the proxy for each request. */
  readonly script?: string
  /** Look for a setup script on the network. */
  readonly detect?: boolean
  /** Some of the settings couldn't be read. */
  readonly unread?: boolean
}

/** Sends each request the way the computer's settings say at that moment: a laptop changes networks while this runs. */
export function wrap(
  send: typeof fetch,
  read: () => Promise<Settings>,
  windows: WindowsSignIn.Start | false = process.platform === "win32" && WindowsSignIn.start,
) {
  const script = ProxyScript.make(send)
  const relay = SocksRelay.make()
  let logged: string | undefined
  // The kinds of sign-in that a proxy asks for, by proxy and server: some let a few servers through without one.
  const offers = new Map<string, Promise<string>>()
  // Repeated tries can lock a company account, so a refused Windows sign-in isn't sent again.
  const refused = new Set<string>()
  const offered = (proxy: string, url: URL) => {
    if (!windows || url.protocol !== "https:" || !proxy.startsWith("http") || refused.has(origin(proxy))) return ""
    const key = `${origin(proxy)} ${url.host}`
    const offer =
      offers.get(key) ??
      knock({ url: proxy }, url).then((answer) =>
        answer.statusCode === 407 ? String(answer.headers["proxy-authenticate"] ?? "") : "",
      )
    offers.set(key, offer)
    return offer.catch(() => {
      offers.delete(key)
      return ""
    })
  }
  const through = async (proxy: string, login?: Login, scheme?: string) => {
    if (proxy.startsWith("socks")) return relay(proxy)
    if (windows && scheme)
      return relay(proxy, async (...to) => {
        const opened = await WindowsSignIn.open(scheme, windows)(...to)
        if (opened === 407) refused.add(origin(proxy))
        return opened
      })
    return login ? { url: origin(proxy), headers: { "Proxy-Authorization": basic(login) } } : { url: proxy }
  }
  const route = async (url: URL) => {
    const settings = await read()
    const find = await script(settings)
    const unusable = find
      ? undefined
      : settings.script
        ? `proxy setup script (${settings.script}) can't be used`
        : settings.unread
          ? "proxy settings can't be read"
          : undefined
    return { proxy: find ? await find(url) : choose(url, settings), unusable }
  }
  return Object.assign(
    async (input: Request | URL | string, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (!/^https?:$/.test(url.protocol) || loopback(url)) return send(input, init)
      const { proxy, unusable } = await route(url)
      if (!proxy) {
        if (unusable && unusable !== logged) console.warn(`Connecting without a proxy: this computer's ${unusable}.`)
        logged = unusable
      }
      const offer = proxy ? await offered(proxy, url) : ""
      const scheme = WindowsSignIn.scheme(offer)
      const login =
        proxy && !scheme
          ? await ProxyLogin.ready(
              origin(proxy),
              async (login) => (await knock(await through(proxy, login), url)).statusCode !== 407,
            )
          : undefined
      return send(input, proxy ? { ...init, proxy: await through(proxy, login, scheme) } : init).catch(
        (error: unknown) => {
          throw explain(error, url, proxy, { unusable, login, offer, windows: windows !== false })
        },
      )
    },
    {
      preconnect: send.preconnect,
      /** Whether a request for `url` goes through a proxy. */
      proxied: async (url: string) => (await route(new URL(url))).proxy !== undefined,
    },
  )
}

/** A proxy's address as the user sees it and as its login is kept: no path, and no name before an `@`. */
const origin = (proxy: string) => {
  const url = URL.parse(proxy)
  return url ? `${url.protocol}//${url.host}` : proxy
}

type Login = NonNullable<ReturnType<typeof ProxyLogin.get>>

const basic = (login: Login) => "Basic " + Buffer.from(`${login.username}:${login.password}`).toString("base64")

/** Asks a proxy for a connection, as a request would, and closes it again. */
async function knock(via: { url: string; headers?: Record<string, string> }, url: URL) {
  const host = `${url.hostname}:${url.port || 443}`
  const options = {
    method: "CONNECT",
    path: host,
    headers: { ...via.headers, host },
    signal: AbortSignal.timeout(10_000),
  }
  const request = (via.url.startsWith("https:") ? https : http).request(via.url, options)
  const [response, socket] = await once(request.end(), "connect")
  socket.destroy()
  return response
}

export function choose(url: URL, settings: Settings) {
  const proxy = url.protocol === "https:" ? (settings.https ?? settings.socks) : settings.http
  if (!proxy || loopback(url)) return
  const host = hostname(url)
  const skipped = settings.bypass.some((entry) => {
    if (entry === "<local>") return !/[.:]/.test(host)
    const subnet = entry.match(/^([\d.]+|[\da-f:]+)\/(\d+)$/i)
    if (subnet) return within(host, subnet[1], Number(subnet[2]))
    const glob = new Bun.Glob(entry.toLowerCase())
    return glob.match(host) || (url.port !== "" && glob.match(`${host}:${url.port}`))
  })
  return skipped ? undefined : proxy
}

const hostname = (url: URL) => url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
const loopback = (url: URL) => {
  const host = hostname(url)
  return host === "localhost" || host === "::1" || within(host, "127.0.0.0", 8)
}

function within(host: string, network: string, prefix: number) {
  const family = isIP(host) === 6 ? "ipv6" : "ipv4"
  // macOS shortens a subnet: 169.254/16.
  const base = network.includes(":") ? network : [...network.split("."), "0", "0", "0"].slice(0, 4).join(".")
  if (!isIP(host) || isIP(host) !== isIP(base) || prefix > (family === "ipv6" ? 128 : 32)) return false
  const subnet = new BlockList()
  subnet.addSubnet(base, prefix, family)
  return subnet.check(host, family)
}

const unreachable = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"])

function explain(
  error: unknown,
  url: URL,
  proxy: string | undefined,
  { unusable, login, offer, windows }: { unusable?: string; login?: Login; offer: string; windows: boolean },
) {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return error
  const failed = (message: string) => new Installation.ProxyError(message, String(error.code), error)
  if (!proxy)
    return unusable && unreachable.has(error.code)
      ? failed(
          `Can't connect directly, and this computer's ${unusable}. Check the network connection and the proxy settings.`,
        )
      : error
  const address = origin(proxy).replace(/^\w+:\/\//, "")
  // Through a proxy, the only connection this computer makes is to the proxy. A mistyped address is an invalid argument.
  const relayed = (proxy.startsWith("socks") || WindowsSignIn.scheme(offer)) && error.message.includes("504")
  if (unreachable.has(error.code) || error.code === "ERR_INVALID_ARG_VALUE" || relayed)
    return failed(
      `Can't connect to this computer's proxy (${address}). Check the network connection and the proxy settings.`,
    )
  if (error.code !== "ERR_PROXY_TUNNEL") return error
  if (!error.message.includes("407"))
    return failed(`This computer's proxy (${address}) refused to connect to ${url.hostname}.`)
  const methods =
    offer || ("headers" in error && error.headers instanceof Headers && error.headers.get("proxy-authenticate")) || ""
  if (!/(^|,)\s*basic\b/i.test(methods)) {
    const scheme = WindowsSignIn.scheme(methods)
    return failed(
      scheme && windows
        ? `This computer's proxy (${address}) didn't accept your Windows sign-in. Sign out of Windows and in again, or ask your IT department.`
        : `This computer's proxy (${address}) asks for a ${scheme ? "Windows " : ""}sign-in, which OpenDiligence doesn't support.`,
    )
  }
  return failed(
    ProxyLogin.refuse(origin(proxy), login)
      ? `This computer's proxy (${address}) didn't accept your name and password. Change them when OpenDiligence asks, or in Settings → Providers.`
      : `This computer's proxy (${address}) asks for a name and password. Enter them when OpenDiligence asks, or in Settings → Providers.`,
  )
}

/** The computer's settings now. Without them, the app connects directly, as browsers do. */
export const read = () => current().catch((): Settings => ({ bypass: [], unread: true }))

async function current() {
  if (process.platform === "win32") return windows(registry())
  if (process.platform === "darwin") return mac(await output(["/usr/sbin/scutil", "--proxy"]))
  // Without GNOME's settings, a Linux computer has no proxy settings to read.
  const program = "/usr/bin/gsettings"
  if (![program, "/usr/share/glib-2.0/schemas/org.gnome.system.proxy.gschema.xml"].every(existsSync))
    return { bypass: [] }
  return gnome(await output([program, "list-recursively", "org.gnome.system.proxy"]))
}

export async function output(command: string[]) {
  // The desktop's settings live in the user's own config directory, not in this installation's.
  const env = { ...process.env, XDG_CONFIG_HOME: undefined }
  const child = Bun.spawn(command, { env, stdin: "ignore", stderr: "ignore", timeout: 2_000 })
  const text = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) throw new Error(`${command[0]} failed`)
  return text
}

const address = (host: string | undefined, port?: string, scheme = "http") =>
  host
    ? (/^\w+:\/\//.test(host) ? "" : `${scheme}://`) +
      (isIP(host) === 6 ? `[${host}]` : host) +
      (port ? ":" + port : "")
    : undefined

/** `scutil --proxy` */
export function mac(text: string): Settings {
  const value = (name: string) => text.match(new RegExp(`^  ${name} : (.+)$`, "m"))?.[1]
  const on = (name: string) => value(name) === "1"
  return {
    http: on("HTTPEnable") ? address(value("HTTPProxy"), value("HTTPPort")) : undefined,
    https: on("HTTPSEnable") ? address(value("HTTPSProxy"), value("HTTPSPort")) : undefined,
    socks: on("SOCKSEnable") ? address(value("SOCKSProxy"), value("SOCKSPort"), "socks5") : undefined,
    bypass: [
      ...Array.from(text.matchAll(/^ {4}\d+ : (.+)$/gm), (match) => match[1]),
      ...(on("ExcludeSimpleHostnames") ? ["<local>"] : []),
    ],
    script: on("ProxyAutoConfigEnable") ? value("ProxyAutoConfigURLString") : undefined,
    detect: on("ProxyAutoDiscoveryEnable"),
  }
}

/** `gsettings list-recursively org.gnome.system.proxy` */
export function gnome(text: string): Settings {
  const value = (name: string) => text.match(new RegExp(`^org\\.gnome\\.system\\.proxy${name} '?(.*?)'?$`, "m"))?.[1]
  const manual = value(" mode") === "manual"
  const auto = value(" mode") === "auto"
  const script = value(" autoconfig-url") || undefined
  // GNOME counts a proxy as set only with both a host and a port, and uses the HTTP one for HTTPS without its own.
  const server = (name: string, scheme?: string) => {
    const port = value(`.${name} port`)
    return manual && port !== "0" ? address(value(`.${name} host`), port, scheme) : undefined
  }
  return {
    http: server("http"),
    https: server("https") ?? server("http"),
    socks: server("socks", "socks5"),
    // A name here also covers its subdomains.
    bypass: Array.from(value(" ignore-hosts")?.matchAll(/'([^']+)'/g) ?? [], (match) => match[1]).flatMap((entry) =>
      /[*/:]|^[\d.]+$/.test(entry) ? [entry] : [entry, "*." + entry.replace(/^\./, "")],
    ),
    script: auto ? script : undefined,
    detect: auto && !script,
  }
}

/** The values Windows keeps in the registry under Internet Settings. */
export function windows(values: {
  readonly enabled: boolean
  readonly server?: string
  readonly bypass?: string
  readonly script?: string
  readonly detect?: boolean
  readonly unread?: boolean
}): Settings {
  // Either one server for everything, or `http=server;https=server`.
  const servers = new Map(
    (values.enabled ? (values.server ?? "") : "")
      .split(/[;\s]+/)
      .filter(Boolean)
      .map((entry) => [entry.match(/^(\w+)=/)?.[1].toLowerCase() ?? "", entry.replace(/^\w+=/, "")] as const),
  )
  return {
    http: address(servers.get("http") ?? servers.get("")),
    https: address(servers.get("https") ?? servers.get("")),
    // Windows means version 4 here, as browsers read it.
    socks: address(servers.get("socks"), undefined, "socks4"),
    bypass: (values.bypass ?? "").split(/[;\s]+/).filter(Boolean),
    script: values.script,
    detect: values.detect ?? false,
    unread: values.unread,
  }
}

// The predefined handles 0x80000001 and 0x80000002, sign-extended as Windows does.
const HKEY_CURRENT_USER = -0x7fffffff
const HKEY_LOCAL_MACHINE = -0x7ffffffe
const RRF_RT_REG_SZ = 0x2
const RRF_RT_REG_BINARY = 0x8
const RRF_RT_REG_DWORD = 0x10
const ERROR_FILE_NOT_FOUND = 2
const SETTINGS = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"
const POLICY = "Software\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"

// Read in-process, because an administrator can block reg.exe. advapi32 is a KnownDLL, so it loads from System32.
function registry() {
  const advapi32 = dlopen("advapi32.dll", {
    RegGetValueW: { args: ["i64", "ptr", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
  })
  let unread = false
  const query = (root: number, key: string, name: string, type: number) => {
    const data = Buffer.alloc(16_384)
    const size = new Uint32Array([data.length])
    const wide = (text: string) => Buffer.from(text + "\0", "utf16le")
    const status = advapi32.symbols.RegGetValueW(root, wide(key), wide(name), type, null, data, size)
    // Most of these are normally not set.
    unread ||= status !== 0 && status !== ERROR_FILE_NOT_FOUND
    return status === 0 ? data.subarray(0, size[0]) : undefined
  }
  const number = (root: number, key: string, name: string) => query(root, key, name, RRF_RT_REG_DWORD)?.readUInt32LE()
  try {
    // A policy can replace each user's settings with the machine's.
    const root =
      number(HKEY_LOCAL_MACHINE, POLICY, "ProxySettingsPerUser") === 0 ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER
    const text = (name: string) =>
      query(root, SETTINGS, name, RRF_RT_REG_SZ)?.toString("utf16le").replace(/\0+$/, "") || undefined
    return {
      enabled: number(root, SETTINGS, "ProxyEnable") === 1,
      server: text("ProxyServer"),
      bypass: text("ProxyOverride"),
      script: text("AutoConfigURL"),
      // "Automatically detect settings" is only here, as flag 8 in the ninth byte:
      // https://learn.microsoft.com/en-us/archive/blogs/askie/what-is-defaultconnectionsettings-key
      detect:
        ((query(root, SETTINGS + "\\Connections", "DefaultConnectionSettings", RRF_RT_REG_BINARY)?.[8] ?? 0) & 8) !== 0,
      unread,
    }
  } finally {
    advapi32.close()
  }
}
