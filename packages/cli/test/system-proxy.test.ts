import { afterAll, beforeAll, expect, test } from "bun:test"
import net from "node:net"
import { SystemProxy } from "../src/system-proxy"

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
    unsupported: false,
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
  ).toEqual({ http: undefined, https: undefined, bypass: [], unsupported: true })
})

test("reads Windows proxy settings", () => {
  expect(
    SystemProxy.windows({ enabled: true, server: "proxy.corp.test:8080", bypass: "*.corp.test;10.*;<local>" }),
  ).toEqual({
    http: "http://proxy.corp.test:8080",
    https: "http://proxy.corp.test:8080",
    bypass: ["*.corp.test", "10.*", "<local>"],
    unsupported: false,
  })
  expect(
    SystemProxy.windows({ enabled: true, server: "http=web.corp.test:80;https=http://secure.corp.test:8443" }),
  ).toEqual({
    http: "http://web.corp.test:80",
    https: "http://secure.corp.test:8443",
    bypass: [],
    unsupported: false,
  })
  // Turning the proxy off keeps its address.
  expect(SystemProxy.windows({ enabled: false, server: "proxy.corp.test:8080" }).https).toBeUndefined()
  expect(SystemProxy.windows({ enabled: false, script: "http://wpad.corp.test/proxy.pac" }).unsupported).toBe(true)
  expect(SystemProxy.windows({ enabled: true, server: "socks=proxy.corp.test:1080" })).toEqual({
    http: undefined,
    https: undefined,
    bypass: [],
    unsupported: true,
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
  expect(settings.unsupported).toBe(false)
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
  expect(SystemProxy.gnome(manual.replace("'manual'", "'auto'"))).toMatchObject({ https: undefined, unsupported: true })
  expect(SystemProxy.gnome("")).toEqual({ http: undefined, https: undefined, bypass: [], unsupported: false })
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
beforeAll(async () => {
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
  const listening = proxy.address()
  if (listening && typeof listening === "object") address = `127.0.0.1:${listening.port}`
})
afterAll(async () => {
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
  await expect(through({ unsupported: true })("https://api.example.test/")).rejects.toMatchObject({
    code: noName,
    message:
      "Can't connect directly, and this computer's proxy uses a setup script or SOCKS, which OpenDiligence doesn't support. Enter the proxy's address in the computer's network settings instead.",
  })
  // Stopping a request is not a proxy problem.
  await expect(
    through({ https: `http://${address}` })("https://api.example.test/", { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: "AbortError" })
})
