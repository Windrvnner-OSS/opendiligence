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
import { Effect, Option, Schedule, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { Installation } from "../../diligence/installation.js"
import { send } from "./cohere-north-auth.js"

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
  display_name: optionalText,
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
export const Reply = Schema.Struct({
  // North creates a hidden conversation for every request. Its ID is part of a valid reply and is never kept.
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
  error: Schema.optional(Schema.NullOr(Schema.Struct({ error_code: Schema.String, message: optionalText }))),
})

/** A tool that North runs itself, as an agent lists it and as Chat takes it. */
export const Hosted = Schema.Struct({
  name: id,
  options: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Json))),
})
const decodeHosted = Schema.decodeUnknownOption(Schema.Array(Hosted))
/** `northNote` says why some of North's tools are missing. The chat shows it once. */
export type NorthOptions = { northTools: readonly (typeof Hosted.Type)[]; northNote?: string }
const decodeArguments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      is_retryable: Schema.optional(Schema.Boolean),
      error_code: optionalText,
      message: optionalText,
      details: Schema.optional(Schema.Struct({ retry_after_seconds: Schema.optional(Schema.Finite) })),
    }),
  ),
)

const tooLong =
  /context[_ ](?:limit|length|window)|(?:conversation|chat|prompt|input|context)\b.{0,40}\btoo long|too many tokens/i
const usedUp = /quota|out of credits/i
const guarded = /guardrail/i

/**
 * What North says about a failure, on a line of its own under the app's words. It can quote the login, so everything
 * that could be one is taken out. It can also quote the chat, so it belongs in the chat and never in a log.
 */
function reported(login: string, said?: string | null, code?: string | null) {
  const clean = (value?: string | null) =>
    value
      ?.replaceAll(login, "[removed]")
      .replace(/\bBearer\s+\S+/gi, "[removed]")
      .replace(/(?=[\w~+=-]*\d)[\w~+=-]{32,}(?:\.[\w~+=-]+)*|\beyJ[\w-]+(?:\.[\w-]+)+/g, "[removed]")
      .replace(/\s+/g, " ")
      .trim()
  const text = clean(said)
  const short = text && text.length > 300 ? text.slice(0, 300) + "…" : text
  const reason = short && code ? `${short} (${clean(code)?.slice(0, 80)})` : short || clean(code)?.slice(0, 80)
  return reason ? `\nNorth's reason: ${reason}` : ""
}

const invalid = (message: string) => new AIError({ reason: new AIError.InvalidRequest({ message }) })
const failed = (message: string) => new AIError({ reason: new AIError.InvalidOutput({ message }) })

/** https://private.docs.cohere.com/north/docs/north-large-01-2026, "known limitations". */
const maxImages = 20

const inlineImage = (media: Media.Asset) => {
  const image = media.kind === "image" && media.inline()
  return image
    ? Effect.succeed({ type: "image_url" as const, image_url: { url: image.dataUrl } })
    : Effect.fail(invalid("North accepts only inline images and text."))
}

