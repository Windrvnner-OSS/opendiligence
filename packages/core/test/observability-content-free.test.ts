import { expect, test } from "bun:test"
import { AIError } from "@opencode/ai"
import { StepFailedError } from "@opencode/core/session/error"
import { ContentFree } from "@opencode/util/observability/content-free"
import { Cause } from "effect"

// Both classes give the provider's own text as their message.
test("a provider's failure is logged by type and status, without its text", () => {
  const provider = new AIError({ reason: new AIError.RateLimit({ message: "SECRET prompt", body: "SECRET", http: { url: "https://example.com", status: 429, headers: {} } }) })
  const step = new StepFailedError({
    error: { type: "provider.invalid-request", message: "SECRET prompt", status: 422, response: { body: "SECRET" } },
  })
  expect(provider.message).toContain("SECRET")
  expect(step.message).toContain("SECRET")
  const logged = ContentFree.cause(Cause.fail(provider)) + ContentFree.cause(Cause.fail(step))
  expect(logged).not.toContain("SECRET")
  expect(logged).toContain("AI.Error status=429 < RateLimit status=429")
  expect(logged).toContain("Session.StepFailedError < provider.invalid-request status=422")
  expect(ContentFree.text("message", provider.message)).toBe("[omitted]")
  expect(ContentFree.cause(Cause.fail({ _tag: "Refused", code: "sk-a1b2c3d4e5" }))).toBe("Refused")
})
