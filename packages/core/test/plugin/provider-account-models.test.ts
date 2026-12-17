import { expect } from "bun:test"
import { Context, Deferred, Effect, Fiber } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { AccountModelsPlugin } from "@opencode/core/plugin/provider/account-models"
import { accountModels, DiscoveryUnavailable } from "@opencode/core/plugin/provider/account-model-discovery"
import { SharedCache } from "@opencode/core/shared-cache"
import { Provider } from "@opencode/core/provider"
import { drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

it.effect("only models listed for this API key can be selected, including after credential loss", () =>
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
      // A speed has its own picker ID and sends the provider's model ID.
      for (const id of ["listed", "excluded"])
        editor.models.update(Provider.ID.openai, Model.ID.make(`${id}-fast`), (model) => {
          model.modelID = Model.ID.make(id)
        })
    })
    const release = yield* Deferred.make<void>()
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        requests.push(request)
        yield* Deferred.await(release)
        const response =
          requests.length === 2
            ? new Response(null, { status: 403 })
            : Response.json({ data: [{ id: "listed" }, { id: "unknown" }] })
        return HttpClientResponse.fromWeb(request, response)
      }),
    )
    const saved = yield* credentials.create({
      integrationID,
      value: Credential.Key.make({ type: "key", key: "synthetic" }),
    })
    yield* AccountModelsPlugin.effect(host).pipe(Effect.provideService(HttpClient.HttpClient, http))
    expect(yield* models.available()).toHaveLength(0)
    yield* Deferred.succeed(release, undefined)
    yield* drain
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      method: "GET",
      url: "https://api.openai.com/v1/models",
      headers: { authorization: "Bearer synthetic" },
    })
    expect((yield* models.available()).map((model) => model.id).toSorted()).toEqual([
      Model.ID.make("listed"),
      Model.ID.make("listed-fast"),
    ])
    expect((yield* providers.snapshot()).available[0]?.sourceConnection?.type).toBe("credential")
    yield* TestClock.adjust(SharedCache.interval)
    yield* drain
    expect(yield* models.available()).toHaveLength(0)
    yield* TestClock.adjust(SharedCache.interval)
    yield* drain
    expect(yield* models.available()).toHaveLength(2)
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

it.effect("setup rejects invalid credentials, redirects, malformed or empty lists without exposing details", () =>
  Effect.gen(function* () {
    for (const [status, body] of [
      [401, {}],
      [307, {}],
      [200, { data: [] }],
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

it.effect("an unavailable list is told apart from a refusal, an empty grant and a partial list", () =>
  Effect.gen(function* () {
    const check = (reply: () => Response | Effect.Effect<never>) =>
      accountModels("openai", "synthetic").pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const response = reply()
            return response instanceof Response
              ? Effect.succeed(HttpClientResponse.fromWeb(request, response))
              : response
          }),
        ),
        Effect.flip,
      )
    for (const reply of [
      () => new Response(null, { status: 503 }),
      () => new Response(null, { status: 404 }),
      () => new Response(null, { status: 429 }),
      () => Response.json(null),
      () => Response.json({ data: null }),
      () => new Response("<html>", { status: 200 }),
    ])
      expect(yield* check(reply)).toBeInstanceOf(DiscoveryUnavailable)
    // A valid answer binds, whether it refuses the key, grants nothing or stops part of the way.
    for (const reply of [
      () => new Response(null, { status: 401 }),
      () => new Response(null, { status: 403 }),
      () => new Response(null, { status: 400 }),
      () => Response.json({ data: [] }),
      () => Response.json({ data: [{ id: "first" }], has_more: true }),
    ])
      expect(yield* check(reply)).not.toBeInstanceOf(DiscoveryUnavailable)
    const waiting = yield* check(() => Effect.never).pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("15 seconds")
    expect(yield* Fiber.join(waiting)).toBeInstanceOf(DiscoveryUnavailable)
  }),
)
