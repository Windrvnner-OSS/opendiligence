import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import net from "node:net"
import { inspect } from "node:util"
import { ProxyLogin } from "@opencode/server/installation"
import { SystemProxy } from "../src/system-proxy"
import { failure } from "../../core/test/lib/failure"

const login = { username: "CORP\\jdoe", password: "pä:ss word" }
const basic = "Basic " + Buffer.from(`${login.username}:${login.password}`).toString("base64")
const site = "https://api.example.test/v1"

// Refuses everyone without the sign-in, and says so when the sign-in was right by refusing the site instead.
const asked: { readonly proxy: string; readonly login?: string }[] = []
const accepted = new Set([basic])
const challenge = { methods: 'Negotiate, NTLM, Basic realm="corp"' }
const proxy = () =>
  net.createServer((socket) =>
    socket
      .on("error", () => {})
      .once("data", (data) => {
        const sent = data.toString().match(/^Proxy-Authorization: (.+)\r$/im)?.[1]
        asked.push({ proxy: `127.0.0.1:${socket.localPort}`, login: sent })
        socket.end(
          sent && accepted.has(sent)
            ? "HTTP/1.1 403 Forbidden\r\n\r\n"
            : `HTTP/1.1 407 Sign in\r\nProxy-Authenticate: ${challenge.methods}\r\nContent-Length: 0\r\n\r\n`,
        )
      }),
  )
// SOCKS 5 with a name and password. It closes the connection after the sign-in.
const socks = net.createServer((socket) =>
  socket
    .on("error", () => {})
    .once("data", (hello) => {
      if (!hello.subarray(2).includes(2)) return socket.end(Buffer.from([5, 255]))
      socket
        .once("data", (data) => {
          const name = data.subarray(2, 2 + data[1]).toString()
          asked.push({
            proxy: `127.0.0.1:${socket.localPort}`,
            login: `${name}:${data.subarray(3 + data[1]).toString()}`,
          })
          socket.end(Buffer.from([1, name === login.username ? 0 : 1]))
        })
        .write(Buffer.from([5, 2]))
    }),
)
const servers = [proxy(), proxy(), socks]
const environment = Object.entries(process.env).filter(([name]) => /_PROXY$/i.test(name))
let [first, second, socks5] = ["", "", ""]
beforeAll(async () => {
  for (const [name] of environment) delete process.env[name]
  const listen = async (server: net.Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const listening = server.address()
    return `127.0.0.1:${listening && typeof listening === "object" ? listening.port : 0}`
  }
  ;[first, second, socks5] = await Promise.all(servers.map(listen))
})
afterAll(() => {
  Object.assign(process.env, Object.fromEntries(environment))
  for (const server of servers) server.close()
})

const memory = (saved?: string) => {
  const store = {
    saved,
    read: async () => store.saved,
    save: async (value: string) => void (store.saved = value),
  }
  return store
}
// Without the Windows sign-in, which would use the real account of the computer that runs this.
const through = (settings: Omit<SystemProxy.Settings, "bypass">, send = fetch) =>
  SystemProxy.wrap(send, async () => ({ ...settings, bypass: ["direct.example.test"] }), false)
const says = (message: string) => ({ message: expect.stringContaining(message) })

let store = memory()
beforeEach(async () => {
  asked.length = 0
  challenge.methods = 'Negotiate, NTLM, Basic realm="corp"'
  store = memory()
  await ProxyLogin.open(store)
})

