import { afterAll, beforeAll, expect, test } from "bun:test"
import net from "node:net"
import { once } from "node:events"
import { SocksRelay } from "../src/socks-relay"
import { Installation } from "@opencode/server/installation"
import { SystemProxy } from "../src/system-proxy"
import { failure } from "../../core/test/lib/failure"

test("reads macOS proxy settings", () => {
  const on = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  ExcludeSimpleHostnames : 1
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 8080
  HTTPProxy : web.corp.test
  HTTPSEnable : 1
  HTTPSPort : 8443
  HTTPSProxy : secure.corp.test
}
`
  expect(SystemProxy.mac(on)).toEqual({
    http: "http://web.corp.test:8080",
    https: "http://secure.corp.test:8443",
    bypass: ["*.local", "169.254/16", "<local>"],
    script: undefined,
    detect: false,
    socks: undefined,
  })
  // Turning a proxy off keeps its address.
  expect(SystemProxy.mac(on.replace("HTTPSEnable : 1", "HTTPSEnable : 0")).https).toBeUndefined()
  expect(SystemProxy.mac(on.replace("secure.corp.test", "fd00::1")).https).toBe("http://[fd00::1]:8443")
  expect(
    SystemProxy.mac(`<dictionary> {
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://wpad.corp.test/proxy.pac
}
`),
  ).toMatchObject({ https: undefined, script: "http://wpad.corp.test/proxy.pac", detect: false })
  expect(SystemProxy.mac("<dictionary> {\n  ProxyAutoDiscoveryEnable : 1\n}\n")).toMatchObject({ detect: true })
  expect(
    SystemProxy.mac("<dictionary> {\n  SOCKSEnable : 1\n  SOCKSPort : 1080\n  SOCKSProxy : socks.corp.test\n}\n"),
  ).toMatchObject({ https: undefined, socks: "socks5://socks.corp.test:1080" })
})

test("reads Windows proxy settings", () => {
  expect(
    SystemProxy.windows({ enabled: true, server: "proxy.corp.test:8080", bypass: "*.corp.test;10.*;<local>" }),
  ).toEqual({
    http: "http://proxy.corp.test:8080",
    https: "http://proxy.corp.test:8080",
    bypass: ["*.corp.test", "10.*", "<local>"],
    script: undefined,
    detect: false,
    socks: undefined,
  })
  expect(
    SystemProxy.windows({ enabled: true, server: "http=web.corp.test:80;https=http://secure.corp.test:8443" }),
  ).toEqual({
    http: "http://web.corp.test:80",
    https: "http://secure.corp.test:8443",
    bypass: [],
    script: undefined,
    detect: false,
    socks: undefined,
  })
  // Turning the proxy off keeps its address.
  expect(SystemProxy.windows({ enabled: false, server: "proxy.corp.test:8080" }).https).toBeUndefined()
  expect(
    SystemProxy.windows({ enabled: false, script: "http://wpad.corp.test/proxy.pac", detect: true }),
  ).toMatchObject({ https: undefined, script: "http://wpad.corp.test/proxy.pac", detect: true })
  expect(SystemProxy.windows({ enabled: true, server: "socks=proxy.corp.test:1080" })).toEqual({
    http: undefined,
    https: undefined,
    bypass: [],
    script: undefined,
    detect: false,
    socks: "socks4://proxy.corp.test:1080",
  })
})

test("reads GNOME proxy settings", () => {
  const manual = `org.gnome.system.proxy autoconfig-url ''
org.gnome.system.proxy ignore-hosts ['localhost', '127.0.0.0/8', '::1', 'corp.test']
org.gnome.system.proxy mode 'manual'
org.gnome.system.proxy use-same-proxy true
org.gnome.system.proxy.ftp host ''
org.gnome.system.proxy.ftp port 0
org.gnome.system.proxy.http host 'web.corp.test'
org.gnome.system.proxy.http port 8080
org.gnome.system.proxy.https host 'secure.corp.test'
org.gnome.system.proxy.https port 8443
org.gnome.system.proxy.socks host ''
org.gnome.system.proxy.socks port 0
`
  const settings = SystemProxy.gnome(manual)
  expect(settings.http).toBe("http://web.corp.test:8080")
  expect(settings.https).toBe("http://secure.corp.test:8443")
  expect(settings.socks).toBeUndefined()
  expect(
    SystemProxy.gnome(
      manual.replace("socks host ''", "socks host 'socks.corp.test'").replace("socks port 0", "socks port 1080"),
    ),
  ).toMatchObject({ https: "http://secure.corp.test:8443", socks: "socks5://socks.corp.test:1080" })
  // GNOME ignores a name together with its subdomains.
  expect(SystemProxy.choose(new URL("https://corp.test/"), settings)).toBeUndefined()
  expect(SystemProxy.choose(new URL("https://north.corp.test/"), settings)).toBeUndefined()
  expect(SystemProxy.choose(new URL("https://api.example.test/"), settings)).toBe("http://secure.corp.test:8443")
  // Without its own proxy, HTTPS uses the HTTP one. A proxy needs a host and a port other than 0.
  expect(SystemProxy.gnome(manual.replace("secure.corp.test", "")).https).toBe("http://web.corp.test:8080")
  expect(SystemProxy.gnome(manual.replace("8443", "0")).https).toBe("http://web.corp.test:8080")
  expect(SystemProxy.gnome(manual.replace("8080", "0")).http).toBeUndefined()
  expect(SystemProxy.gnome(manual.replace("secure.corp.test", "fd00::1")).https).toBe("http://[fd00::1]:8443")
  expect(SystemProxy.gnome(manual.replace("secure.corp.test", "[fd00::1]")).https).toBe("http://[fd00::1]:8443")
  // Turning the proxy off keeps its address.
  expect(SystemProxy.gnome(manual.replace("'manual'", "'none'")).https).toBeUndefined()
  // Automatic without an address means looking for a script on the network.
  const auto = manual.replace("'manual'", "'auto'")
  expect(SystemProxy.gnome(auto)).toMatchObject({ https: undefined, script: undefined, detect: true })
  expect(SystemProxy.gnome(auto.replace("url ''", "url 'http://corp.test/proxy.pac'"))).toMatchObject({
    script: "http://corp.test/proxy.pac",
    detect: false,
  })
  // A script's address stays when the proxy is turned off.
  expect(SystemProxy.gnome(manual.replace("url ''", "url 'http://corp.test/proxy.pac'")).script).toBeUndefined()
  expect(SystemProxy.gnome("")).toMatchObject({ http: undefined, https: undefined, detect: false })
})

test.each([
  ["https://api.example.test/v1", true],
  ["https://north.corp.test/", false],
  ["https://deep.north.corp.test/", false],
  ["https://corp.test/", true],
  ["https://corp.test.example/", true],
  ["https://intranet/", false],
  ["https://10.1.2.3/", false],
  ["https://169.254.3.4/", false],
  ["https://169.255.3.4/", true],
  ["https://192.168.7.9/", false],
  ["https://192.168.8.9/", true],
  ["https://ported.test:8443/", false],
  ["https://ported.test/", true],
  ["https://[fd00::1]/", false],
  ["https://[fe80::1]/", true],
  // This computer never goes through the proxy, whatever the settings say.
  ["http://127.0.0.1:4096/", false],
  ["http://127.9.9.9/", false],
  ["http://localhost:4096/", false],
  ["http://[::1]:4096/", false],
])("%s uses the proxy: %p", (url, expected) => {
  const proxy = "http://proxy.corp.test:8080"
  const bypass = [
    "*.CORP.test",
    "10.*",
    "169.254/16",
    "192.168.7.0/24",
    "ported.test:8443",
    "fd00::/8",
    "<local>",
  ].concat(
    // People type these by hand, so a mistake must not stop every request.
    ["172.16.0.0/99", "[", "10.0.0/x"],
  )
  expect(SystemProxy.choose(new URL(url), { http: proxy, https: proxy, bypass })).toBe(expected ? proxy : undefined)
})

// The .test domain never exists; a computer without a network can't even ask.
const noName = expect.stringMatching(/^(ENOTFOUND|EAI_AGAIN)$/)
const seen: string[] = []
const proxy = net.createServer((socket) =>
  socket
    .on("error", () => {})
    .once("data", (data) => {
      const line = data.toString().split("\r\n")[0]
      seen.push(line)
      if (line.startsWith("CONNECT signin.")) return socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
      if (line.startsWith("CONNECT")) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n")
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 7\r\n\r\nproxied")
    }),
)
const direct = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("direct") })
let address = ""
// The desktop starts the service without these. Bun would otherwise use them, NO_PROXY even against a proxy it is given.
const environment = Object.entries(process.env).filter(([name]) => /_PROXY$/i.test(name))
beforeAll(async () => {
  for (const [name] of environment) delete process.env[name]
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
  const listening = proxy.address()
  if (listening && typeof listening === "object") address = `127.0.0.1:${listening.port}`
})
afterAll(async () => {
  Object.assign(process.env, Object.fromEntries(environment))
  proxy.close()
  await direct.stop(true)
})

test("follows the computer's proxy settings as they change, except for this computer", async () => {
  seen.length = 0
  let settings: SystemProxy.Settings = { http: `http://${address}`, bypass: [] }
  const send = SystemProxy.wrap(fetch, async () => settings)
  expect(await (await send("http://api.example.test/v1")).text()).toBe("proxied")
  expect(await (await send(new Request("http://api.example.test/v2", { method: "POST", body: "{}" }))).text()).toBe(
    "proxied",
  )
  expect(await (await send(direct.url)).text()).toBe("direct")
  expect(await (await send("data:text/plain,inline")).text()).toBe("inline")
  settings = { http: `http://${address}`, bypass: ["*.example.test"] }
  await expect(send("http://api.example.test/v3")).rejects.toMatchObject({ code: noName })
  expect(seen).toEqual(["GET http://api.example.test/v1 HTTP/1.1", "POST http://api.example.test/v2 HTTP/1.1"])
})

