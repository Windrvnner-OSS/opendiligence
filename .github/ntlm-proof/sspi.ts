// Signs in to a proxy as the Windows user running this, through Windows' own SSPI. No password is asked or seen.
import { dlopen, ptr } from "bun:ffi"
import net from "node:net"

const secur32 = dlopen("secur32.dll", {
  AcquireCredentialsHandleW: { args: ["ptr", "ptr", "u32", "ptr", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  InitializeSecurityContextW: { args: ["ptr", "ptr", "ptr", "u32", "u32", "u32", "ptr", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  DeleteSecurityContext: { args: ["ptr"], returns: "i32" },
  FreeCredentialsHandle: { args: ["ptr"], returns: "i32" },
})
const wide = (text: string) => Buffer.from(text + "\0", "utf16le")
const OUTBOUND = 2
const TOKEN = 2

/** One sign-in. Each call takes the proxy's last token and returns the next one to send. */
export function session(scheme: string, host: string) {
  const [credentials, context, expiry, attributes] = [Buffer.alloc(16), Buffer.alloc(16), Buffer.alloc(8), Buffer.alloc(4)]
  const status = secur32.symbols.AcquireCredentialsHandleW(null, wide(scheme), OUTBOUND, null, null, null, null, credentials, expiry)
  if (status !== 0) throw new Error("AcquireCredentialsHandle " + (status >>> 0).toString(16))
  let started = false
  const buffer = (data: Buffer) => {
    const entry = Buffer.alloc(16)
    entry.writeUInt32LE(data.length, 0)
    entry.writeUInt32LE(TOKEN, 4)
    entry.writeBigUInt64LE(BigInt(ptr(data)), 8)
    const list = Buffer.alloc(16)
    list.writeUInt32LE(1, 4)
    list.writeBigUInt64LE(BigInt(ptr(entry)), 8)
    return { data, entry, list }
  }
  return {
    next(challenge?: string) {
      const input = challenge ? buffer(Buffer.from(challenge, "base64")) : undefined
      const output = buffer(Buffer.alloc(65_536))
      const result = secur32.symbols.InitializeSecurityContextW(
        credentials, started ? context : null, wide("HTTP/" + host), 0, 0, 0, input?.list ?? null, 0, context, output.list, attributes, expiry,
      )
      started = true
      if (result < 0) throw new Error("InitializeSecurityContext " + (result >>> 0).toString(16))
      return output.data.subarray(0, output.entry.readUInt32LE(0)).toString("base64")
    },
    close() {
      if (started) secur32.symbols.DeleteSecurityContext(context)
      secur32.symbols.FreeCredentialsHandle(credentials)
    },
  }
}

const [scheme, host, port] = process.argv.slice(2)
const socket = net.connect(Number(port), host)
const sign = session(scheme, host)
const send = (token?: string) =>
  socket.write(`CONNECT api.example.test:443 HTTP/1.1\r\nHost: api.example.test:443\r\n${token ? `Proxy-Authorization: ${scheme} ${token}\r\n` : ""}\r\n`)
let rounds = 0
socket.on("error", (error) => { console.log("socket", error.message); process.exit(1) }).on("connect", () => send()).on("data", (data) => {
  const text = data.toString("latin1")
  const line = text.split("\r\n")[0]
  const offered = text.match(new RegExp(`^Proxy-Authenticate: ${scheme}(?: (\\S+))?`, "im"))
  console.log(`${line} | challenge ${offered?.[1]?.length ?? 0} characters`)
  if (line.includes(" 200 ")) { console.log(text.split("\r\n\r\n")[1]); sign.close(); process.exit(0) }
  if (!offered || (rounds > 0 && !offered[1]) || ++rounds > 4) { console.log("REFUSED"); process.exit(2) }
  const start = performance.now()
  const token = sign.next(offered[1])
  console.log(`token ${rounds}: ${token.length} characters, type ${Buffer.from(token, "base64").toString("latin1", 0, 7) === "NTLMSSP" ? "NTLM " + Buffer.from(token, "base64").readUInt32LE(8) : "Negotiate"}, ${(performance.now() - start).toFixed(1)} ms`)
  send(token)
})
