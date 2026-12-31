import { authenticate } from "@opencode/core/plugin/provider/cohere-north-auth"
import { discover, probe } from "@opencode/core/plugin/provider/cohere-north-discovery"
import { accountModels } from "@opencode/core/plugin/provider/account-model-discovery"
import { Credential } from "@opencode/core/credential"
import { Installation } from "@opencode/core/diligence/installation"
import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { it } from "../lib/effect"

const base = "https://north.example/prefix/api"
const email = "user@example.invalid"
const password = "  secret password\t "
const token = "synthetic-north-token"
const user = {
  id: "account-37",
  email,
  first_name: "Test",
  last_name: "User",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
}

function fixture(...replies: (Response | Error | Promise<Response>)[]) {
  const sent: Request[] = []
  const handle = Object.assign(
    async (url: Request | string | URL, init?: RequestInit) => {
      sent.push(new Request(String(url), init))
      const reply = replies.shift()
      if (reply instanceof Error) throw reply
      if (!reply) throw new Error("unexpected request")
      return reply
    },
    { preconnect: fetch.preconnect },
  )
  return {
    sent,
    models: discover("https://north.example/api", token).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, handle),
    ),
    run: (url: string, secret: string, address?: string) =>
      authenticate(url, secret, address).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, handle),
      ),
  }
}

it.effect("a pasted token only fetches the current user on the selected North deployment", () =>
  Effect.gen(function* () {
    const log = fixture(Response.json(user))
    expect(yield* log.run(base, token)).toEqual({ token, userID: user.id })
    expect(log.sent.map((r) => [r.method, r.url, r.headers.get("authorization"), r.redirect])).toEqual([
      ["GET", base + "/v1/users/me", "Bearer " + token, "error"],
    ])
    expect(log.sent[0].headers.get("content-type")).toBe("application/json")
  }),
)

it.effect("sign-in sends the exact password once, then authenticates with only the returned token", () =>
  Effect.gen(function* () {
    const log = fixture(Response.json({ token, id: "untrusted-id", access_token: "other" }), Response.json(user))
    const url = "https://other.example:8443/tenant/a/api"
    expect(yield* log.run(url, password, email)).toEqual({ token, userID: user.id })
    expect(log.sent.map((r) => [r.method, r.url, r.headers.get("authorization"), r.redirect])).toEqual([
      ["POST", url + "/v1/signin", null, "error"],
      ["GET", url + "/v1/users/me", "Bearer " + token, "error"],
    ])
    expect(log.sent[0].headers.get("content-type")).toBe("application/json")
    expect(yield* Effect.promise(() => log.sent[0].json())).toEqual({ email, password })
    expect(log.sent[1].body).toBeNull()
  }),
)

it.effect("discovery uses the API base and JSON headers, including for an empty catalog", () =>
  Effect.gen(function* () {
    const log = fixture(Response.json({ data: [], next_token: null }))
    expect(yield* log.models).toEqual([])
    expect(log.sent.map((r) => [r.method, r.url, r.headers.get("authorization"), r.redirect])).toEqual([
      ["GET", "https://north.example/api/v2/models", "Bearer " + token, "error"],
    ])
    expect(log.sent[0].headers.get("content-type")).toBe("application/json")
  }),
)

it.effect("model discovery retains structured diagnostics without credentials or unrelated details", () =>
  Effect.gen(function* () {
    const log = fixture(
      Response.json(
        {
          error_code: "MODEL_DISCOVERY_FAILED",
          message: `Rejected Bearer ${token}`,
          details: {
            field_errors: [{ field: "cursor", message: "Invalid page", code: "invalid" }],
            input: "private value",
          },
        },
        { status: 400, headers: { "x-request-id": "model-request" } },
      ),
    )
    const error = yield* Effect.flip(log.models)
    expect(error.message).toContain("North model discovery failed (HTTP 400).")
    expect(error.message).toContain("MODEL_DISCOVERY_FAILED: Rejected Bearer [redacted]")
    expect(error.message).toContain("cursor: Invalid page (invalid)")
    expect(error.message).toContain("Request ID: model-request")
    expect(error.message).not.toContain(token)
    expect(error.message).not.toContain("private value")
  }),
)