test("says when the proxy is what failed", async () => {
  const through = (settings: Omit<SystemProxy.Settings, "bypass">) =>
    SystemProxy.wrap(fetch, async () => ({ ...settings, bypass: [] }))
  await expect(through({ https: "http://127.0.0.1:9" })("https://api.example.test/")).rejects.toMatchObject({
    code: "ECONNREFUSED",
    message:
      "Can't connect to this computer's proxy (127.0.0.1:9). Check the network connection and the proxy settings.",
  })
  await expect(through({ https: "http://not a host" })("https://api.example.test/")).rejects.toThrow(
    "Can't connect to this computer's proxy (not a host).",
  )
  await expect(through({ https: `http://${address}` })("https://signin.example.test/")).rejects.toThrow(
    `This computer's proxy (${address}) asks for a sign-in, which OpenDiligence doesn't support.`,
  )
  await expect(through({ https: `http://${address}` })("https://api.example.test/")).rejects.toThrow(
    `This computer's proxy (${address}) refused to connect to api.example.test.`,
  )
  // Stopping a request is not a proxy problem.
  await expect(
    through({ https: `http://${address}` })("https://api.example.test/", { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: "AbortError" })
})

// What a company's script looks like: old JavaScript, with a variable that is never declared.
const script = (proxy: string) => `
function FindProxyForURL(url, host) {
  me = myIpAddress();
  if (isPlainHostName(host) || isInNet(host, "10.0.0.0", "255.0.0.0") || !isInNet("localhost", "127.0.0.0", "255.0.0.0")) return "DIRECT";
  if (dnsDomainIs(host, ".loop.test")) while (true) {}
  if (url != "http://" + host + "/" || me != "127.0.0.1") return "PROXY 127.0.0.1:9";
  return "SOCKS5 127.0.0.1:9; PROXY 127.0.0.1:9; PROXY ${proxy}; DIRECT";
}`

test("follows the computer's setup script", async () => {
  seen.length = 0
  using scripts = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) =>
      new Response(request.url.endsWith("/proxy.pac") ? script(address) : "<html>Sign in to this network</html>"),
  })
  const pac = new URL("/proxy.pac", scripts.url).href
  const page = new URL("/login", scripts.url).href
  const through = (settings: Partial<SystemProxy.Settings>) =>
    SystemProxy.wrap(fetch, async () => ({ bypass: [], ...settings }))

  // The script learns the server's name but not the path. Its first proxy doesn't answer, so the next one is used.
  const send = through({ script: pac })
  expect(await (await send("http://api.example.test/v1?key=1", { method: "POST", body: "{}" })).text()).toBe("proxied")
  expect(seen).toEqual(["POST http://api.example.test/v1?key=1 HTTP/1.1"])
  // A script that never ends is stopped, and the request goes out directly.
  expect(await failure(send("http://api.loop.test/"))).toMatchObject({ code: noName })

  // The script comes before a fixed proxy, which is used when the script can't be.
  const http = `http://${address}`
  expect(await failure(through({ script: pac, http })("http://intranet/"))).toMatchObject({ code: noName })
  expect(await (await through({ script: page, http })("http://api.example.test/")).text()).toBe("proxied")
  expect(await failure(through({ script: page })("http://api.example.test/"))).toMatchObject({
    code: noName,
    message: `Can't connect directly, and this computer's proxy setup script (${page}) can't be used. Check the network connection and the proxy settings.`,
  })
})

