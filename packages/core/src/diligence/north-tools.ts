export * as NorthTools from "./north-tools.js"

import { Hash } from "@opencode/util/hash"
import { Effect } from "effect"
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
