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
  type ToolDefinition,
} from "@opencode/ai/effect"
import { Automation } from "@opencode/schema/automation"
import { isRecord } from "@opencode/util/record"
import { Effect, Option, Schedule, Schema, Stream, Struct } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { NorthFiles } from "../../diligence/north-files.js"
import { Diligence } from "../../diligence/scope.js"
import { Installation } from "../../diligence/installation.js"
import { ModelRetry } from "../../model-retry.js"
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
const Report = Schema.Struct({
  error_code: Schema.String,
  message: Schema.optional(Schema.Unknown),
  request_id: Schema.optional(Schema.Unknown),
  details: Schema.optional(Schema.Unknown),
  context: Schema.optional(Schema.Unknown),
})
const decodeReport = Schema.decodeUnknownOption(Report)
const decodeFields = Schema.decodeUnknownOption(
  Schema.Struct({
    field: optionalText,
    field_errors: Schema.optional(Schema.Array(Schema.Struct({ field: optionalText }))),
  }),
)

// Even structured errors can quote a prompt or document. Only pass through tightly bounded
// parameter diagnostics. For other failures use North's code and our own explanation.
function guidance(code: string, text: string) {
  if (/^max_tokens must be (?:<=?|less than(?: or equal to)?|at most) \d{1,9}\.?$/i.test(text)) return text
  if (/^Invalid parameter ["'][a-z_][a-z0-9_.\[\]]{0,95}["']\.?$/i.test(text)) return text
  const reason = (code + " " + text).replaceAll("_", " ")
  if (/quota/i.test(reason)) return "Your quota is exhausted. Check your North plan or contact your administrator."
  if (
    /context (?:length|window|limit|overflow)|(?:conversation|prompt|input) (?:is )?too long|too many tokens/i.test(
      reason,
    )
  )
    return "This conversation is too long. Start a new chat."
  if (/model.*(?:not allowed|denied|forbidden)|(?:may not use|no access to) this model/i.test(reason))
    return "Your account cannot use this model. Choose another model."
  if (/auth(?:entication)? required|sign in|token expired/i.test(reason))
    return "Sign in again to the affected service."
}

function explanation(report: typeof Report.Type | undefined, headers: Readonly<Record<string, string>>, token: string) {
  const safe = (value: unknown, pattern: RegExp) =>
    typeof value === "string" && pattern.test(value) && !value.includes(token) ? value : undefined
  const code = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
  const requestID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/
  const bodyCode = safe(report?.error_code, code)
  const name = bodyCode ?? safe(headers["x-north-error-code"], code)
  const request = safe(report?.request_id, requestID) ?? safe(headers["x-request-id"], requestID)
  const fields = Option.getOrUndefined(decodeFields(report?.details ?? report?.context))
  const field = bodyCode && safe(fields?.field ?? fields?.field_errors?.[0]?.field, /^[a-zA-Z_][a-zA-Z0-9_.]{0,95}$/)
  const text = safe(report?.message, /^.{1,240}$/)
  const message = name && guidance(name, bodyCode && text ? text : "")
  return [
    name && (message ? ` ${name}: ${message}` : ` ${name}.`),
    field && ` Field: ${field}.`,
    request && ` Request ID: ${request}.`,
  ].join("")
}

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
  error: Schema.optional(Schema.NullOr(Report)),
})

/** A tool that North runs itself, as an agent lists it and as Chat takes it. */
export const Hosted = Schema.Struct({
  name: id,
  options: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Json))),
})
const decodeHosted = Schema.decodeUnknownOption(Schema.Array(Hosted))
export type NorthOptions = {
  northTools: readonly (typeof Hosted.Type)[]
  northDiscoveryFailed?: boolean
  northAdditional?: boolean
}
const decodeArguments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({
    is_retryable: Schema.Boolean,
    details: Schema.optional(Schema.Struct({ retry_after_seconds: Schema.optional(Schema.Finite) })),
  }),
)

const invalid = (message: string) => new AIError({ reason: new AIError.InvalidRequest({ message }) })
const failed = (message: string) => new AIError({ reason: new AIError.InvalidOutput({ message }) })

const inlineImage = (media: Media.Asset) => {
  const image = media.kind === "image" && media.inline()
  return image
    ? Effect.succeed({ type: "image_url" as const, image_url: { url: image.dataUrl } })
    : Effect.fail(invalid("North accepts only inline images and text."))
}

