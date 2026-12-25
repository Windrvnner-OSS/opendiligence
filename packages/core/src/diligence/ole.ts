export * as Ole from "./ole.js"

/** Whether these bytes are an OLE file: an old Office format, or a password-protected new one. */
export const is = (bytes: Uint8Array) => bytes.length >= 512 && view(bytes).readUInt32BE(0) === 0xd0cf11e0

// Office keeps a protected .docx, .xlsx or .pptx inside an OLE file, as a stream with this name. An .xls stays an OLE
// file, and a FilePass record follows its first record, or the WriteProtect record after that. Streams start at
// multiples of 512 bytes.
const encrypted = Buffer.from("EncryptedPackage", "utf16le")
export function locked(bytes: Uint8Array) {
  if (!is(bytes)) return false
  const file = view(bytes)
  if (file.includes(encrypted)) return true
  for (let at = 512; at + 26 <= file.length; at += 512) {
    // BIFF8 workbook globals: record 0x0809, 16 bytes, version 0x0600, type 5.
    if (file.readUInt32BE(at) !== 0x09081000 || file.readUInt32BE(at + 4) !== 0x00060500) continue
    const next = file.readUInt16LE(at + 20) === 0x86 ? at + 24 : at + 20
    return file.readUInt16LE(next) === 0x2f
  }
  return false
}

const view = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
