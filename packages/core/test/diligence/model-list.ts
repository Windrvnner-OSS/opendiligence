import { expect } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ModelsDevPlugin } from "@opencode/core/plugin/models-dev"
import { AccountModelsPlugin } from "@opencode/core/plugin/provider/account-models"
import { CohereNorthPlugin } from "@opencode/core/plugin/provider/cohere-north"
import { SharedCache } from "@opencode/core/shared-cache"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "../plugin/fixture"

const integrationID = Integration.ID.make(process.env.SCENARIO!)
const north = process.env.SCENARIO === "cohere-north"
const base = "https://company.example/v1"
const server = { status: 200, listed: ["our-model", "gpt-5.4"], lists: 0 }
const it = testEffect(
  makePluginTestLayer(undefined, undefined, [
    LayerNodePlatform.httpFetch.replace(
      LayerNodePlatform.fetchLayer(async (input, init) => {
        const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
        if (request.url.endsWith("/users/me")) return Response.json({ id: "user" })
        server.lists++
        if (server.status !== 200) return new Response(null, { status: server.status })
        const instance = { display_name: "Model", provider: { name: "local", instance: "Local" } }
        return Response.json({ data: server.listed.map((id) => ({ id, ...(north && { ...instance, name: id }) })) })
      }),
    ),
  ]),
)

it.effect("keeps the models of a saved connection when a check of its list fails", () =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const models = yield* Model.Service
    const host = yield* PluginHost.make(yield* Plugin.Service, "test")
    yield* ModelsDevPlugin.effect(host)
    yield* AccountModelsPlugin.effect(host)
    yield* CohereNorthPlugin.effect(host)
    const connect = Effect.fnUntraced(function* (key: string, answer?: Record<string, string>) {
      yield* integrations.connection.key({ integrationID, key, answer })
      yield* drain
    })
    const ids = models.available().pipe(Effect.map((all) => all.map((model) => String(model.id)).toSorted()))
    // Passes the next check. The timer is OpenCode's.
    const check = Effect.fnUntraced(function* (status: number) {
      server.status = status
      yield* TestClock.adjust(SharedCache.interval)
      yield* drain
    })
    yield* connect("first", north ? { baseURL: "https://company.example", authentication: "token" } : { baseURL: base })
    expect(server.lists).toBe(1)
    const listed = yield* ids

    if (integrationID === "openai") {
      // OpenCode's own list, not the one model of it this key may use. The provider refuses the others itself.
      expect(listed).toEqual(expect.arrayContaining(["gpt-5.4", "gpt-5.5"]))
      expect((yield* models.available()).every((model) => model.settings?.baseURL === base)).toBeTrue()
      for (const status of [503, 401]) yield* check(status)
      expect(server.lists).toBe(1)
      expect(yield* ids).toEqual(listed)
      server.status = 200
    }

    if (integrationID !== "openai") {
      expect(listed).toEqual(["gpt-5.4", "our-model"])
      // A 403 on the list says nothing about the chat route.
      for (const status of [503, 403]) {
        yield* check(status)
        expect(yield* ids).toEqual(listed)
      }
      yield* check(401)
      expect(yield* ids).toEqual([])
      yield* check(200)
      expect(yield* ids).toEqual(listed)
      expect(server.lists).toBe(5)
      // Another login never starts from this one's list.
      server.listed = ["gpt-5.4"]
      yield* connect("second")
      yield* check(503)
      expect(yield* ids).toEqual(["gpt-5.4"])
    }

    const active = yield* integrations.connection.active(integrationID)
    if (active?.type === "credential") yield* integrations.connection.remove(active.id)
    yield* drain
    expect(yield* ids).toEqual([])
  }),
)
