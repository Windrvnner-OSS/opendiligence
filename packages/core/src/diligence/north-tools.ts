export * as NorthTools from "./north-tools.js"

import { Hash } from "@opencode/util/hash"
import { Effect, Option, Result, Schema } from "effect"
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
export const Settings = Schema.Struct({
  installation: Schema.String,
  disabled: Schema.optionalKey(Disabled),
  edit: Schema.optionalKey(
    Schema.Struct({ name: Schema.NonEmptyString, definition: Schema.optionalKey(Schema.String) }),
  ),
  reset: Schema.optionalKey(Schema.Boolean),
})
// North permits omitted or null descriptions and parameter maps. Leave the schema inside the map to North.
const Local = Schema.Struct({
  type: Schema.Literal("function"),
  function: Schema.Struct({
    name: Schema.NonEmptyString,
    description: Schema.optionalKey(Schema.NullOr(Schema.String)),
    parameters: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Json))),
  }),
})
const decodeLocal = Schema.decodeUnknownOption(Schema.fromJsonString(Local), { onExcessProperty: "error" })
const Definition = Schema.Struct({
  group: Schema.Literals(["local", "hosted"]),
  name: Schema.String,
  definition: Schema.String,
  original: Schema.optionalKey(Schema.String),
  override: Schema.optionalKey(Schema.String),
  sent: Schema.optionalKey(Schema.Int),
})
export const Snapshot = Schema.Struct({
  disabled: Disabled,
  captured: Schema.Boolean,
  modified: Schema.Int,
  tools: Schema.Array(Definition),
})

// The settings worker and chat can be in different project locations. Keep only this installation's latest
// definitions in the desktop process, never a request, its headers, or its messages.
const defaults = { local: false, hosted: false, functions: [], north: [] }
type State = {
  key: string
  disabled: typeof Disabled.Type
  tools: readonly (typeof Definition.Type)[]
  edits: Map<string, typeof Local.Type>
}
let current: State | undefined
export function diagnostics(key: string) {
  if (current?.key !== key) current = { key, disabled: defaults, tools: [], edits: new Map() }
  return current
}

export function configure(key: string, input: typeof Settings.Type) {
  const state = diagnostics(key)
  const edit = input.edit
  if (input.reset) {
    state.disabled = defaults
    state.edits.clear()
  } else if (edit) {
    if (edit.definition === undefined) state.edits.delete(edit.name)
    else {
      if (!state.tools.some((tool) => tool.group === "local" && tool.name === edit.name))
        return Result.fail("Choose an available local function. Refresh tools and try again.")
      const tool = Option.getOrUndefined(decodeLocal(edit.definition))
      if (!tool || tool.function.name !== edit.name)
        return Result.fail(
          "Keep the function type and name unchanged. Only edit description (text) and parameters (object). Both may be omitted or null.",
        )
      state.edits.set(edit.name, tool)
    }
  } else if (input.disabled) state.disabled = input.disabled
  // Applying or resetting an edit must not rewrite the displayed request.
  const tools = state.tools.map((tool) => {
    const edit = tool.group === "local" && state.edits.get(tool.name)
    return edit ? { ...tool, override: JSON.stringify(edit, null, 2) } : tool
  })
  return Result.succeed({ disabled: state.disabled, captured: tools.length > 0, modified: state.edits.size, tools })
}
