import { expect, test } from "bun:test"
import { Refusal } from "@opencode/core/diligence/refusal"

test("a login is removed from what a provider says, also where it is encoded", () => {
  const key = 'sk+fixture/key"17'
  const refresh = "refresh-token-42"
  const forms = [
    key,
    JSON.stringify(key).slice(1, -1),
    encodeURIComponent(key),
    btoa(key),
    btoa(key + ":"),
    Buffer.from(key).toString("base64url"),
    refresh,
  ]
  for (const form of forms) {
    const said = Refusal.redact(`Your key ${form} is out of credit.`, [key, refresh])
    expect(said).toMatch(/^Your key \[redacted\].{0,4} is out of credit\.$/)
  }
  // One login can start with another, such as a refresh token that extends the access token.
  expect(Refusal.redact("Bad token fixture-extended.", ["fixture", "fixture-extended"])).toBe("Bad token [redacted].")
  expect(Refusal.redact("No access to this model.", [key, ""])).toBe("No access to this model.")
})
