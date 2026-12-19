// Only the isolated diligence children receive a synthetic installation. No test
// credential store, marker path or client switch is compiled into the product.
import { Installation } from "@opencode/core/diligence/installation"
import { Hash } from "@opencode/util/hash"
import { readFileSync } from "node:fs"

if (process.env.SCENARIO === "setup") process.env.OPENCODE_CLIENT = "cli"
else delete process.env.OPENCODE_CLIENT
const file = process.env.OPENDILIGENCE_INSTALLATION
let receipt = file && Hash.sha256(readFileSync(file, "utf8"))
await Installation.protect(file, {
  read: async () => receipt,
  save: async (next) => {
    receipt = next
  },
})