it.effect("North distinguishes bad credentials, insufficient permission and missing paths without probing", () =>
  Effect.gen(function* () {
    for (const [status, guidance] of [
      [401, /credential/i],
      [403, /permission/i],
      [404, /deployment/i],
    ] as const) {
      const log = fixture(...Array.from({ length: 3 }, () => new Response(token, { status })))
      for (const failure of [
        Effect.flip(log.run(base, password, email)),
        Effect.flip(log.run(base, token)),
        Effect.flip(log.models),
      ]) {
        const error = yield* failure
        expect(error.message).toContain(String(status))
        expect(error.message).toMatch(guidance)
        expect(error.message).not.toContain(token)
      }
      expect(log.sent).toHaveLength(3)
    }
  }),
)

it.effect("invalid credentials never reach North and a blank email never selects token mode", () =>
  Effect.gen(function* () {
    const log = fixture()
    for (const attempt of [
      log.run(base, password, ""),
      log.run(base, token, "  "),
      log.run(base, "", email),
      log.run(base, "  "),
      log.run(base, "token\r\nother"),
    ])
      yield* Effect.flip(attempt)
    expect(log.sent).toHaveLength(0)
  }),
)

it.effect("a failed or malformed sign-in stops before identity lookup and cannot expose the exchange", () =>
  Effect.gen(function* () {
    const echoed = fixture(Response.json({ token: "reflected-password" }), Response.json(user))
    yield* echoed.run(base, "reflected-password", email).pipe(Effect.flip)
    expect(echoed.sent).toHaveLength(1)
    const details = [email, password, token, "upstream-detail"].join(" ")
    for (const reply of [
      Response.json({ token, details }, { status: 401 }),
      Response.redirect("https://other.example/", 307),
      Response.json({ access_token: token, details }),
      Response.json({ token: " ", details }),
      Response.json({ token: "bad\nheader", details }),
      new Response(details),
      new Error(details),
    ]) {
      const log = fixture(reply)
      const error = yield* log.run(base, password, email).pipe(Effect.flip)
      expect(log.sent).toHaveLength(1)
      expect(error).toBeInstanceOf(Error)
      for (const value of [email, password.trim(), token, "upstream-detail"]) {
        expect(Bun.inspect(error)).not.toContain(value)
      }
    }
  }),
)

it.effect("both methods require a successful current-user response with a stable ID and omit error details", () =>
  Effect.gen(function* () {
    for (const address of [undefined, email]) {
      for (const reply of [
        Response.json(user, { status: 403 }),
        Response.redirect("https://other.example/", 302),
        Response.json({ email, user_id: user.id }),
        Response.json({ ...user, id: " " }),
        Response.json({ ...user, id: 23 }),
        new Response(token),
        new Error(token),
      ]) {
        const log = address ? fixture(Response.json({ token }), reply) : fixture(reply)
        const error = yield* log.run(base, address ? password : token, address).pipe(Effect.flip)
        expect(log.sent).toHaveLength(address ? 2 : 1)
        expect(error).toBeInstanceOf(Error)
        expect(Bun.inspect(error)).not.toContain(token)
        expect(Bun.inspect(error)).not.toContain(email)
      }
    }
  }),
)

it.effect("North authentication times out when either request stalls", () =>
  Effect.gen(function* () {
    for (const [index, log] of [
      fixture(new Promise<Response>(() => {})),
      fixture(Response.json({ token }), new Promise<Response>(() => {})),
    ].entries()) {
      const job = yield* log.run(base, password, email).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust("30 seconds")
      expect((yield* Fiber.join(job)).message).toContain("timed out")
      expect(log.sent).toHaveLength(index + 1)
    }
  }),
)

it.effect("connecting says when this computer's proxy is why the provider can't be reached", () =>
  Effect.gen(function* () {
    const proxy = new Installation.ProxyError(
      "Can't connect to this computer's proxy.",
      "ECONNREFUSED",
      new Error("refused"),
    )
    const send = Object.assign(() => Promise.reject(proxy), { preconnect: fetch.preconnect })
    const failures = Effect.all([
      Effect.flip(authenticate(base, token)),
      Effect.flip(discover(base, token)),
      Effect.flip(probe(base, token, "model")),
      Effect.flip(accountModels("openai", "synthetic")),
      Effect.flip(
        accountModels("openrouter", "synthetic", {
          providerID: "openrouter",
          baseURL: "https://openrouter.ai/api/v1",
          credentialID: Credential.ID.make("cred_proxy"),
          method: "key",
          identity: "synthetic",
        }),
      ),
    ]).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, send))
    expect((yield* failures).map((error) => error.message)).toEqual(Array(5).fill(proxy.message))
    // Any other failure keeps the advice for that step.
    expect(yield* Effect.flip(fixture(new Error("socket detail")).run(base, token))).toHaveProperty(
      "message",
      "Cannot reach Cohere North. Check the HTTPS deployment base.",
    )
  }),
)
