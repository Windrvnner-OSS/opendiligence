// A test proxy that takes only NTLM and checks the answer itself against a known password (MS-NLMP 3.3.2).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import net from "node:net"

const md4 = (data: Buffer) => createHash("md4").update(data).digest()
const hmac = (key: Buffer, data: Buffer) => createHmac("md5", key).update(data).digest()
const wide = (text: string) => Buffer.from(text, "utf16le")
export const key = (user: string, domain: string, password: string) =>
  hmac(md4(wide(password)), wide(user.toUpperCase() + domain))

/** The proxy's challenge (type 2). */
export function challenge(nonce: Buffer) {
  const name = wide("TESTPROXY")
  const pair = (id: number, value: Buffer) => {
    const head = Buffer.alloc(4)
    head.writeUInt16LE(id, 0)
    head.writeUInt16LE(value.length, 2)
    return Buffer.concat([head, value])
  }
  const info = Buffer.concat([pair(2, name), pair(1, name), pair(0, Buffer.alloc(0))])
  const message = Buffer.alloc(56)
  message.write("NTLMSSP\0", 0, "latin1")
  message.writeUInt32LE(2, 8)
  message.writeUInt16LE(name.length, 12)
  message.writeUInt16LE(name.length, 14)
  message.writeUInt32LE(56, 16)
  // Unicode, target name, NTLM, always sign, target type server, extended session security, target info, version, 128 bit
  message.writeUInt32LE((0x1 | 0x4 | 0x200 | 0x8000 | 0x20000 | 0x80000 | 0x800000 | 0x2000000 | 0x20000000) >>> 0, 20)
  nonce.copy(message, 24)
  message.writeUInt16LE(info.length, 40)
  message.writeUInt16LE(info.length, 42)
  message.writeUInt32LE(56 + name.length, 44)
  Buffer.from([10, 0, 0, 0, 0, 0, 0, 15]).copy(message, 48)
  return Buffer.concat([message, name, info])
}

/** Who signed in (type 3), or undefined when the password is wrong. */
export function verify(message: Buffer, nonce: Buffer, password: string) {
  const field = (at: number) => message.subarray(message.readUInt32LE(at + 4), message.readUInt32LE(at + 4) + message.readUInt16LE(at))
  const [answer, domain, user] = [field(20), field(28).toString("utf16le"), field(36).toString("utf16le")]
  if (answer.length < 44) return
  const proof = hmac(key(user, domain, password), Buffer.concat([nonce, answer.subarray(16)]))
  return timingSafeEqual(proof, answer.subarray(0, 16)) ? `${domain}\\${user}` : undefined
}

export const serve = (port: number, password: string) =>
  net
    .createServer((socket) => {
      const nonce = randomBytes(8)
      socket.on("error", () => {}).on("data", (data) => {
        const token = data.toString("latin1").match(/^Proxy-Authorization: NTLM (\S+)/im)?.[1]
        const refuse = (value: string) =>
          socket.write(`HTTP/1.1 407 Sign in\r\nProxy-Authenticate: ${value}\r\nProxy-Connection: keep-alive\r\nContent-Length: 4\r\n\r\nnope`)
        console.log(`proxy: ${token ? "message " + Buffer.from(token, "base64").readUInt32LE(8) : "no sign-in"}`)
        if (!token) return refuse("NTLM")
        const message = Buffer.from(token, "base64")
        if (message.readUInt32LE(8) === 1) return refuse("NTLM " + challenge(nonce).toString("base64"))
        const who = verify(message, nonce, password)
        if (!who) return refuse("NTLM")
        console.log(`proxy: signed in as ${who}`)
        // Every site is the local test server.
        const site = net.connect(Number(process.env.SITE_PORT), "127.0.0.1", () => {
          socket.removeAllListeners("data")
          socket.write("HTTP/1.1 200 Connected\r\n\r\n")
          socket.pipe(site).on("error", () => {}).pipe(socket)
        })
      })
    })
    .listen(port, "127.0.0.1")

if (import.meta.main) serve(Number(process.argv[2]), process.env.PROXY_TEST_PASSWORD!)
