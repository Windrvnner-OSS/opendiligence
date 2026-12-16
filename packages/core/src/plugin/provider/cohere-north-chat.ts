import {
  AIError,
  Api,
  HttpContext,
  type LanguageModel,
  type LLMRequest,
  Media,
  Message,
  Provider,
  StreamEvent,
} from "@opencode/ai/effect"
import { Effect, Option, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { normalizeNorthURL } from "./cohere-north-url.js"

const optionalText = Schema.optional(Schema.NullOr(Schema.String))
const TokenCounts = Schema.Struct({
  input_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
  output_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
})
const Usage = Schema.Struct({
  tokens: Schema.optional(Schema.NullOr(TokenCounts)),
  billed_units: Schema.optional(Schema.NullOr(TokenCounts)),
  cached_tokens: Schema.optional(Schema.NullOr(Schema.Int)),
})
const Call = Schema.Struct({
  type: Schema.optional(Schema.Literal("function")),
  state: Schema.optional(Schema.Literals(["pending", "pending_approval", "approved"])),
  // North's "id" is a database record, not the ID accepted in a tool result.
  tool_call_id: Schema.NonEmptyString,
  function: Schema.Struct({ name: Schema.NonEmptyString, arguments: optionalText }),
})
const Content = Schema.Union([
  Schema.String,
  Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      Schema.Struct({ type: Schema.Literal("thinking"), thinking: Schema.String }),
    ]),
  ),
])
const Reply = Schema.Struct({
  conversation_id: Schema.String,
  finish_reason: Schema.optional(Schema.String),
  messages: Schema.Array(
    Schema.Struct({
      // The response schema does not require a role. A top-level tool_call_id identifies a hosted result.
      role: Schema.optional(Schema.Literal("assistant")),
      tool_call_id: Schema.optional(Schema.Never),
      content: Schema.optional(Schema.NullOr(Content)),
      tool_calls: Schema.optional(Schema.NullOr(Schema.Array(Call))),
      error: optionalText,
    }),
  ),
  usage: Schema.optional(Schema.NullOr(Usage)),
  error: Schema.optional(Schema.NullOr(Schema.Struct({ error_code: Schema.String }))),
})

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      is_retryable: Schema.Boolean,
      details: Schema.optional(Schema.Struct({ retry_after_seconds: Schema.optional(Schema.Finite) })),
    }),
  ),
)

const invalid = (message: string) => new AIError({ reason: new AIError.InvalidRequest({ message }) })
const failed = (message: string) => new AIError({ reason: new AIError.InvalidOutput({ message }) })

const inlineImage = (media: Media.Asset) => {
  const image = media.kind === "image" && media.inline()
  return image
    ? Effect.succeed({ type: "image_url" as const, image_url: { url: image.dataUrl } })
    : Effect.fail(invalid("North accepts only inline images and text."))
}

const history = Effect.fnUntraced(function* (request: LLMRequest) {
  const messages: object[] = []
  if (request.system.length)
    messages.push({ role: "system", content: request.system.map((part) => part.text).join("\n\n") })
  for (const message of request.messages) {
    if (message.role === "tool") {
      for (const part of message.content) {
        const result = part.result
        const content =
          result.type === "content"
            ? yield* Effect.forEach(
                result.value,
                (item): Effect.Effect<object, AIError> =>
                  item.type === "text"
                    ? Effect.succeed({ type: "text", text: item.text })
                    : inlineImage(Media.fromToolFile(item)),
              )
            : typeof result.value === "string"
              ? result.value
              : JSON.stringify(result.value)
        messages.push({ role: "tool", tool_call_id: part.id, content })
      }
      continue
    }
    if (message.role === "assistant") {
      const calls = Message.toolCalls(message).map((call) => ({
        type: "function",
        tool_call_id: call.id,
        function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
      }))
      messages.push({
        role: "assistant",
        content: Message.text(message) || undefined,
        tool_calls: calls.length ? calls : undefined,
      })
      continue
    }
    const content: ({ type: "text"; text: string } | Effect.Success<ReturnType<typeof inlineImage>>)[] = []
    for (const part of message.content) {
      if (part.type === "text") content.push({ type: "text", text: part.text })
      if (part.type !== "media") continue
      content.push(yield* inlineImage(part.media))
    }
    messages.push({
      role: message.role,
      content: content.length === 1 && content[0].type === "text" ? content[0].text : content,
    })
  }
  return messages
})

