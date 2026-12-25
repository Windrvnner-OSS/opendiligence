import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { once } from "node:events"
import net from "node:net"
import { userInfo } from "node:os"
import { ProxyLogin } from "@opencode/server/installation"
import { SystemProxy } from "../src/system-proxy"
import { WindowsSignIn } from "../src/windows-sign-in"
import { failure } from "../../core/test/lib/failure"

const site = "https://api.example.test/v1"
// Stands in for Windows, which answers a proxy's challenge.
const sessions = { open: 0 }
const windows: WindowsSignIn.Start = (scheme, host) => {
  sessions.open++
  return {
    next: (challenge) =>
      Buffer.from(`${scheme} for ${host}: ${challenge ? Buffer.from(challenge, "base64") : "hello"}`).toString(
        "base64",
      ),
    close: () => void sessions.open--,
  }
}

// Takes only a sign-in in two steps on one connection. Each entry is a connection with what it was asked.
const connections: string[][] = []
const proxy = { methods: "Negotiate, NTLM", accepts: true, first: "" }
const server = net.createServer((socket) => {
  const asked: string[] = []
  connections.push(asked)
  socket
    .on("error", () => {})
    .on("data", async (data) => {
      const text = data.toString("latin1")
      if (!text.startsWith("CONNECT")) return (asked.push(`tunnel ${data[0]}`), socket.end())
      const token = text.match(/^Proxy-Authorization: \w+ (.+)\r$/im)?.[1]
      const sent = token && Buffer.from(token, "base64").toString()
      asked.push(sent ?? "nothing")
      if (sent?.endsWith("hello")) {
        // In pieces, with a page for people.
        const pieces = [
          "HTTP/1.1 407 Sign in\r\nProxy-Authenticate: Negotiate cGll",
          "Y2U=\r\nContent-Length: 8\r\n\r\n",
        ]
        for (const piece of pieces) {
          socket.write(piece)
          await new Promise(setImmediate)
        }
        return socket.write("Sign in.")
      }
      if (sent && proxy.accepts) return socket.write("HTTP/1.1 200 Connected\r\n\r\n" + proxy.first)
      const methods = proxy.methods.split(", ").map((method) => `Proxy-Authenticate: ${method}\r\n`)
      socket.end(`HTTP/1.1 407 Sign in\r\n${methods.join("")}Content-Length: 0\r\n\r\n`)
    })
})
const environment = Object.entries(process.env).filter(([name]) => /_PROXY$/i.test(name))
let address = ""
const through = (sign: WindowsSignIn.Start | false = windows) =>
  SystemProxy.wrap(fetch, async () => ({ bypass: [], https: `http://${address}` }), sign)
beforeAll(async () => {
  for (const [name] of environment) delete process.env[name]
  await once(server.listen(0, "127.0.0.1"), "listening")
  const listening = server.address()
  address = `127.0.0.1:${listening && typeof listening === "object" ? listening.port : 0}`
})
beforeEach(async () => {
  connections.length = 0
  Object.assign(proxy, { methods: "Negotiate, NTLM", accepts: true, first: "" })
  await ProxyLogin.open({ read: async () => undefined, save: async () => {} })
})
afterAll(() => {
  Object.assign(process.env, Object.fromEntries(environment))
  server.close()
})

test("signs in to a proxy as the Windows user, on one connection", async () => {
  const send = through()
  // A chat sends its message like this, and it can be sent only once.
  await failure(send(new Request(site, { method: "POST", body: "{}" })))
  await failure(send(site))
  const signed = ["Negotiate for 127.0.0.1: hello", "Negotiate for 127.0.0.1: piece", "tunnel 22"]
  expect(connections).toEqual([["nothing"], signed, signed])
  // The server's first bytes can come along with the proxy's answer.
  proxy.first = "This isn't TLS."
  expect(await failure(send(site))).toMatchObject({ code: "EPROTO" })
  expect(sessions.open).toBe(0)
  expect(ProxyLogin.list()).toEqual([])
})

test("doesn't send a refused Windows sign-in again", async () => {
  proxy.accepts = false
  const send = through()
  const refused = `This computer's proxy (${address}) didn't accept your Windows sign-in. Sign out of Windows and in again, or ask your IT department.`
  expect(await failure(send(site))).toMatchObject({ message: refused })
  expect(connections.flat().filter((sent) => sent.endsWith("piece"))).toHaveLength(1)
  expect(await failure(send(site))).toMatchObject({ message: refused })
  expect(connections.flat().filter((sent) => sent.endsWith("piece"))).toHaveLength(1)

  // With another way in, the user is asked.
  proxy.methods = 'Negotiate, NTLM, Basic realm="corp"'
  expect(await failure(through()(site))).toMatchObject({
    message: `This computer's proxy (${address}) asks for a name and password. Enter them when OpenDiligence asks, or in Settings → Providers.`,
  })
  expect(ProxyLogin.list()).toMatchObject([{ address: `http://${address}`, asks: expect.any(Number) }])
})

test("leaves the Windows sign-in to Windows", async () => {
  expect(await failure(through(false)(site))).toMatchObject({
    message: `This computer's proxy (${address}) asks for a Windows sign-in, which OpenDiligence doesn't support.`,
  })
  expect(connections).toEqual([["nothing"]])
})

test("says when the proxy is what can't be reached", async () => {
  const send = SystemProxy.wrap(fetch, async () => ({ bypass: [], https: "http://127.0.0.1:9" }), windows)
  expect(await failure(send(site))).toMatchObject({
    message:
      "Can't connect to this computer's proxy (127.0.0.1:9). Check the network connection and the proxy settings.",
  })
})

// Windows makes the messages, so only Windows can run this. The challenge is the example in MS-NLMP 4.2.4.3.
test.skipIf(process.platform !== "win32")("has Windows answer a proxy", () => {
  const challenge =
    "TlRMTVNTUAACAAAADAAMADgAAAAzgoriASNFZ4mrze8AAAAAAAAAACQAJABEAAAABgBwFwAAAA9TAGUAcgB2AGUAcgACAAwARABvAG0AYQBpAG4AAQAMAFMAZQByAHYAZQByAAAAAAA="
  const session = WindowsSignIn.start("NTLM", "127.0.0.1")
  const type = (token: string | undefined) => {
    const message = Buffer.from(token ?? "", "base64")
    return [message.toString("latin1", 0, 7), message.readUInt32LE(8)]
  }
  expect(type(session.next())).toEqual(["NTLMSSP", 1])
  const answer = session.next(challenge)
  expect(type(answer)).toEqual(["NTLMSSP", 3])
  expect(Buffer.from(answer ?? "", "base64").toString("utf16le")).toContain(userInfo().username)
  session.close()
})
