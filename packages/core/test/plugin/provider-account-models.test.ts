import { expect, test } from "bun:test"
import { Context, Effect } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { AccountModelsPlugin } from "@opencode/core/plugin/provider/account-models"
import { accountModels } from "@opencode/core/plugin/provider/account-model-discovery"
import { Provider } from "@opencode/core/provider"
import { installation, runInstalled } from "../fixture/installed"
import { drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

// Discovery and its ten-minute check differ by connection, and only the installed app saves one.
test.each(["openai", "custom", "cohere-north"])(
  "%s keeps its models when a check of the list fails",
  async (scenario) => {
    await using app = await installation()
    await runInstalled(app.file, ["./test/diligence/model-list.ts"], { env: { ...process.env, SCENARIO: scenario } })
  },
)

it.effect("a server without an installation keeps OpenCode's own list for an API key", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const integrations = yield* Integration.Service
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const plugin = yield* Plugin.Service
    const host = yield* PluginHost.make(plugin, "test")
    const integrationID = Integration.ID.make("openai")
    yield* integrations.transform((editor) => editor.method.update({ integrationID, method: { type: "key" } }))
    yield* providers.transform((editor) => {
      editor.update(Provider.ID.openai, (provider) => {
        provider.integrationID = integrationID
      })
      for (const id of ["listed", "excluded"]) editor.models.update(Provider.ID.openai, Model.ID.make(id), () => {})
    })
    const requests: string[] = []
    const http = HttpClient.make((request) => {
      requests.push(request.url)
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ data: [{ id: "listed" }] })))
    })
    const saved = yield* credentials.create({
      integrationID,
      value: Credential.Key.make({ type: "key", key: "synthetic" }),
    })
    yield* AccountModelsPlugin.effect(host).pipe(Effect.provideService(HttpClient.HttpClient, http))
    // A regular server has no Rune installation and must reject manual entry before sending anything.
    expect((yield* integrations.get(integrationID))?.metadata?.installation).toBeUndefined()
    const manual = integrations.connection.key({ integrationID, key: "synthetic", model: "unknown" })
    expect((yield* Effect.result(manual))._tag).toBe("Failure")
    yield* drain
    expect(yield* models.available()).toHaveLength(2)
    expect(requests).toEqual([])
    yield* credentials.remove(saved.id)
    expect(yield* models.available()).toHaveLength(0)
  }),
)

it.effect("discovery follows only Anthropic's cursor and cannot redirect credentials", () =>
  Effect.gen(function* () {
    const requests: { url: string; redirect?: string; headers: HttpClientRequest.HttpClientRequest["headers"] }[] = []
    const responses = [
      { data: [{ id: "first" }], has_more: true, last_id: "a+b" },
      { data: [{ id: "second" }], has_more: false },
      { data: [{ id: "approved" }] },
    ]
    const http = HttpClient.make((request, url, _, fiber) => {
      const init = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)
      requests.push({ url: url.href, redirect: init?.redirect, headers: request.headers })
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(responses.shift())))
    })
    const check = (id: string) =>
      accountModels(id, "synthetic").pipe(Effect.provideService(HttpClient.HttpClient, http))
    expect(yield* check("anthropic")).toEqual(new Set(["first", "second"]))
    expect(yield* check("opencode")).toEqual(new Set(["approved"]))
    expect(requests.map((request) => request.url)).toEqual([
      "https://api.anthropic.com/v1/models",
      "https://api.anthropic.com/v1/models?after_id=a%2Bb",
      "https://opencode.ai/inference/v1/models",
    ])
    expect(requests.every((request) => request.redirect === "error")).toBe(true)
    expect(requests[0]?.headers["x-api-key"]).toBe("synthetic")
    expect(requests[0]?.headers["anthropic-version"]).toBe("2023-06-01")
    expect(requests[2]?.headers.authorization).toBe("Bearer synthetic")
  }),
)

it.effect("MiniMax lists models at its OpenAI-style address", () =>
  Effect.gen(function* () {
    const requests: { url: string; authorization?: string }[] = []
    const http = HttpClient.make((request, url) => {
      requests.push({ url: url.href, authorization: request.headers.authorization })
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ object: "list", data: [{ id: "MiniMax-M3" }] })),
      )
    })
    for (const [providerID, baseURL] of [
      ["minimax", "https://api.minimax.io"],
      ["minimax-coding-plan", "https://api.minimax.io/anthropic/v1"],
      ["minimax-cn", "https://api.minimax.cn/anthropic/v1"],
    ] as const)
      expect(
        yield* accountModels(providerID, "synthetic", {
          providerID,
          baseURL,
          method: "key",
          credentialID: Credential.ID.create(),
          identity: "synthetic",
        }).pipe(Effect.provideService(HttpClient.HttpClient, http)),
      ).toEqual(new Set(["MiniMax-M3"]))
    expect(requests).toEqual([
      { url: "https://api.minimax.io/v1/models", authorization: "Bearer synthetic" },
      { url: "https://api.minimax.io/v1/models", authorization: "Bearer synthetic" },
      { url: "https://api.minimax.cn/v1/models", authorization: "Bearer synthetic" },
    ])
  }),
)

it.effect("discovery rejects invalid credentials, redirects and malformed lists without exposing details", () =>
  Effect.gen(function* () {
    for (const [status, body] of [
      [401, {}],
      [307, {}],
      [403, {}],
      [200, {}],
    ] as const) {
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ ...body, error: "synthetic" }, { status, headers: { location: "https://wrong.example" } }),
          ),
        ),
      )
      const error = yield* accountModels("openai", "synthetic").pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.flip,
      )
      expect(error.message).not.toContain("synthetic")
    }
  }),
)
