export * as ModelChoices from "./model-choices.js"

import path from "node:path"
import { parse } from "jsonc-parser"
import { AbsolutePath } from "@opencode/schema/schema"
import { isRecord } from "@opencode/util/record"

// OpenCode's Settings → Roles: its two helpers and chat titles.
const roles = ["general", "explore", "title"]

/** The file OpenCode's Settings → Roles writes, in the installation's own profile. */
export const file = (config: string) => AbsolutePath.make(path.resolve(config, "opencode.jsonc"))

/** Whether this is a model chosen in Settings → Roles. No other model setting counts in the installed app. */
export const chosen = (config: string, source: string | undefined, agent: string) =>
  source === file(config) && roles.includes(agent)

/** Whether a settings file holds nothing but models chosen in Settings → Roles. */
export const only = (text: string) => {
  const settings: unknown = parse(text)
  if (!isRecord(settings)) return false
  const { agents = {}, ...rest } = settings
  return (
    Object.keys(rest).length === 0 &&
    isRecord(agents) &&
    Object.entries(agents).every(
      ([id, agent]) => roles.includes(id) && isRecord(agent) && Object.keys(agent).every((key) => key === "model"),
    )
  )
}
