export * as ContentFree from "./content-free.js"

import { Cause } from "effect"

// What a log line may say when the log must hold no document text, prompts, answers or keys. A provider can repeat a
// prompt or a key in its error, so an error keeps its type, code, HTTP status and stack, never its message. Of the
// other fields, text stays only under names that hold an identifier, a kind or a place.
const NAMES =
  /(?:^|\.)(?:id|\w*ID|run|ref|timestamp|level|kind|type|code|method|url|route|endpoint|path|directory|file|filepath|cwd|migration|provider|operation|backend|role)$/

export function text(key: string, value: unknown) {
  if (value === undefined || value === null || typeof value === "number" || typeof value === "boolean") return value
  if (Cause.isCause(value)) return cause(value)
  if (value instanceof Error) return error(value, value)
  if (typeof value !== "string" || !NAMES.test(key)) return "[omitted]"
  // A search holds what the user typed.
  return /(?:url|route)$/.test(key) ? value.split("?")[0] : value
}

export function cause(input: Cause.Cause<unknown>) {
  const pretty = Cause.prettyErrors(input)
  const failures = input.reasons.flatMap((reason) => {
    if (reason._tag === "Interrupt") return []
    return [reason._tag === "Die" ? reason.defect : reason.error]
  })
  if (failures.length === 0) return "Interrupted"
  return failures.map((failure, index) => error(failure, pretty[index])).join("\n")
}

function error(input: unknown, traced: Error | undefined) {
  return [chain(input).join(" < "), ...frames(traced)].join("\n")
}

function chain(input: unknown, depth = 0): string[] {
  if (depth === 8 || input === undefined || input === null) return []
  if (Cause.isCause(input)) {
    const reason = input.reasons.find((item) => item._tag !== "Interrupt")
    return reason ? chain(reason._tag === "Die" ? reason.defect : reason.error, depth + 1) : ["Interrupted"]
  }
  if (typeof input !== "object") return [typeof input]
  const field = (name: string): unknown => Reflect.get(input, name)
  const http = field("http")
  const details = {
    code: field("code"),
    errno: field("errno"),
    status: field("status") ?? (typeof http === "object" && http !== null ? Reflect.get(http, "status") : undefined),
  }
  const reason = field("reason")
  return [
    [
      word(field("_tag")) ?? word(field("name")) ?? "Error",
      ...Object.entries(details).flatMap(([key, value]) => (word(value) === undefined ? [] : [`${key}=${value}`])),
    ].join(" "),
    ...chain(field("cause") ?? (typeof reason === "object" ? reason : undefined), depth + 1),
  ]
}

// A type or a code is one word. A provider can send anything as its code.
function word(value: unknown) {
  if (typeof value === "number") return String(value)
  if (typeof value === "string" && /^[A-Za-z][\w./-]{0,63}$/.test(value)) return value
}

// The message stands before the frames and can have lines that look like one.
function frames(input: Error | undefined) {
  if (!input?.stack) return []
  const start = input.stack.indexOf(input.message)
  if (start === -1) return []
  return input.stack
    .slice(start + input.message.length)
    .split("\n")
    .filter((line) => /^\s+at \S/.test(line))
    .slice(0, 30)
}
