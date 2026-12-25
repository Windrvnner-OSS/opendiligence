export * as InstructionDiscovery from "./instruction-discovery.js"

import { ephemeral, inventory } from "./event.js"

const Updated = ephemeral({ type: "instruction-discovery.updated", schema: {} })
export const Event = { Updated, Definitions: inventory(Updated) }
