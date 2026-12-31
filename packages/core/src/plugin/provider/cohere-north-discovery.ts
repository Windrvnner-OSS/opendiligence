import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Hash } from "@opencode/util/hash"
import { NorthTools } from "../../diligence/north-tools.js"
import type { KV } from "../../kv.js"
import { SharedCache } from "../../shared-cache.js"
import { Duration, Effect, Result, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Hosted, Reply } from "./cohere-north-chat.js"
import { send } from "./cohere-north-auth.js"

export const northModelsKey = (baseURL: string, id: string, key: string) =>
  `cohere-north:${baseURL}:${id}:${SharedCache.fingerprint(key)}`

export const providerID = Provider.ID.make("cohere-north")
export const retry = Duration.seconds(30)
const Summary = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  display_name: Schema.String,
  provider: Schema.Struct({ name: Schema.String, instance: Schema.String }),
  context_length: Schema.optional(Schema.NullOr(Schema.Int)),
  max_tokens: Schema.optional(Schema.NullOr(Schema.Int)),
  supported_parameters: Schema.optional(Schema.Array(Schema.String)),
})
const Page = Schema.Struct({ data: Schema.Array(Summary), next_token: Schema.optional(Schema.NullOr(Schema.String)) })

export const discover = Effect.fn("North.discover")(
  function* (baseURL: string, key: string) {
    const request = HttpClientRequest.get(`${baseURL}/v2/models`).pipe(
      HttpClientRequest.setHeader("Content-Type", "application/json"),
      HttpClientRequest.bearerToken(key),
    )
    const seen = new Set<string>()
    const all: (typeof Summary.Type)[] = []
    let cursor: string | null | undefined
    do {
      const next = cursor ? HttpClientRequest.setUrlParam(request, "next_token", cursor) : request
      const page: typeof Page.Type = yield* send(baseURL, next, {
        operation: "model discovery",
        schema: Page,
        invalid: "Invalid North model list.",
      })
      all.push(...page.data)
      cursor = page.next_token
      if (cursor && seen.has(cursor)) return yield* Effect.fail(new Error("North repeated a model list page."))
      if (cursor) seen.add(cursor)
    } while (cursor)

    // ModelSummary.id is unique, but Chat takes the model name and has no provider-instance selector.
    const names = Object.groupBy(all, (item) => item.name)
    const ids = Object.groupBy(all, (item) => item.id)
    const unique = all.filter((item) => names[item.name]?.length === 1 && ids[item.id]?.length === 1)
    if (all.length && !unique.length)
      return yield* Effect.fail(new Error("No unambiguous North Chat models are available."))
    return unique.map((item): Model.Info => {
      const model = Model.Info.default(providerID, Model.ID.make(item.id))
      return {
        ...model,
        modelID: Model.ID.make(item.name),
        name: `${item.display_name || item.name} (${item.provider.instance || item.provider.name})`,
        limit: { context: item.context_length || model.limit.context, output: item.max_tokens || model.limit.output },
        // strict_tools is the optional strict mode, not a flag for ordinary function calling.
        capabilities: {
          tools: true,
          input: item.supported_parameters?.includes("vision") ? ["text", "image"] : ["text"],
          output: ["text"],
        },
      }
    })
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(Object.assign(new Error("North model discovery timed out."), { transient: true })),
  }),
)

const hidden = { tools: [], stream: false, visibility: "hidden" }
const Conversation = Schema.Struct({ agent_id: Schema.NonEmptyString })
const Agent = Schema.Struct({
  tools: Schema.NullOr(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("north_tool"), north_tool: Hosted }),
        Schema.Struct({ type: Schema.Literal("function") }),
      ]),
    ),
  ),
})

/**
 * The account's default agent. North uses it for a message that names no agent, but no route says which one it is. The
 * conversation of one short hidden message does.
 */
