export * as ModelChoices from "./model-choices.js"

import path from "node:path"
import { Document, Info } from "@opencode/schema/config"
import { AbsolutePath } from "@opencode/schema/schema"

// OpenCode's Settings → Roles: its two helpers and chat titles.
const roles = ["general", "explore", "title"]

/** The file OpenCode's Settings → Roles writes, in the installation's own profile. */
export const file = (config: string) => AbsolutePath.make(path.resolve(config, "opencode.jsonc"))

/** Only the chosen models. Nothing else in the file can configure the installed app. */
export const only = (document: Document) =>
  new Document({
    ...document,
    info: new Info({
      agents: Object.fromEntries(
        Object.entries(document.info.agents ?? {}).flatMap(([id, agent]) =>
          roles.includes(id) && agent.model ? [[id, { model: agent.model }]] : [],
        ),
      ),
    }),
  })
