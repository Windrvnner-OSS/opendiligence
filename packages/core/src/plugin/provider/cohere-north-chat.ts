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
import { Cause, Effect, Exit, Option, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { NorthConversation } from "../../diligence/north-conversation.js"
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
const id = Schema.NonEmptyString.check(Schema.isTrimmed())
const Call = Schema.Struct({
  type: Schema.optional(Schema.String),
  tool_id: Schema.optional(Schema.NullOr(id)),
  tool_call_id: Schema.optional(Schema.NullOr(id)),
  function: Schema.Struct({ name: optionalText, arguments: optionalText }),
  state: Schema.optional(Schema.Literals(["pending", "pending_approval", "approved", "result", "rejected"])),
  elicitations: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ state: Schema.optional(Schema.String) })))),
})
const Content = Schema.Union([
  Schema.String,
  Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      Schema.Struct({
        type: Schema.Literal("document"),
        document: Schema.Struct({ data: Schema.Record(Schema.String, Schema.Unknown) }),
      }),
      Schema.Struct({ type: Schema.Literal("thinking"), thinking: Schema.String }),
      Schema.Struct({ type: Schema.Literal("image_url"), image_url: Schema.Struct({ url: Schema.String }) }),
      Schema.Struct({
        type: Schema.Literal("artifact"),
        artifact: Schema.Union([
          Schema.Struct({
            artifact_type: Schema.Literal("automation_execution"),
            automation_id: Schema.String,
            execution_id: Schema.String,
          }),
          Schema.Struct({
            artifact_type: Schema.Literal("automation_schedule"),
            automation_id: Schema.String,
            schedule_id: Schema.String,
          }),
        ]),
      }),
    ]),
  ),
])
const Reply = Schema.Struct({
  conversation_id: id,
  finish_reason: Schema.optional(Schema.String),
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.optional(Schema.Literals(["assistant", "tool"])),
      tool_call_id: Schema.optional(id),
      content: Schema.optional(Schema.NullOr(Content)),
      tool_calls: Schema.optional(Schema.NullOr(Schema.Array(Call))),
      error: optionalText,
    }),
  ),
  usage: Schema.optional(Schema.NullOr(Usage)),
  error: Schema.optional(Schema.NullOr(Schema.Struct({ error_code: Schema.String }))),
})

// AI folds tool changes from message history into tools. A declaration alone cannot grant hosted access.
const NativeTool = Schema.Struct({ type: Schema.Literal("north_tool") })
const Hosted = Schema.Struct({ name: id, options: Schema.optional(Schema.Record(Schema.String, Schema.Json)) })
const approvals = Schema.decodeUnknownOption(Schema.Array(Hosted))
export type NorthOptions = { approvedNorthTools: readonly (typeof Hosted.Type)[] }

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
// OpenCode normalizes missing results to an error placeholder before calling the provider.
const unresolved = Schema.is(
  Schema.Union([
    Schema.Literal("Tool result missing"),
    Schema.Struct({
      error: Schema.Struct({
        type: Schema.Literal("aborted"),
        // User declines are settled errors. Only an interrupted execution is uncertain.
        message: Schema.String.check(Schema.isStartingWith("Tool execution interrupted")),
      }),
    }),
  ]),
)

const inlineImage = (media: Media.Asset) => {
  const image = media.kind === "image" && media.inline()
  return image
    ? Effect.succeed({ type: "image_url" as const, image_url: { url: image.dataUrl } })
    : Effect.fail(invalid("North accepts only inline images and text."))
}

const history = Effect.fnUntraced(function* (
  request: LLMRequest,
  previous?: NorthConversation.State,
  skipped?: ReadonlySet<string>,
) {
  const attempted: string[] = []
  const messages: object[] = []
  if (request.system.length)
    messages.push({ role: "system", content: request.system.map((part) => part.text).join("\n\n") })
  const inputs = new Set(previous?.inputs)
  const pending = new Map(previous?.pending.map((call) => [call.id, call.name]))
  const sent = new Set<string>()
  const instructions = messages.length
  for (const message of request.messages) {
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.providerExecuted || (previous && !pending.has(part.id))) continue
        if (part.result.type === "error" && unresolved(part.result.value))
          return yield* invalid("A North tool action is unresolved. Check its outcome before continuing.")
        if (sent.has(part.id) || (previous && part.name !== pending.get(part.id)))
          return yield* invalid("Invalid or duplicate North tool result.")
        sent.add(part.id)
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
      if (previous && message.id) continue
      // A create also sends settled exchanges from a fork or rewind. A rejection
      // only retires the unanswered input, never that inherited context.
      if (!previous && message.id) attempted.length = 0
      const calls = Message.toolCalls(message)
        .filter((call) => !call.providerExecuted)
        .map((call) => ({
          type: "function",
          tool_call_id: call.id,
          function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
        }))
      if (previous && calls.length) continue
      if (!calls.length && !Message.text(message)) continue
      messages.push({
        role: "assistant",
        content: Message.text(message) || undefined,
        tool_calls: calls.length ? calls : undefined,
      })
      continue
    }
    if (message.id) {
      if (inputs.has(message.id) || skipped?.has(message.id)) continue
      inputs.add(message.id)
      if (message.role === "user") attempted.push(message.id)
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
  if (previous && pending.size !== sent.size) return yield* invalid("A North tool result is missing.")
  if ((previous && messages.length === instructions) || (!previous && skipped?.size && !attempted.length))
    return yield* invalid("No new input for this North conversation.")
  return { messages, inputs: [...inputs], sent, attempted }
})