// One request carries the whole context OpenCode prepared, in order. Nothing is filtered against an earlier request.
const history = Effect.fnUntraced(function* (request: LLMRequest, uploaded?: Media.Asset, notice?: string) {
  const messages: object[] = []
  const system = request.system.map((part) => part.text)
  if (notice) system.push(notice)
  if (system.length) messages.push({ role: "system", content: system.join("\n\n") })
  const sent = new Set<string>()
  const reads = new Map<string, { content: string | object[] }>()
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
                    : inlineImage(Media.fromToolFile(item)),
              )
            : typeof result.value === "string"
              ? result.value
              : JSON.stringify(result.value)
        const entry = { role: "tool", tool_call_id: part.id, content }
        if (part.name === "read") reads.set(part.id, entry)
        messages.push(entry)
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
          // Approval was checked on receipt. Saved calls retain only state, not the ID and message North
          // requires for each elicitation. Leave the optional exchange out of the new conversation.
          { role: "assistant", tool_calls: [Struct.omit(call, ["elicitations"])] },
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
      content.push(yield* inlineImage(part.media))
    }
    messages.push({
      role: message.role,
      content: content.length === 1 && content[0].type === "text" ? content[0].text : content,
    })
  }
  return { messages, sent, reads }
})

// Desktop only runs prompt automations. The two target objects are closed on the wire, so their
// forbidden fields can be omitted. The registered executor still validates the original union.
const target = Schema.Union([
  Automation.Target.members[0].mapFields(Struct.omit(["subagent", "model"])),
  Automation.Target.members[1].mapFields(Struct.omit(["session"])),
]).annotate({ description: "Defaults to the creating session. A subagent starts a new child session on each run." })
const action = Schema.toJsonSchemaDocument(
  Automation.PromptActionInput.mapFields(Struct.assign({ to: Schema.optionalKey(target) })),
  { onExcessProperty: "error", referencePolicy: () => undefined },
).schema

function parameters(tool: ToolDefinition) {
  const input = tool.inputSchema
  if (!Installation.desktop || (tool.name !== "automation_create" && tool.name !== "automation_update")) return input
  if (!isRecord(input.properties)) return input
  const update = tool.name === "automation_update"
  return {
    ...input,
    properties: {
      ...input.properties,
      action,
      state: { description: update ? "Replace saved JSON state. Pass null to reset." : "Initial JSON state." },
      // A prompt cannot have a timeout, but an update may clear a previous one.
      timeout: update ? { type: "boolean", enum: [false], description: "Clear the previous timeout." } : undefined,
    },
  }
}