export const defaultAgent = Effect.fn("North.defaultAgent")(
  function* (baseURL: string, key: string) {
    const sent = yield* send(
      baseURL,
      HttpClientRequest.post(`${baseURL}/v1/chat`).pipe(
        HttpClientRequest.bearerToken(key),
        HttpClientRequest.bodyJsonUnsafe({ ...hidden, messages: [{ role: "user", content: "Reply OK" }] }),
      ),
      { operation: "agent lookup", schema: Reply, invalid: "Invalid North reply." },
    )
    const conversation = yield* send(
      baseURL,
      HttpClientRequest.get(`${baseURL}/v1/conversations/${encodeURIComponent(sent.conversation_id)}`).pipe(
        HttpClientRequest.bearerToken(key),
      ),
      { operation: "agent lookup", schema: Conversation, invalid: "North did not name a default agent." },
    )
    return conversation.agent_id
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(Object.assign(new Error("North agent lookup timed out."), { transient: true })),
  }),
)

/** The tools North runs for an agent, such as connectors and MCP servers. */
export const agentTools = Effect.fn("North.agentTools")(
  function* (baseURL: string, key: string, agent: string) {
    const found = yield* send(
      baseURL,
      HttpClientRequest.get(`${baseURL}/v1/agents/${encodeURIComponent(agent)}`).pipe(
        HttpClientRequest.bearerToken(key),
      ),
      { operation: "tool discovery", schema: Agent, invalid: "Invalid North agent." },
    )
    return (found.tools ?? []).flatMap((tool) => (tool.type === "north_tool" ? [tool.north_tool] : []))
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(Object.assign(new Error("North tool discovery timed out."), { transient: true })),
  }),
)

// Cache discovery, never the permission decision. A Settings change applies on the next request.
export const chatTools = Effect.fn("North.chatTools")(function* (
  baseURL: string,
  id: string,
  key: string,
  kv: KV.Interface,
  cache: SharedCache.Interface,
  client: HttpClient.HttpClient,
  web: boolean,
) {
  const at = `north.default-agent:${Hash.sha256(JSON.stringify([baseURL, id]))}`
  const load = Effect.gen(function* () {
    const known = yield* kv.get(at)
    const agent = typeof known === "string" ? known : yield* defaultAgent(baseURL, key)
    const tools = yield* agentTools(baseURL, key, agent).pipe(Effect.tapError(() => kv.remove(at)))
    if (agent !== known) yield* kv.set(at, agent)
    return tools
  })
  const found = yield* cache
    .get({
      key: `${northModelsKey(baseURL, id, key)}:tools`,
      load: load.pipe(Effect.provideService(HttpClient.HttpClient, client)),
      failureInterval: (error) => ("transient" in error && error.transient ? retry : undefined),
      keep: () => false,
    })
    .pipe(Effect.result)
  if (Result.isFailure(found)) return { northTools: [], northDiscoveryFailed: true }
  const additional = yield* NorthTools.additional(kv)
  return {
    northTools: found.success.filter((tool) => NorthTools.permitted(tool.name, additional, web)),
    northAdditional: additional,
  }
})

/**
 * Checks a model ID the list could not confirm with one hidden, non-streaming `Reply OK`: no
 * history, files, tools, conversation reference or retry. Only a complete, nonblank answer passes.
 */
export const probe = Effect.fn("North.probe")(
  function* (baseURL: string, key: string, model: string) {
    const request = HttpClientRequest.post(`${baseURL}/v1/chat`).pipe(
      HttpClientRequest.bearerToken(key),
      HttpClientRequest.bodyJsonUnsafe({
        ...hidden,
        model,
        messages: [{ role: "user", content: "Reply OK" }],
      }),
    )
    const reply = yield* send(baseURL, request, {
      operation: "test message",
      schema: Reply,
      invalid: "Invalid North test reply.",
    })
    const text = reply.messages
      .filter((message) => message.role !== "tool" && !message.tool_call_id)
      .flatMap(({ content }) =>
        typeof content === "string" ? [content] : (content ?? []).map((p) => (p.type === "text" ? p.text : "")),
      )
      .join("")
      .trim()
    if (
      (reply.finish_reason !== undefined && reply.finish_reason !== "COMPLETE") ||
      reply.error ||
      reply.messages.some((m) => m.error) ||
      !text ||
      text === "Reply OK"
    )
      return yield* Effect.fail(
        new Error(`${model} did not return a complete reply. Check the model ID and try again.`),
      )
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(new Error("The North test message timed out.")),
  }),
)