// One request carries the whole context OpenCode prepared, in order. Nothing is filtered against an earlier request.
const history = Effect.fnUntraced(function* (request: LLMRequest, uploaded?: Media.Asset) {
  const messages: object[] = []
  const unsent: string[] = []
  let excess = -maxImages
  for (const message of request.messages)
    for (const part of message.content) {
      if (part.type === "media" && part.media !== uploaded && message.role !== "assistant") excess++
      if (part.type === "tool-result" && !part.providerExecuted && part.result.type === "content")
        excess += part.result.value.filter((item) => item.type === "file").length
    }
  // The newest images go to North. The model and the user both learn which ones don't.
  const image = (media: Media.Asset, name?: string) => {
    if (unsent.length >= excess) return inlineImage(media)
    unsent.push(name ?? "an image without a name")
    return Effect.succeed({
      type: "text" as const,
      text: `[This image${name ? ` (${name})` : ""} wasn't sent, because North takes at most ${maxImages} images at once. Don't describe it from memory. If you need it, read the file again or ask the user to attach it again.]`,
    })
  }
  if (request.system.length)
    messages.push({ role: "system", content: request.system.map((part) => part.text).join("\n\n") })
  const sent = new Set<string>()
  for (const message of request.messages) {
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.providerExecuted) continue
        if (sent.has(part.id)) return yield* invalid("Invalid or duplicate North tool result.")
        sent.add(part.id)
        const result = part.result
        const content =
          result.type === "content"
            ? yield* Effect.forEach(
                result.value,
                (item): Effect.Effect<object, AIError> =>
                  item.type === "text"
                    ? Effect.succeed({ type: "text", text: item.text })
                    : image(Media.fromToolFile(item), item.name),
              )
            : typeof result.value === "string"
              ? result.value
              : JSON.stringify(result.value)
        messages.push({ role: "tool", tool_call_id: part.id, content })
      }
      continue
    }
    if (message.role === "assistant") {
      // North starts every request without the last one, so what its own tools returned goes back like any other result.
      for (const part of message.content) {
        const call = part.type === "tool-result" && part.providerExecuted && part.native?.["cohere-north"]
        if (!call || !Schema.is(Call)(call)) continue
        sent.add(part.id)
        messages.push(
          { role: "assistant", tool_calls: [call] },
          { role: "tool", tool_call_id: part.id, content: part.result.value },
        )
      }
      const calls = Message.toolCalls(message)
        .filter((call) => !call.providerExecuted)
        .map((call) => ({
          type: "function",
          tool_call_id: call.id,
          function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
        }))
      if (!calls.length && !Message.text(message)) continue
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
      if (part.type !== "media" || part.media === uploaded) continue
      content.push(yield* image(part.media, part.filename))
    }
    messages.push({
      role: message.role,
      content: content.length === 1 && content[0].type === "text" ? content[0].text : content,
    })
  }
  return { messages, sent, unsent }
})