const chat = Effect.fn("North.chat")(function* (
  request: LLMRequest,
  context: Api.Context,
  file?: { readonly id: string; readonly media: Media.Asset },
) {
  const baseURL = Installation.northEndpoint(request.model.api.baseURL)
  const token = context.apiKey
  if (!baseURL || !token) return yield* invalid("Restore the North connection before sending.")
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
      function: { name: tool.name, description: tool.description, parameters: parameters(tool) },
    })
  }
  const hosted =
    choice?.type === "none" || choice?.type === "tool"
      ? []
      : Option.getOrElse(decodeHosted(request.native?.northTools), () => []).filter((tool) => !local.has(tool.name))
  tools.push(...hosted.map((tool) => ({ type: "north_tool", north_tool: tool })))
  const required = choice?.type === "tool" || choice?.type === "required"
  if (required && !tools.length) return yield* invalid("North needs the selected tool to be available.")
  const missing = ["my_drive", "python_interpreter"].filter((name) => !hosted.some((tool) => tool.name === name))
  const notice =
    choice?.type === "none" ||
    choice?.type === "tool" ||
    (!request.native?.northDiscoveryFailed && request.native?.northAdditional === undefined)
      ? undefined
      : request.native.northDiscoveryFailed
        ? "North tool discovery failed. Report this if it limits the answer and use available local evidence."
        : [
            missing.length ? `North did not offer ${missing.join(" or ")}.` : "",
            request.native.northAdditional === false ? "Additional North integrations are off in Settings." : "",
          ]
            .filter(Boolean)
            .join(" ")
  const input = yield* history(request, file?.media, notice && notice + " Explain any material gaps.")
  const selection = file || choice?.type === "none" ? undefined : yield* NorthFiles.Current
  const documents = selection && (yield* NorthFiles.prepare(baseURL, token, selection))
  if (selection && documents) {
    for (const [call, path] of selection.reads) {
      const entry = input.reads.get(call)
      if (!entry || typeof entry.content !== "string") continue
      const warning = documents.notes.get(path)
      if (warning === Diligence.removed) entry.content = warning
      else if (warning)
        entry.content = `[Original unavailable: ${warning} Use only available local results and explain material gaps.]\n${entry.content}`
      else {
        // The random upload name cannot identify the source. Keep the local citation labels and a short sample.
        const source = `[My Files ID ${documents.attached.get(path)}. Cite the local file and location. Verify coverage.]`
        const sample =
          missing.includes("my_drive") || entry.content.length <= 4096
            ? entry.content
            : entry.content.slice(0, 4096) + "\n[Local excerpt shortened. Use My Files or read a specific range.]"
        entry.content = source + "\n" + sample
      }
    }
  }
  // Every request stands alone: no conversation reference and no stateless flag.
  const body = {
    stream: false,
    visibility: "hidden",
    model: request.model.id,
    messages: input.messages,
    // Omission inherits all tools from the default agent, including on a file request.
    file_ids: file ? [file.id] : documents?.ids.length ? documents.ids : undefined,
    tools,
    tool_choice: required ? "REQUIRED" : undefined,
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
  const response = yield* HttpClientRequest.post(`${baseURL}/v1/chat`).pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.bodyJsonUnsafe(body),
    HttpClient.execute,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.mapError((error) => {
      const response = error.response
      const status = response?.status
      const cause = error.reason.cause
      // A gateway can lose the upstream reply after North has accepted the request.
      if (status === 502 || status === 504) return lost
      // The connection was refused before the question was sent.
      if (cause instanceof AIError && ModelRetry.isCertificateFailure(cause.reason)) return cause
      if (cause instanceof AIError && (cause.reason._tag === "Network" || cause.reason._tag === "Timeout"))
        return failed(Installation.unreachable(cause.reason.cause, lost.message).message)
      if (!response || !status || !(cause instanceof AIError)) return lost
      // Keep the executor's parsed delay. North can also give one in the body. Never persist the body or raw headers.
      const data = Option.getOrUndefined(decodeJson(cause.reason.body))
      const failure = Option.getOrUndefined(decodeFailure(data))
      const detail = explanation(Option.getOrUndefined(decodeReport(data)), response.headers, token)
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
        status === 422 && !detail
          ? "North couldn't process this request (HTTP 422). Check the selected model and request format."
          : `North Chat failed (HTTP ${status}).${detail}${status >= 500 && !retry ? next : ""}`
      if (status === 404)
        return new AIError({
          reason: new AIError.InvalidRequest({
            http,
            message: message + " Resource not found. Check the deployment and model.",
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
  if (response.status !== 200) return yield* ended("North Chat returned an unexpected status.")
  // A broken response stream is a transport loss. A delivered but invalid
  // document or embedded error must still fail closed.
  const bodyText = yield* response.text.pipe(Effect.mapError(() => lost))
  const reply = yield* Schema.decodeEffect(Schema.fromJsonString(Reply))(bodyText).pipe(
    Effect.mapError(() => ended("Invalid North Chat response.")),
  )
  const raw = reply.finish_reason
  if (reply.error || reply.messages.some((m) => m.error))
    return yield* ended(
      `North Chat reported an error (HTTP 200).${explanation(reply.error ?? undefined, response.headers, token)}`,
    )
  if (raw && !["COMPLETE", "MAX_TOKENS", "STOP_SEQUENCE", "TOOL_CALL"].includes(raw))
    return yield* ended(
      `North Chat did not complete${["USER_CANCEL", "ERROR_LIMIT", "TIMEOUT", "QUEUED"].includes(raw) ? " (" + raw + ")" : ""}.`,
    )

  const messages = reply.messages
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
          `[North needs your approval to use ${call.display_name || name}. Review the request in North. If this connector requires approval for each action, finish it there.]`,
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

// The page reader uses a temporary upload for its PDF excerpt.
const askAboutPdf = Effect.fn("North.askAboutPdf")(function* (
  request: LLMRequest,
  context: Api.Context,
  media: Media.Asset,
) {
  const baseURL = Installation.northEndpoint(request.model.api.baseURL)
  const inline = media.inline()
  if (!baseURL || !context.apiKey || !inline) return yield* invalid("Restore the North connection before sending.")
  const access = yield* NorthFiles.ScanAccess
  const call = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest, operation: string) {
    if (!(yield* access)) return yield* invalid(Diligence.removed)
    return yield* send(baseURL, HttpClientRequest.bearerToken(request, context.apiKey!), {
      operation,
      schema: NorthFiles.Uploaded,
      invalid: `Invalid North ${operation} reply.`,
    }).pipe(Effect.mapError((error) => failed(error.message)))
  })
  const form = new FormData()
  // North refuses a second file of the same name, and names outside the Latin alphabet.
  form.append(
    "file",
    new Blob([Buffer.from(inline.base64, "base64")], { type: inline.mediaType }),
    `opendiligence-${crypto.randomUUID()}.pdf`,
  )
  const path = (file: typeof NorthFiles.Uploaded.Type) => `${baseURL}/v1/files/${encodeURIComponent(file.id)}`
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
  const settled = (file: typeof NorthFiles.Uploaded.Type) => file.status === "processed" || file.status === "error"
  const file = settled(uploaded)
    ? uploaded
    : yield* call(HttpClientRequest.get(path(uploaded)), "file check").pipe(
        Effect.repeat({ schedule: Schedule.spaced("1 second"), until: settled }),
        // A file that is only "uploaded" is documented as available too.
        Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.succeed(uploaded) }),
      )
  if (file.status === "error")
    return yield* failed(`North could not process the file: ${file.status_details || "no reason given"}`)
  if (!(yield* access)) return yield* invalid(Diligence.removed)
  return yield* chat(request, context, { id: file.id, media })
}, Effect.scoped)

const language = Api.make({
  name: "cohere-north",
  kind: "language",
  stream: (request, context) => {
    const pdf = request.messages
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
