import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const Reply = Schema.Struct({
  finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.optional(Schema.NullOr(Schema.String)),
      content: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.String,
            Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
          ]),
        ),
      ),
      tool_calls: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
      tool_call_id: Schema.optional(Schema.NullOr(Schema.Unknown)),
      error: Schema.optional(Schema.NullOr(Schema.Unknown)),
    }),
  ),
  error: Schema.optional(Schema.NullOr(Schema.Unknown)),
})

const failed = "The model did not return a completed text reply. Nothing was saved."

/**
 * Checks one exact model ID with a single fixed request that belongs to no chat: no project, history, tools, agent or
 * conversation reference. North keeps the hidden conversation it returns; nothing here reads or reuses its ID. The
 * chat adapter is not used because it turns a reply without text into a notice, which must not count as model text.
 * A rejection is never retried: each request may be charged.
 */
export const testModel = Effect.fn("North.testModel")(
  function* (baseURL: string, key: string, model: string) {
    const response = yield* HttpClientRequest.post(`${baseURL}/v1/chat`).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.bearerToken(key),
      HttpClientRequest.bodyJsonUnsafe({
        stream: false,
        visibility: "hidden",
        model,
        tools: [],
        messages: [{ role: "user", content: "Reply OK" }],
        max_tokens: 16,
      }),
      HttpClient.execute,
      Effect.mapError(() => new Error("Cannot reach Cohere North. The model was not verified.")),
    )
    if (response.status !== 200)
      return yield* Effect.fail(new Error(`The model test was rejected (HTTP ${response.status}). Nothing was saved.`))
    const reply = yield* HttpClientResponse.schemaBodyJson(Reply)(response).pipe(Effect.mapError(() => new Error(failed)))
    // The assistant's own text only. North may leave the role out; a tool result carries the ID of its call.
    const text = reply.messages
      .filter((message) => (message.role ?? "assistant") === "assistant" && !message.tool_call_id)
      .flatMap((message) =>
        typeof message.content === "string"
          ? [message.content]
          : (message.content ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])),
      )
      .join("")
    if (
      reply.error ||
      reply.finish_reason !== "COMPLETE" ||
      reply.messages.some((message) => message.error || message.tool_calls?.length) ||
      !text.trim()
    )
      return yield* Effect.fail(new Error(failed))
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () => Effect.fail(new Error("The model test timed out. Nothing was saved.")),
  }),
)