const chat = Effect.fn("North.chat")(function* (
  request: LLMRequest,
  context: Api.Context,
  file?: { readonly id: string; readonly media: Media.Asset },
) {
  const baseURL = Installation.base("cohere-north", request.model.api.baseURL)
  const apiKey = context.apiKey
  if (!baseURL || !apiKey) return yield* invalid("Restore the North connection before sending.")
  const choice = request.toolChoice
  const local = new Set<string>()
  const tools: object[] = []
  for (const tool of request.tools) {
    if (tool.type !== "tool" || tool.native || choice?.type === "none") continue
    if (choice?.type === "tool" && choice.name !== tool.name) continue
    if (local.has(tool.name)) return yield* invalid("Ambiguous North tool name.")
    local.add(tool.name)
    tools.push({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    })
  }
  const hosted =
    choice?.type === "none" || choice?.type === "tool"
      ? []
      : Option.getOrElse(decodeHosted(request.native?.northTools), () => []).filter((tool) => !local.has(tool.name))
  tools.push(...hosted.map((tool) => ({ type: "north_tool", north_tool: tool })))
  const required = choice?.type === "tool" || choice?.type === "required"
  if (required && !tools.length) return yield* invalid("North needs the selected tool to be available.")
  const input = yield* history(request, file?.media)
  // Every request stands alone: no conversation reference and no stateless flag.
  const body = {
    stream: false,
    visibility: "hidden",
    // Otherwise North drops the start of a long chat without a word. A refusal is shown, and Core can shorten the chat.
    truncation_strategy: { type: "NONE" },
    model: request.model.id,
    messages: input.messages,
    // An empty list means no tools at all, and North's own agent may need one to open the file.
    ...(file ? { file_ids: [file.id] } : { tools }),
    tool_choice: required ? "REQUIRED" : undefined,
    max_tokens: request.maxTokens,
    temperature: request.temperature,
    p: request.topP,
    k: request.topK,
    seed: request.seed,
    stop_sequences: request.stop,
  }
  // North may already have run its tools, which could act twice if the request were sent again. A question about a file
  // comes from the assistant, which reports the failure itself.
  const next = file
    ? ""
    : " North may still have worked on your message, so it wasn't sent again. Write a message to continue."
  const ended = (message: string) => failed(message + next)
  const lost = ended("North's answer didn't arrive.")
  const overlong = file
    ? "This is too long for the model."
    : "This chat is too long for the model. Start a new chat to continue."
  const spent = "Your North quota is used up. Ask your administrator, or wait until it resets."
  const blocked = "North's guardrails blocked this. Change your question, or ask your administrator about the rules."
  const response = yield* HttpClientRequest.post(`${baseURL}/v1/chat`).pipe(
    HttpClientRequest.bearerToken(apiKey),
    HttpClientRequest.bodyJsonUnsafe(body),
    HttpClient.execute,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.mapError((error) => {
      const status = error.response?.status
      const cause = error.reason.cause
      // A gateway can lose the upstream reply after North has accepted the request.
      if (status === 502 || status === 504) return lost
      if (cause instanceof AIError && (cause.reason._tag === "Network" || cause.reason._tag === "Timeout"))
        return failed(Installation.unreachable(cause.reason.cause, lost.message).message)
      if (!status || !(cause instanceof AIError)) return lost
      // Keep the executor's parsed delay. North can also give one in the body. Never persist the whole body or raw headers.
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
      const reason = reported(apiKey, failure?.message, failure?.error_code)
      const says = `${failure?.error_code} ${failure?.message}`
      if (cause.reason._tag === "ContextOverflow" || (status < 500 && status !== 429 && tooLong.test(says)))
        return new AIError({ reason: new AIError.ContextOverflow({ http, message: overlong + reason }) })
      if (!retry && (cause.reason._tag === "QuotaExceeded" || (status === 429 && usedUp.test(says))))
        return new AIError({ reason: new AIError.QuotaExceeded({ http, message: spent + reason }) })
      // North answers 403 for this too, but a login or a permission can't change it.
      if (status === 403 && guarded.test(says))
        return new AIError({ reason: new AIError.ContentFilter({ http, message: blocked + reason }) })
      const about: Record<number, string> = {
        401: " Restore the approved account.",
        403: " Your account has no access to this, or a rule in North blocked it. Choose another model, change your question or ask your administrator.",
        404: " Resource not found. Check the deployment and model.",
      }
      const message =
        (status === 422
          ? "North couldn't process this request (422). Check the selected model and request format."
          : `North Chat failed (HTTP ${status}).${about[status] ?? (status >= 500 && !retry ? next : "")}`) + reason
      if (status === 401 || status === 403)
        return new AIError({ reason: new AIError.Authentication({ http, message }) })
      if (status === 429) return new AIError({ reason: new AIError.RateLimit({ http, message, retryAfterMs }) })
      if (status >= 500)
        return new AIError({ reason: new AIError.Provider({ http, message, retryAfterMs, problem: "internal" }) })
      return new AIError({ reason: new AIError.InvalidRequest({ http, message }) })
    }),
  )
  if (response.status !== 200) return yield* ended("North Chat returned an unexpected status.")
  // A broken response stream is a transport loss. A delivered but invalid
  // document or embedded error must still fail closed.
  const bodyText = yield* response.text.pipe(Effect.mapError(() => lost))
  const reply = yield* Schema.decodeEffect(Schema.fromJsonString(Reply))(bodyText).pipe(
    Effect.mapError(() => ended("Invalid North Chat response.")),
  )
  const raw = reply.finish_reason
  const said = reply.error?.message ?? reply.messages.find((m) => m.error)?.error
  if (reply.error || said) {
    const code = reply.error?.error_code
    const reason = reported(apiKey, said, code)
    // Core shortens a chat that a provider refuses as too long and sends it again. North may have run tools by now.
    if (tooLong.test(`${code} ${said}`)) return yield* failed(overlong + reason)
    if (usedUp.test(`${code} ${said}`)) return yield* failed(spent + reason)
    if (guarded.test(`${code} ${said}`)) return yield* failed(blocked + reason)
    return yield* failed("North Chat reported an error." + next + reason)
  }
  if (raw && !["COMPLETE", "MAX_TOKENS", "STOP_SEQUENCE", "TOOL_CALL"].includes(raw))
    return yield* ended(
      `North Chat did not complete${["USER_CANCEL", "ERROR_LIMIT", "TIMEOUT", "QUEUED"].includes(raw) ? " (" + raw + ")" : ""}.`,
    )

  // What North's agent did to open a file is not part of its answer.
  const messages = file
    ? reply.messages.filter((m) => !m.tool_call_id).map((m) => ({ ...m, tool_calls: undefined }))
    : reply.messages
  const events: StreamEvent[] = []
  const text = (value: string) => {
    const id = String(events.length)
    events.push(StreamEvent.textStart({ id }), StreamEvent.textDelta({ id, text: value }), StreamEvent.textEnd({ id }))
  }
  // The two documented message schemas overlap. Results can precede their calls and are never input for the executor.
  const results = new Map<string, string>()
  for (const message of messages) {
    if (!message.tool_call_id) {
      if (message.role === "tool") return yield* ended("Missing North tool result ID.")
      continue
    }
    if (message.tool_calls?.length || results.has(message.tool_call_id))
      return yield* ended("Invalid or duplicate North tool result.")
    results.set(
      message.tool_call_id,
      typeof message.content === "string"
        ? message.content
        : (message.content ?? []).map((part) => (part.type === "text" ? part.text : JSON.stringify(part))).join("\n"),
    )
  }
  // Within one reply an ID names exactly one call.
  const ids = new Set<string>()
  const pending: string[] = []
  const labels = { document: "a document", image_url: "an image", artifact: "an artifact", thinking: "content" }
  let omitted: keyof typeof labels | undefined
  for (const message of messages) {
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
      // A tool that isn't the app's runs on North. The name can be new, because one entry can stand for a whole server.
      if (!name || (!local.has(name) && !hosted.length)) return yield* ended("North requested an unauthorized tool.")
      if (id && ids.has(id)) return yield* ended("Duplicate North tool call ID.")
      if (id) ids.add(id)
      const result = id ? results.get(id) : undefined
      if (id) results.delete(id)
      // Each request is a new hidden conversation, so a reply can reuse an ID from the history it was sent. That is
      // a new call. Like the IDs the Gemini adapter generates, a fresh ID keeps each call paired with one result.
      const fresh = id && input.sent.has(id) ? `call_${crypto.randomUUID().replaceAll("-", "")}` : id
      if (call.state === "rejected") text("[North tool request rejected.]")
      else if (call.state === "pending_approval")
        text(
          `[North needs your approval to use ${call.display_name || name}. Ask for the same thing once in a chat in North, choose Always allow there, then ask again here.]`,
        )
      else if (call.elicitations?.some((item) => item.state !== "accepted"))
        text(`[${call.display_name || name} asks for more input, which works only in North's own chat.]`)
      else if (result !== undefined || call.state === "result") {
        if (local.has(name)) text("[North reported this call completed. No local action taken.]")
        else if (fresh && result !== undefined)
          events.push(
            StreamEvent.toolCall({
              id: fresh,
              name,
              input: Option.getOrElse(decodeArguments(call.function.arguments), () => ({})),
              providerExecuted: true,
            }),
            StreamEvent.toolResult({
              id: fresh,
              name,
              result: { type: "text", value: result },
              providerExecuted: true,
              // As North named it: OpenCode changes characters in a tool's name that other providers refuse.
              native: { "cohere-north": { ...call, tool_call_id: fresh, state: "result" } },
            }),
          )
      } else if (!local.has(name)) text("[North hosted tool has no returned result.]")
      else {
        if (!fresh || (call.type && call.type !== "function") || (call.function.name && call.function.name !== name))
          return yield* ended("Invalid North local tool call.")
        if (raw === "MAX_TOKENS") continue
        pending.push(fresh)
        events.push(StreamEvent.toolCallText({ id: fresh, name, input: call.function.arguments ?? "{}" }))
      }
    }
  }
  const answered = pending.length > 0 || events.some((event) => event.type === "text-delta")
  // North has already run these, so their results are kept even if no answer follows.
  const ran = events.some((event) => event.type === "tool-result")
  if (results.size) {
    if ((!answered && !ran) || pending.length) return yield* ended("Unmatched North tool result.")
    text("\n[Unmatched North tool result omitted.]")
  }
  if (!answered) {
    // An undisplayable completion is still a completed reply. Say so instead of failing.
    const stopped = raw === "COMPLETE" || raw === "STOP_SEQUENCE"
    const empty = messages.some((m) => m.content !== undefined && !m.tool_call_id && !m.tool_calls?.length)
    if (!ran && (!stopped || (!omitted && !empty)))
      return yield* ended("North returned no supported assistant answer or pending local call.")
    text(
      omitted
        ? `[North returned ${labels[omitted]} that OpenDiligence can't display.]`
        : "[North returned no displayable answer.]",
    )
  } else if (omitted && omitted !== "thinking") text("\n[Unsupported North content omitted.]")
  if (raw === "MAX_TOKENS") text("\n[North response truncated.]")
  const older = input.unsent.length
  const cut = older
    ? `North takes at most ${maxImages} images at once, so ${older === 1 ? "the oldest wasn't" : `the oldest ${older} weren't`} sent: ${input.unsent.slice(0, 10).join(", ")}${older > 10 ? ` and ${older - 10} more` : ""}. Attach an image again to ask about it.`
    : undefined
  const notes = [request.native?.northNote, cut]
    .flatMap((note) => (typeof note === "string" ? [`[${note}]\n`] : []))
    .filter((note) => !request.messages.some((m) => m.role === "assistant" && Message.text(m).includes(note)))
    .join("")
  if (notes)
    events.unshift(
      StreamEvent.textStart({ id: "note" }),
      StreamEvent.textDelta({ id: "note", text: notes }),
      StreamEvent.textEnd({ id: "note" }),
    )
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
  return events
})

