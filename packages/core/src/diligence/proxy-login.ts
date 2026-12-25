export * as ProxyLogin from "./proxy-login.js"

import { Option, Schema } from "effect"

/** Reserved in the integration routes for these sign-ins. No provider has it. */
export const id = "opendiligence-proxy"

const Login = Schema.Struct({ username: Schema.String, password: Schema.String })
type Login = typeof Login.Type
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Login)))

interface Store {
  read(): Promise<string | undefined>
  save(value: string): Promise<void>
}

interface Proxy {
  readonly login?: Login
  /** The proxy didn't accept the login. It isn't sent again, because repeated tries can lock a company account. */
  readonly refused: boolean
  /** The desktop asks the user for a login, under this number. */
  readonly asks?: number
  /** The first sign-in with this login. */
  trial?: Promise<unknown>
}

/** Signs in to a proxy on a connection of its own. Returns false if the proxy refuses the login. */
type Attempt = (login: Login) => Promise<boolean>

// By address, which is also the only place a login is sent to.
const proxies = new Map<string, Proxy>()
// How to sign in to each, from the last request that used it.
const attempts = new Map<string, Attempt>()
// The user closed the question for these.
const closed = new Set<string>()
let questions = 0
let store: Store | undefined
let changed = () => {}

/** Reads the saved logins. One that can't be read is asked for again. */
export async function open(credentials: Store) {
  store = credentials
  proxies.clear()
  attempts.clear()
  closed.clear()
  const saved = Option.getOrElse(decode(await credentials.read().catch(() => undefined)), () => ({}))
  for (const [address, login] of Object.entries(saved)) proxies.set(address, { login, refused: false })
}

/** Calls `listener` when the desktop has something new to show. */
export const listen = (listener: () => void) => void (changed = listener)

/** The login to send to a proxy. */
export function get(address: string) {
  const proxy = proxies.get(address)
  return proxy?.refused ? undefined : proxy?.login
}

/** The same, after trying it once: a company can count each request with a wrong password as a failed sign-in. */
export async function ready(address: string, attempt: Attempt) {
  attempts.set(address, attempt)
  await check(address)
  return get(address)
}

function check(address: string) {
  const [proxy, login] = [proxies.get(address), get(address)]
  if (!proxy || !login) return
  // Without an answer, the next request tries again.
  const again = () => (proxy.trial = undefined)
  return (proxy.trial ??= attempts
    .get(address)?.(login)
    .then((ok) => ok || refuse(address, login), again))
}

/** A proxy asked for a login after a request that was sent with `sent`. Returns whether it refused one. */
export function refuse(address: string, sent: Login | undefined) {
  const proxy = proxies.get(address)
  // The user changed it while the request was on its way.
  if (proxy?.login && !proxy.refused && proxy.login !== sent) return false
  const asks = closed.has(address) ? undefined : (proxy?.asks ?? ++questions)
  const next = { login: proxy?.login, refused: proxy?.login !== undefined, asks }
  proxies.set(address, next)
  if (proxy?.refused !== next.refused || proxy.asks !== next.asks) changed()
  return next.refused
}

export async function save(address: string, login: Login) {
  await write(address, login)
  closed.delete(address)
  void check(address)
}

export async function remove(address: string) {
  const asked = proxies.get(address)?.asks !== undefined
  await write(address)
  if (asked) closed.add(address)
}

async function write(address: string, login?: Login) {
  if (!store) throw new Error("Credential store unavailable")
  const logins = [...proxies].flatMap(([other, proxy]) =>
    other !== address && proxy.login ? [[other, proxy.login] as const] : [],
  )
  await store.save(JSON.stringify(Object.fromEntries(login ? [...logins, [address, login]] : logins)))
  // Only this one: another proxy may have refused its login in the meantime.
  if (login) proxies.set(address, { login, refused: false })
  if (!login) proxies.delete(address)
  changed()
}

/** The user closed the question, so it doesn't come back by itself. */
export function close(address: string) {
  const proxy = proxies.get(address)
  if (proxy?.asks === undefined) return
  closed.add(address)
  proxies.set(address, { ...proxy, asks: undefined })
  changed()
}

/** The user is connecting, so ask again if a proxy still needs it. */
export const reopen = () => closed.clear()

const Answer = Schema.Union([
  Schema.Struct({ action: Schema.Literal("save"), address: Schema.String, username: Schema.String }),
  Schema.Struct({ action: Schema.Literals(["remove", "close"]), address: Schema.String }),
])

/** What the user did in the desktop. */
export async function answer(password: string, input: unknown) {
  const answer = Schema.decodeUnknownSync(Answer)(input)
  if (answer.action === "save") return save(answer.address, { username: answer.username, password })
  if (answer.action === "remove") return remove(answer.address)
  close(answer.address)
}

/** What the desktop may show: never the password. */
export const list = () =>
  [...proxies].map(([address, proxy]) => ({
    address,
    ...(proxy.login && { username: proxy.login.username }),
    refused: proxy.refused,
    ...(proxy.asks !== undefined && { asks: proxy.asks }),
  }))
