export * as NorthTools from "./cohere-north-tools.js"

import { Context } from "effect"

// AI folds tool definitions found in message history into a custom API's tool list, so the adapter
// cannot tell them from the current ones. Core names the local tools it allows for this one request.
export const Allowed = Context.Reference<ReadonlySet<string> | undefined>("opendiligence/NorthTools/Allowed", {
  defaultValue: () => undefined,
})