const chat = Effect.fn("North.chat")(function* (request: LLMRequest, context: Api.Context) {
  const baseURL = normalizeNorthURL(request.model.api.baseURL)
  if (!baseURL || !context.apiKey) return yield* invalid("Restore the North connection before sending.")
  const choice = request.toolChoice
  const tools = request.tools.flatMap((tool) => {
    if (
      tool.type !== "tool" ||
      tool.native ||
      choice?.type === "none" ||
      (choice?.type === "tool" && choice.name !== tool.name)
    )
      return []
    return [
      { type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } },
    ]
  })
  const required = choice?.type === "tool" || choice?.type === "required"
  if (required && !tools.length) return yield* invalid("North needs the selected local tool to be available.")
  // The Chat request schema only admits stream=false. Hidden conversations persist, but their IDs are never reused.
  const body = {
    stream: false,
    visibility: "hidden",
    model: request.model.id,
    messages: yield* history(request),
    tools,
    tool_choice: required ? "REQUIRED" : undefined,
    max_tokens: request.maxTokens,
    temperature: request.temperature,
    p: request.topP,
    k: request.topK,
    seed: request.seed,
    stop_sequences: request.stop,
  }
  const response = yield* HttpClientRequest.post(`${baseURL}/v1/chat`).pipe(
    HttpClientRequest.bearerToken(context.apiKey),
    HttpClientRequest.bodyJsonUnsafe(body),
    HttpClient.execute,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.mapError((error) => {
      const status = error.response?.status
      const cause = error.reason.cause
      if (!status || !(cause instanceof AIError)) return error
      // Keep the executor's parsed delay. North can also give one in the body. Never persist the body or raw headers.
      const failure = Option.getOrUndefined(decodeFailure(cause.reason.body))
      const retry = (status === 429 || status === 503) && failure?.is_retryable !== false
      const http = new HttpContext({ status, url: error.request.url, headers: { "x-should-retry": String(retry) } })
      const seconds = failure?.details?.retry_after_seconds
      const retryAfterMs = retry
        ? (cause.retryAfterMs ??
          (seconds !== undefined && seconds >= 0
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(seconds * 1000))
            : undefined))
        : undefined
      const message = `North Chat failed (HTTP ${status}).`
      if (status === 401 || status === 403)
        return new AIError({
          reason: new AIError.Authentication({ http, message: message + " Check the approved account." }),
        })
      if (status === 429) return new AIError({ reason: new AIError.RateLimit({ http, message, retryAfterMs }) })
      if (status >= 500)
        return new AIError({ reason: new AIError.Provider({ http, message, retryAfterMs, problem: "internal" }) })
      return new AIError({ reason: new AIError.InvalidRequest({ http, message }) })
    }),
  )
  if (response.status !== 200) return yield* failed("North Chat returned an unexpected status.")
  const reply = yield* HttpClientResponse.schemaBodyJson(Reply)(response).pipe(
    Effect.mapError(() => failed("Invalid North Chat response.")),
  )
  const raw = reply.finish_reason
  if (reply.error || reply.messages.some((m) => m.error)) return yield* failed("North Chat reported an error.")
  if (raw && !["COMPLETE", "MAX_TOKENS", "STOP_SEQUENCE", "TOOL_CALL"].includes(raw))
    return yield* failed(
      `North Chat did not complete${["USER_CANCEL", "ERROR_LIMIT", "TIMEOUT", "QUEUED"].includes(raw) ? " (" + raw + ")" : ""}.`,
    )

  const events: StreamEvent[] = []
  const ids = new Set<string>()
  for (const message of reply.messages) {
    const content =
      typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content
    for (const part of content ?? []) {
      if (part.type !== "text" || !part.text) continue
      const id = String(events.length)
      events.push(
        StreamEvent.textStart({ id }),
        StreamEvent.textDelta({ id, text: part.text }),
        StreamEvent.textEnd({ id }),
      )
    }
    for (const call of message.tool_calls ?? []) {
      const id = call.tool_call_id
      const name = call.function.name
      if (ids.has(id) || !tools.some((tool) => tool.function.name === name))
        return yield* failed("Invalid North local tool call.")
      ids.add(id)
      events.push(StreamEvent.toolCallText({ id, name, input: call.function.arguments ?? "{}" }))
    }
  }
  if (!events.length || (raw === "TOOL_CALL" && !ids.size)) return yield* failed("Incomplete North Chat response.")
  const inputTokens = reply.usage?.tokens?.input_tokens ?? undefined
  const outputTokens = reply.usage?.tokens?.output_tokens ?? undefined
  const cacheReadInputTokens = reply.usage?.cached_tokens ?? undefined
  events.push(
    StreamEvent.finish({
      reason: raw === "MAX_TOKENS" ? "length" : ids.size ? "tool-calls" : "stop",
      raw,
      usage: reply.usage
        ? {
            inputTokens,
            outputTokens,
            cacheReadInputTokens,
            nonCachedInputTokens:
              inputTokens === undefined ? undefined : Math.max(0, inputTokens - (cacheReadInputTokens ?? 0)),
            totalTokens:
              inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined,
            native: { "cohere-north": reply.usage },
          }
        : undefined,
    }),
  )
  return events
})

const language = Api.make({
  name: "cohere-north",
  kind: "language",
  stream: (request, context) => Stream.unwrap(chat(request, context).pipe(Effect.map(Stream.fromIterable))),
})
export const model: (id: string, settings: Readonly<Record<string, unknown>>) => LanguageModel = Provider.entrypoint(
  Provider.make({ id: "cohere-north", requireBaseURL: true, apis: { language } }),
)