test("asks for a proxy's name and password, and sends them only to that proxy", async () => {
  const requests: (RequestInit | undefined)[] = []
  const recording = Object.assign(
    (input: Request | URL | string, init?: RequestInit) => {
      requests.push(init)
      return fetch(input, init)
    },
    { preconnect: fetch.preconnect },
  )
  const send = through({ https: `http://${first}` }, recording)
  expect(await failure(send(site))).toMatchObject(
    says(`This computer's proxy (${first}) asks for a name and password.`),
  )
  expect(ProxyLogin.list()).toEqual([{ address: `http://${first}`, refused: false, asks: expect.any(Number) }])

  await ProxyLogin.save(`http://${first}`, login)
  expect(ProxyLogin.list()).toEqual([{ address: `http://${first}`, username: login.username, refused: false }])
  asked.length = requests.length = 0
  expect(await failure(send(site, { headers: { authorization: "Bearer key" } }))).toMatchObject(
    says(`This computer's proxy (${first}) refused to connect to api.example.test.`),
  )
  // The provider's own headers stay as they were.
  expect(requests).toMatchObject([{ headers: { authorization: "Bearer key" } }])
  await failure(send("https://direct.example.test/"))
  await failure(through({ https: `http://${second}` }, recording)(site))
  // Tried once, then sent with the request.
  expect(asked).toEqual([{ proxy: first, login: basic }, { proxy: first, login: basic }, { proxy: second }])
  expect(requests.slice(1).map((init) => inspect(init))).toEqual(["undefined", expect.not.stringContaining("Basic")])
})

test("doesn't send a refused password again until it changes", async () => {
  const send = through({ https: `http://${first}` })
  await ProxyLogin.save(`http://${first}`, { ...login, password: "old" })
  // Looking at a saved sign-in without changing it isn't an answer to a question.
  ProxyLogin.close(`http://${first}`)
  const refused = says(`This computer's proxy (${first}) didn't accept your name and password.`)
  for (let attempt = 0; attempt < 3; attempt++) expect(await failure(send(site))).toMatchObject(refused)
  expect(asked.map((request) => request.login !== undefined)).toEqual([true, false, false, false])
  expect(ProxyLogin.list()).toEqual([
    { address: `http://${first}`, username: login.username, refused: true, asks: expect.any(Number) },
  ])
  await ProxyLogin.save(`http://${first}`, login)
  expect(await failure(send(site))).toMatchObject(says("refused to connect"))
})

test("tries a sign-in once before any request sends it", async () => {
  const send = through({ https: `http://${first}` })
  const tried = () => asked.filter((request) => request.login !== undefined).length
  // The password expired while the app was closed, and it starts with several requests.
  await ProxyLogin.open(memory(JSON.stringify({ [`http://${first}`]: { ...login, password: "expired" } })))
  await Promise.all([1, 2, 3].map(() => failure(send(site))))
  expect(tried()).toBe(1)
  // A new one is tried at once, so a mistake shows without another request.
  const announced = Promise.withResolvers<void>()
  ProxyLogin.listen(() => ProxyLogin.list()[0].refused && announced.resolve())
  await ProxyLogin.save(`http://${first}`, { ...login, password: "mistyped" })
  await announced.promise
  ProxyLogin.listen(() => {})
  expect(ProxyLogin.list()).toMatchObject([{ refused: true, asks: expect.any(Number) }])
  expect(tried()).toBe(2)
})

test("asks once, and again only when the user tries to connect", async () => {
  const send = through({ https: `http://${first}` })
  const asks = () => ProxyLogin.list()[0].asks
  let announced = 0
  ProxyLogin.listen(() => void announced++)
  await Promise.all([1, 2, 3].map(() => failure(send(site))))
  const question = asks()
  expect([question, announced]).toEqual([expect.any(Number), 1])
  ProxyLogin.close(`http://${first}`)
  await failure(send(site))
  expect(asks()).toBeUndefined()
  ProxyLogin.reopen()
  await failure(send(site))
  // The desktop tells a new question from the one it closed.
  expect(asks()).toBeGreaterThan(Number(question))
  // Removing the sign-in instead of answering closes the question too.
  await ProxyLogin.remove(`http://${first}`)
  await failure(send(site))
  expect(asks()).toBeUndefined()
  // One that worked and was removed is needed again.
  await ProxyLogin.save(`http://${first}`, login)
  await ProxyLogin.remove(`http://${first}`)
  await failure(send(site))
  expect(asks()).toEqual(expect.any(Number))
  ProxyLogin.listen(() => {})
})