test("looks for a setup script on the network once, and does without when there is none", async () => {
  const asked: string[] = []
  const network = (answer: () => Promise<Response>) =>
    SystemProxy.wrap(
      Object.assign(
        async (input: Request | URL | string, init?: RequestInit) => {
          asked.push(String(input))
          return String(input) === "http://wpad/wpad.dat" ? answer() : fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      ),
      async () => ({ bypass: [], detect: true }),
    )
  const found = network(async () => new Response(`function FindProxyForURL() { return "PROXY ${address}" }`))
  expect(await (await found("http://api.example.test/")).text()).toBe("proxied")
  expect(await (await found("http://api.example.test/")).text()).toBe("proxied")
  expect(asked).toEqual(["http://wpad/wpad.dat", "http://api.example.test/", "http://api.example.test/"])
  const none = network(() => fetch("http://127.0.0.1:9/"))
  expect(await failure(none("http://api.example.test/"))).toMatchObject({ code: noName })
  expect(await failure(none("http://api.example.test/"))).not.toBeInstanceOf(Installation.ProxyError)
})

const listen = async (server: net.Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const listening = server.address()
  return `127.0.0.1:${listening && typeof listening === "object" ? listening.port : 0}`
}

test("the local relay authenticates before opening SOCKS and drops late connections after cancellation", async () => {
  const held = Promise.withResolvers<net.Socket>()
  const established = Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
  const recovered = Promise.withResolvers<Buffer>()
  let connections = 0
  const socks = net.createServer((socket) => {
    connections++
    socket
      .on("error", () => socket.destroy())
      .once("data", () => {
        socket
          .once("data", () => {
            if (connections === 1) return held.resolve(socket)
            socket
              .once("data", (data) => {
                recovered.resolve(data)
                socket.end()
              })
              .write(established)
          })
          .write(Buffer.from([5, 0]))
      })
  })
  try {
    const proxy = await SocksRelay.make()(`socks5://${await listen(socks)}`)
    const relay = new URL(proxy)
    const target = "https://api.example.test/"
    for (const authorization of ["", "Proxy-Authorization: Basic d3Jvbmc=\r\n"]) {
      const client = net.connect(Number(relay.port), relay.hostname)
      client.write(`CONNECT api.example.test:443 HTTP/1.1\r\nHost: api.example.test\r\n${authorization}\r\n`)
      const [reply] = await once(client, "data")
      client.destroy()
      expect(String(reply)).toMatch(/^HTTP\/1\.1 407 /)
      expect(connections).toBe(0)
    }
    const controller = new AbortController()
    const cancelled = failure(fetch(target, { proxy, signal: controller.signal }))
    const late = await held.promise
    controller.abort()
    expect(await cancelled).toMatchObject({ name: "AbortError" })
    const closed = once(late, "close")
    late.write(established)
    await closed
    // The same relay can open a fresh tunnel after the cancelled handshake.
    await failure(fetch(target, { proxy }))
    expect((await recovered.promise).toString("latin1")).toMatch(/^\x16\x03[^]*api\.example\.test/)
    expect(connections).toBe(2)
  } finally {
    socks.close()
  }
})

test("connects through a SOCKS proxy", async () => {
  const asked: string[] = []
  const received: string[] = []
  // Both versions, up to the first bytes for the server. SOCKS 4 carries only an IPv4 address.
  const socks = net.createServer((socket) => {
    const open = (host: string, port: number, refused: Buffer, opened: Buffer) => {
      asked.push(`${host}:${port}`)
      if (host.startsWith("refused.")) return socket.end(refused)
      socket.once("data", (data) => (received.push(data.toString("latin1")), socket.end())).write(opened)
    }
    socket
      .on("error", () => {})
      .once("data", (hello) => {
        if (hello[0] === 4)
          return open(
            [...hello.subarray(4, 8)].join("."),
            hello.readUInt16BE(2),
            hello,
            Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]),
          )
        socket
          .once("data", (request) => {
            const end = 5 + request[4]
            const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])
            open(request.subarray(5, end).toString(), request.readUInt16BE(end), reply(2), reply(0))
          })
          .write(Buffer.from([5, 0]))
      })
  })
  const closed = net.createServer((socket) => socket.once("data", () => socket.end(Buffer.from([5, 255]))))
  const [open, signIn] = [await listen(socks), await listen(closed)]
  const through = (socks: string) => SystemProxy.wrap(fetch, async () => ({ bypass: [], socks }))

  // The proxy looks the name up itself, and the connection stays encrypted from here to the server.
  await failure(through(`socks5://${open}`)("https://api.example.test/"))
  await failure(through(`socks4://${open}`)("https://10.1.2.3:8443/"))
  expect(asked).toEqual(["api.example.test:443", "10.1.2.3:8443"])
  expect(received).toEqual([
    expect.stringMatching(/^\x16\x03[^]*api\.example\.test/),
    expect.stringMatching(/^\x16\x03/),
  ])

  const says = (message: string) => ({ message: expect.stringContaining(message) })
  expect(await failure(through(`socks5://${open}`)("https://refused.example.test/"))).toMatchObject(
    says(`This computer's proxy (${open}) refused to connect to refused.example.test.`),
  )
  expect(await failure(through(`socks5://${signIn}`)("https://api.example.test/"))).toMatchObject(
    says(`This computer's proxy (${signIn}) asks for a sign-in`),
  )
  expect(await failure(through("socks5://127.0.0.1:9")("https://api.example.test/"))).toMatchObject(
    says("Can't connect to this computer's proxy (127.0.0.1:9)."),
  )
  socks.close()
  closed.close()
})
