import { ManagedPolicy } from "/tmp/claude-0/s/702174507038/scratchpad/base/packages/core/src/managed-policy.ts"
const rules = [
  { action: "provider.use", resource: "*", effect: "deny" },
  { action: "provider.use", resource: "cohere-north", effect: "allow" },
  { action: "tool.use", resource: "edit:*", effect: "deny" },
  { action: "tool.use", resource: "shell:*", effect: "deny" },
] as const
for (const id of ["cohere-north", "openai", "anthropic", "opencode"]) console.log("provider", id, "->", ManagedPolicy.decision(rules, "provider.use", id))
for (const [action, resource] of [["edit", "/deal/model.xlsx"], ["shell", "rm -rf /deal"], ["read", "/deal/teaser.pdf"], ["grep", "EBITDA"]])
  console.log("tool", action, resource, "->", ManagedPolicy.toolPolicy(rules, { action, resources: [resource] })?.effect ?? "not blocked")