test("keeps another proxy's refusal that arrives while a sign-in is saved", async () => {
  const [saving, refused] = [`http://${first}`, `http://${second}`]
  await ProxyLogin.open({
    ...memory(JSON.stringify({ [refused]: login })),
    save: async () => void ProxyLogin.refuse(refused, ProxyLogin.get(refused)),
  })
  await ProxyLogin.save(saving, login)
  expect(ProxyLogin.list()).toMatchObject([
    { address: refused, refused: true, asks: expect.any(Number) },
    { address: saving, refused: false },
  ])
})

test("keeps the password out of errors", async () => {
  await ProxyLogin.save(`http://${first}`, login)
  await ProxyLogin.save(`http://${second}`, { ...login, password: "wrong password" })
  await ProxyLogin.save(`socks5://${socks5}`, login)
  for (const settings of [
    { https: `http://${first}` },
    { https: `http://${second}` },
    { socks: `socks5://${socks5}` },
    { https: "http://user:inline@127.0.0.1:9" },
  ]) {
    const text = inspect(await failure(through(settings)(site)), { depth: null, showHidden: true })
    for (const part of [login.password, "wrong password", "inline", "jdoe", basic.slice(6)])
      expect(text).not.toContain(part)
  }
})

test("says when a proxy takes only another kind of sign-in", async () => {
  challenge.methods = "Negotiate, NTLM"
  expect(await failure(through({ https: `http://${first}` })(site))).toMatchObject(
    says(`This computer's proxy (${first}) asks for a Windows sign-in, which OpenDiligence doesn't support.`),
  )
  expect(ProxyLogin.list()).toEqual([])
})

test("signs in to a SOCKS 5 proxy", async () => {
  const send = through({ socks: `socks5://${socks5}` })
  expect(await failure(send(site))).toMatchObject(says(`(${socks5}) asks for a name and password.`))
  expect(asked).toEqual([])
  await ProxyLogin.save(`socks5://${socks5}`, login)
  await failure(send(site))
  const sent = { proxy: socks5, login: `${login.username}:${login.password}` }
  expect(asked).toEqual([sent, sent])
  expect(ProxyLogin.list()).toMatchObject([{ refused: false }])
  await ProxyLogin.save(`socks5://${socks5}`, { username: "someone", password: "else" })
  expect(await failure(send(site))).toMatchObject(says(`(${socks5}) didn't accept your name and password.`))
})

test("keeps sign-ins for the next start, and removes one without its proxy", async () => {
  await ProxyLogin.save("http://127.0.0.1:9", login)
  await ProxyLogin.save(`http://${first}`, login)
  await ProxyLogin.open(memory(store.saved))
  expect(ProxyLogin.list().map((proxy) => proxy.username)).toEqual([login.username, login.username])
  await ProxyLogin.open(store)
  await ProxyLogin.remove("http://127.0.0.1:9")
  expect(ProxyLogin.list().map((proxy) => proxy.address)).toEqual([`http://${first}`])
  expect(store.saved).not.toContain("127.0.0.1:9")
  // A credential store that can't be read or holds something else doesn't stop the service.
  await ProxyLogin.open(memory("{"))
  await ProxyLogin.open({ ...memory(), read: () => Promise.reject(new Error("locked")) })
  expect(ProxyLogin.list()).toEqual([])
  // Without a place to keep it, a sign-in isn't used either.
  await ProxyLogin.open({ ...memory(), save: () => Promise.reject(new Error("locked")) })
  expect(await failure(ProxyLogin.save(`http://${first}`, login))).toMatchObject({ message: "locked" })
  expect(ProxyLogin.list()).toEqual([])
  // Without a change there, the question stays open for another try.
  ProxyLogin.refuse(`http://${first}`, undefined)
  const open = ProxyLogin.list()
  expect(open).toMatchObject([{ asks: expect.any(Number) }])
  expect(await failure(ProxyLogin.remove(`http://${first}`))).toMatchObject({ message: "locked" })
  expect(ProxyLogin.list()).toEqual(open)
})
