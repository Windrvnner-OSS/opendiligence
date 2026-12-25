export * as WindowsSignIn from "./windows-sign-in"

import { dlopen, ptr } from "bun:ffi"
import { once } from "node:events"
import net, { type Socket } from "node:net"
import tls from "node:tls"

/** One sign-in. Takes the proxy's last challenge and gives the next message for it, or nothing if Windows can't. */
export type Start = (scheme: string, host: string) => { next(challenge?: string): string | undefined; close(): void }

/** The sign-in to use of those a proxy offers. Windows picks Kerberos or NTLM for the first. */
export const scheme = (methods: string) =>
  ["Negotiate", "NTLM"].find((name) => new RegExp(`(^|,)\\s*${name}\\b`, "i").test(methods))

/**
 * Opens a connection through an HTTP proxy as the user who is signed in to Windows. This takes several steps on one
 * connection, which Bun's `fetch` can't do. Without a connection, gives the HTTP status that says why.
 */
export const open = (scheme: string, start: Start) => async (proxy: URL, host: string, port: number) => {
  const secure = proxy.protocol === "https:"
  const name = proxy.hostname.replace(/^\[|\]$/g, "")
  const to = { host: name, port: Number(proxy.port) || (secure ? 443 : 80) }
  const socket = secure ? tls.connect({ ...to, servername: net.isIP(name) ? undefined : name }) : net.connect(to)
  const gone = new AbortController()
  socket.on("error", () => {}).once("close", () => gone.abort())
  socket.setTimeout(15_000, () => socket.destroy())
  const session = start(scheme, name)
  const sign = async (challenge?: string): Promise<Socket | number> => {
    const token = session.next(challenge)
    if (!token) return 407
    socket.write(
      `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: Keep-Alive\r\nProxy-Authorization: ${scheme} ${token}\r\n\r\n`,
    )
    const answer = await read(socket, gone.signal)
    if (answer.status === 200) return socket.setTimeout(0)
    if (answer.status !== 407) return 502
    const next = answer.head.match(new RegExp(`^Proxy-Authenticate: *${scheme} +(\\S+)`, "im"))?.[1]
    return next ? sign(next) : 407
  }
  const opened = await once(socket, secure ? "secureConnect" : "connect", { signal: gone.signal })
    .then(() => sign())
    .catch(() => 504)
  session.close()
  if (typeof opened === "number") socket.destroy()
  return opened
}

/** Reads one answer of the proxy, and leaves what follows it on the connection. */
async function read(socket: Socket, signal: AbortSignal) {
  const more = async (data: Buffer): Promise<Buffer> => {
    const chunk: Buffer | null = socket.read()
    if (chunk) return Buffer.concat([data, chunk])
    await once(socket, "readable", { signal })
    return more(data)
  }
  let data: Buffer = Buffer.alloc(0)
  while (!data.includes("\r\n\r\n")) data = await more(data)
  const start = data.indexOf("\r\n\r\n") + 4
  const head = data.toString("latin1", 0, start)
  const status = Number(head.split(" ")[1])
  const end = start + (status === 200 ? 0 : Number(head.match(/^Content-Length: *(\d+)/im)?.[1] ?? 0))
  while (data.length < end) data = await more(data)
  if (data.length > end) socket.unshift(data.subarray(end))
  return { status, head }
}

const SECPKG_CRED_OUTBOUND = 2
const SECBUFFER_TOKEN = 2

/** Asks Windows itself (SSPI), so the app never sees a password. */
export const start: Start = (scheme, host) => {
  const secur32 = dlopen("secur32.dll", {
    AcquireCredentialsHandleW: {
      args: ["ptr", "ptr", "u32", "ptr", "ptr", "ptr", "ptr", "ptr", "ptr"],
      returns: "i32",
    },
    InitializeSecurityContextW: {
      args: ["ptr", "ptr", "ptr", "u32", "u32", "u32", "ptr", "u32", "ptr", "ptr", "ptr", "ptr"],
      returns: "i32",
    },
    DeleteSecurityContext: { args: ["ptr"], returns: "i32" },
    FreeCredentialsHandle: { args: ["ptr"], returns: "i32" },
  })
  const wide = (text: string) => Buffer.from(text + "\0", "utf16le")
  const [credentials, context, expiry, flags] = [16, 16, 8, 4].map((size) => Buffer.alloc(size))
  const acquired =
    secur32.symbols.AcquireCredentialsHandleW(
      null,
      wide(scheme),
      SECPKG_CRED_OUTBOUND,
      null,
      null,
      null,
      null,
      credentials,
      expiry,
    ) === 0
  let started = false
  // A SecBufferDesc with one SecBuffer. The buffers are returned too, so that they stay in memory.
  const token = (data: Buffer) => {
    const [entry, list] = [Buffer.alloc(16), Buffer.alloc(16)]
    entry.writeUInt32LE(data.length, 0)
    entry.writeUInt32LE(SECBUFFER_TOKEN, 4)
    entry.writeBigUInt64LE(BigInt(ptr(data)), 8)
    list.writeUInt32LE(1, 4)
    list.writeBigUInt64LE(BigInt(ptr(entry)), 8)
    return { data, entry, list }
  }
  return {
    next(challenge) {
      if (!acquired) return
      const input = challenge ? token(Buffer.from(challenge, "base64")) : undefined
      const output = token(Buffer.alloc(65_536))
      const status = secur32.symbols.InitializeSecurityContextW(
        credentials,
        started ? context : null,
        wide("HTTP/" + host),
        0,
        0,
        0,
        input?.list ?? null,
        0,
        context,
        output.list,
        flags,
        expiry,
      )
      if (status < 0) return
      started = true
      return output.data.toString("base64", 0, output.entry.readUInt32LE(0))
    },
    close() {
      if (started) secur32.symbols.DeleteSecurityContext(context)
      if (acquired) secur32.symbols.FreeCredentialsHandle(credentials)
      secur32.close()
    },
  }
}