const Uploaded = Schema.Struct({ id, status: Schema.String, status_details: optionalText })

// North reads a PDF only as an uploaded file, named in a request that carries no tool list.
const askAboutPdf = Effect.fn("North.askAboutPdf")(function* (
  request: LLMRequest,
  context: Api.Context,
  media: Media.Asset,
) {
  const baseURL = Installation.base("cohere-north", request.model.api.baseURL)
  const inline = media.inline()
  if (!baseURL || !context.apiKey || !inline) return yield* invalid("Restore the North connection before sending.")
  const call = (request: HttpClientRequest.HttpClientRequest, operation: string) =>
    send(baseURL, HttpClientRequest.bearerToken(request, context.apiKey!), {
      operation,
      schema: Uploaded,
      invalid: `Invalid North ${operation} reply.`,
    }).pipe(Effect.mapError((error) => failed(error.message)))
  const form = new FormData()
  // North refuses a second file of the same name, and names outside the Latin alphabet.
  form.append(
    "file",
    new Blob([Buffer.from(inline.base64, "base64")], { type: inline.mediaType }),
    `opendiligence-${crypto.randomUUID()}.pdf`,
  )
  const path = (file: typeof Uploaded.Type) => `${baseURL}/v1/files/${encodeURIComponent(file.id)}`
  // Stopping the chat also stops an upload that is under way.
  const uploaded = yield* Effect.acquireRelease(
    call(HttpClientRequest.post(`${baseURL}/v1/files`).pipe(HttpClientRequest.bodyFormData(form)), "file upload"),
    (file) =>
      send(baseURL, HttpClientRequest.delete(path(file)).pipe(HttpClientRequest.bearerToken(context.apiKey!)), {
        operation: "file removal",
        schema: Schema.Unknown,
        invalid: "",
      }).pipe(
        Effect.timeout("5 seconds"),
        Effect.ignore({ log: "Warn", message: `The upload ${file.id} could not be deleted from North's My Files.` }),
      ),
    { interruptible: true },
  )
  const settled = (file: typeof Uploaded.Type) => file.status === "processed" || file.status === "error"
  const file = settled(uploaded)
    ? uploaded
    : yield* call(HttpClientRequest.get(path(uploaded)), "file check").pipe(
        Effect.repeat({ schedule: Schedule.spaced("1 second"), until: settled }),
        // A file that is only "uploaded" is documented as available too.
        Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.succeed(uploaded) }),
      )
  if (file.status === "error")
    return yield* failed(`North could not process the file: ${file.status_details || "no reason given"}`)
  return yield* chat(request, context, { id: file.id, media })
}, Effect.scoped)

const language = Api.make({
  name: "cohere-north",
  kind: "language",
  stream: (request, context) => {
    const pdf = request.tools.length
      ? undefined
      : request.messages
          .flatMap((message) => (message.role === "user" ? message.content : []))
          .flatMap((part) => (part.type === "media" ? [part.media] : []))
          .find((media) => media.mediaType === "application/pdf")
    return Stream.unwrap(
      (pdf ? askAboutPdf(request, context, pdf) : chat(request, context)).pipe(Effect.map(Stream.fromIterable)),
    )
  },
})
export const model: (id: string, settings: Readonly<Record<string, unknown>>) => LanguageModel = Provider.entrypoint(
  Provider.make({ id: "cohere-north", requireBaseURL: true, apis: { language } }),
)
