export * as NorthTools from "./north-tools.js"

import { Hash } from "@opencode/util/hash"
import { Effect, Schema } from "effect"
import type { KV } from "../kv.js"
import { Installation } from "./installation.js"

// Keep consent across token renewal, never across deployments, accounts or reinstallations.
export function preference() {
  const marker = Installation.current()
  const login = marker?.connection
  if (!marker || login?.providerID !== "cohere-north") return
  return `diligence.north-integrations:${marker.id}:${Hash.sha256(JSON.stringify([login.baseURL, login.northAccount]))}`
}

export const additional = Effect.fnUntraced(function* (kv: KV.Interface) {
  const at = preference()
  return !!at && (yield* kv.get(at)) === true
})

// Match only the internal name from North's hosted definition. Web pages are a project setting.
export function permitted(name: string, additional: boolean, web: boolean) {
  if (name === "my_drive" || name === "python_interpreter") return true
  if (name === "web_tools" || name === "web_search") return additional && web
  return additional
}

// Temporary exclusions only narrow the definitions that already passed discovery and project permissions.
export const Disabled = Schema.Struct({
  local: Schema.Boolean,
  hosted: Schema.Boolean,
  functions: Schema.Array(Schema.NonEmptyString),
  north: Schema.Array(Schema.NonEmptyString),
})
const Definition = Schema.Struct({
  group: Schema.Literals(["local", "hosted"]),
  name: Schema.String,
  definition: Schema.String,
  sent: Schema.optionalKey(Schema.Int),
})
export const Snapshot = Schema.Struct({
  disabled: Disabled,
  captured: Schema.Boolean,
  tools: Schema.Array(Definition),
})

// The settings worker and chat can be in different project locations. Keep only this installation's latest
// definitions in the desktop process, never a request, its headers, or its messages.
let current: { key: string; disabled: typeof Disabled.Type; tools: readonly (typeof Definition.Type)[] } | undefined
export function diagnostics(key: string) {
  if (current?.key !== key)
    current = { key, disabled: { local: false, hosted: false, functions: [], north: [] }, tools: [] }
  return current
}