const chat = Effect.fn("North.chat")(function* (request: LLMRequest, context: Api.Context) {
  const baseURL = normalizeNorthURL(request.model.api.baseURL)
  if (!baseURL || !context.apiKey) return yield* invalid("Restore the North connection before sending.")
  const session = yield* NorthConversation.Current
  const choice = request.toolChoice
  const grants = Option.getOrUndefined(approvals(request.native?.approvedNorthTools ?? []))
  if (!grants || new Set(grants.map((grant) => grant.name)).size !== grants.length)
    return yield* invalid("Invalid or ambiguous North tool authorization.")
  const local = new Set<string>()
  const hosted = new Set<string>()
  const tools = []
  for (const tool of request.tools) {
    if (tool.type !== "tool" || choice?.type === "none" || (choice?.type === "tool" && choice.name !== tool.name))
      continue
    if (local.has(tool.name) || hosted.has(tool.name)) return yield* invalid("Ambiguous North tool name.")
    if (tool.native) {
      const grant = grants.find((item) => item.name === tool.name)
      if (!grant || !Schema.is(NativeTool)(tool.native["cohere-north"])) continue
      hosted.add(tool.name)
      tools.push({ type: "north_tool", north_tool: grant })
      continue
    }
    if (grants.some((grant) => grant.name === tool.name))
      return yield* invalid("Conflicting local and hosted North tool IDs.")
    if (session && !session.allowed.has(tool.name)) continue
    local.add(tool.name)
    tools.push({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    })
  }
  const required = choice?.type === "tool" || choice?.type === "required"
  if (required && !tools.length) return yield* invalid("North needs the selected tool to be available.")
  const thread = session && (yield* NorthConversation.open(session, baseURL))
  const previous = thread?.previous
  const input = yield* history(request, previous, thread?.skipped)
  if (thread?.stopped && !input.attempted.some((id) => thread.stopped?.includes(id)))
    return yield* invalid("Submit a new question to continue after an interruption.")
  const body = {
    stream: false,
    ...(previous?.id ? { conversation: { id: previous.id } } : { visibility: "hidden" }),
    model: request.model.id,
    messages: input.messages,
    tools,
    tool_choice: required ? "REQUIRED" : undefined,
    max_tokens: request.maxTokens,
    temperature: request.temperature,
    p: request.topP,
    k: request.topK,
    seed: request.seed,
    stop_sequences: request.stop,
  }
  const lost = failed("North Chat delivery is uncertain. Submit a new question to continue.")
  const attempt =
    thread &&
    (yield* Effect.acquireRelease(thread.start(input.attempted), (claim, exit) => {
      if (Exit.isSuccess(exit)) return Effect.void
      const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
      if (error === lost || Cause.hasInterruptsOnly(exit.cause)) return claim.interrupt
      if (error instanceof AIError && error.status && error.status >= 400) return claim.rejected(error.isRetryable)
      return claim.block
    }))
  const response = yield* HttpClientRequest.post(`${baseURL}/v1/chat`).pipe(
    HttpClientRequest.bearerToken(context.apiKey),
    HttpClientRequest.bodyJsonUnsafe(body),
    HttpClient.execute,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.mapError((error) => {
      const status = error.response?.status
      const cause = error.reason.cause
      // A gateway can lose the upstream reply after North has accepted the request.
      if (status === 502 || status === 504) return lost
      if (cause instanceof AIError && (cause.reason._tag === "Network" || cause.reason._tag === "Timeout")) return lost
      if (!status || !(cause instanceof AIError)) return failed("North Chat delivery is uncertain.")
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
      const message =
        status === 422
          ? "North couldn't process this request (422). Check the selected model and request format."
          : `North Chat failed (HTTP ${status}).`
      if (status === 404)
        return new AIError({
          reason: new AIError.InvalidRequest({
            http,
            message: message + " Resource not found. Check the deployment, conversation and model.",
          }),
        })
      if (status === 401 || status === 403)
        return new AIError({
          reason: new AIError.Authentication({
            http,
            message: message + (status === 401 ? " Restore the approved account." : " Access denied."),
          }),
        })
      if (status === 429) return new AIError({ reason: new AIError.RateLimit({ http, message, retryAfterMs }) })
      if (status >= 500)
        return new AIError({ reason: new AIError.Provider({ http, message, retryAfterMs, problem: "internal" }) })
      return new AIError({ reason: new AIError.InvalidRequest({ http, message }) })
    }),
  )
  if (response.status !== 200) return yield* failed("North Chat returned an unexpected status.")
  // A broken response stream is a transport loss. A delivered but invalid
  // document, embedded error or mismatched ID must still fail closed.
  const bodyText = yield* response.text.pipe(Effect.mapError(() => lost))
  const reply = yield* Schema.decodeEffect(Schema.fromJsonString(Reply))(bodyText).pipe(
    Effect.mapError(() => failed("Invalid North Chat response.")),
  )
  const raw = reply.finish_reason
  if (reply.error || reply.messages.some((m) => m.error)) return yield* failed("North Chat reported an error.")
  if (raw && !["COMPLETE", "MAX_TOKENS", "STOP_SEQUENCE", "TOOL_CALL"].includes(raw))
    return yield* failed(
      `North Chat did not complete${["USER_CANCEL", "ERROR_LIMIT", "TIMEOUT", "QUEUED"].includes(raw) ? " (" + raw + ")" : ""}.`,
    )

  const events: StreamEvent[] = []
  const text = (value: string) => {
    const id = String(events.length)
    events.push(StreamEvent.textStart({ id }), StreamEvent.textDelta({ id, text: value }), StreamEvent.textEnd({ id }))
  }
  // The two documented message schemas overlap. Results can precede their calls and are never input for the executor.
  const results = new Set<string>()
  for (const message of reply.messages) {
    if (!message.tool_call_id) {
      if (message.role === "tool") return yield* failed("Missing North tool result ID.")
      continue
    }
    if (message.tool_calls?.length || results.has(message.tool_call_id))
      return yield* failed("Invalid or duplicate North tool result.")
    results.add(message.tool_call_id)
  }
  const ids = new Set([...(thread?.calls ?? []), ...input.sent])
  const pending: { id: string; name: string }[] = []
  const labels = { document: "a document", image_url: "an image", artifact: "an artifact", thinking: "content" }
  let omitted: keyof typeof labels | undefined
  for (const message of reply.messages) {
    if (message.tool_call_id) continue
    const content =
      typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content
    for (const part of content ?? []) {
      if (part.type === "text") {
        if (part.text) text(part.text)
      } else if (!omitted || omitted === "thinking") omitted = part.type
    }
    for (const call of message.tool_calls ?? []) {
      const id = call.tool_call_id
      const name = call.tool_id ?? call.function.name
      if (!name || (!hosted.has(name) && !local.has(name)))
        return yield* failed("North requested an unauthorized tool.")
      if (id && ids.has(id)) return yield* failed("Duplicate North tool call ID.")
      if (id) ids.add(id)
      const resolved = id && results.delete(id)
      if (call.state === "rejected") text("[North tool request rejected.]")
      else if (call.state === "pending_approval") text("[North tool approval is not supported here.]")
      else if (call.elicitations?.some((item) => item.state !== "accepted"))
        text("[North tool input request is not supported here.]")
      else if (resolved || call.state === "result") {
        if (!hosted.has(name)) text("[North reported this call completed. No local action taken.]")
      } else if (hosted.has(name)) text("[North hosted tool has no returned result.]")
      else {
        if (!id || (call.type && call.type !== "function") || (call.function.name && call.function.name !== name))
          return yield* failed("Invalid North local tool call.")
        if (raw === "MAX_TOKENS") continue
        pending.push({ id, name })
        events.push(StreamEvent.toolCallText({ id, name, input: call.function.arguments ?? "{}" }))
      }
    }
  }
  if (results.size) {
    if (!events.length || pending.length) return yield* failed("Unmatched North tool result.")
    text("\n[Unmatched North tool result omitted.]")
  }
  if (!events.length) {
    // An undisplayable completion still acknowledges the input. Use the normal checked save below.
    const stopped = raw === "COMPLETE" || raw === "STOP_SEQUENCE"
    const empty = reply.messages.some((m) => m.content !== undefined && !m.tool_call_id && !m.tool_calls?.length)
    if (!stopped || (!omitted && !empty))
      return yield* failed("North returned no supported assistant answer or pending local call.")
    text(
      omitted
        ? `[North returned ${labels[omitted]} that OpenDiligence can't display.]`
        : "[North completed the request without a displayable answer.]",
    )
  } else if (omitted && omitted !== "thinking") text("\n[Unsupported North content omitted.]")
  if (raw === "MAX_TOKENS") text("\n[North response truncated.]")
  const inputTokens = reply.usage?.tokens?.input_tokens ?? undefined
  const outputTokens = reply.usage?.tokens?.output_tokens ?? undefined
  const cacheReadInputTokens = reply.usage?.cached_tokens ?? undefined
  events.push(
    StreamEvent.finish({
      reason: raw === "MAX_TOKENS" ? "length" : pending.length ? "tool-calls" : "stop",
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
  if (attempt) yield* attempt.save({ id: reply.conversation_id, inputs: input.inputs, calls: [...ids], pending })
  return events
})

const language = Api.make({
  name: "cohere-north",
  kind: "language",
  stream: (request, context) =>
    Stream.unwrap(chat(request, context).pipe(Effect.scoped, Effect.map(Stream.fromIterable))),
})
export const model: (id: string, settings: Readonly<Record<string, unknown>>) => LanguageModel = Provider.entrypoint(
  Provider.make({ id: "cohere-north", requireBaseURL: true, apis: { language } }),
)
