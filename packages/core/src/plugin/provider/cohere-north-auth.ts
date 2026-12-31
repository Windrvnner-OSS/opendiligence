import { AIError } from "@opencode/ai/effect"
import { SharedCache } from "../../shared-cache.js"
import { Installation } from "../../diligence/installation.js"
import type { GuardedFetch } from "../../diligence/send.js"
import { Effect, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const Token = Schema.Struct({ token: Schema.NonEmptyString })
const User = Schema.Struct({ id: Schema.NonEmptyString.check(Schema.isTrimmed()) })

const optionalText = Schema.optional(Schema.NullOr(Schema.String))
export const Report = Schema.Struct({
  error_code: Schema.String,
  message: Schema.optional(Schema.Unknown),
  request_id: Schema.optional(Schema.Unknown),
  details: Schema.optional(Schema.Unknown),
  context: Schema.optional(Schema.Unknown),
})
export const decodeReport = Schema.decodeUnknownOption(Report)
const decodeFields = Schema.decodeUnknownOption(
  Schema.Struct({ field: optionalText, field_errors: Schema.optional(Schema.Array(Schema.Unknown)) }),
)
const decodeField = Schema.decodeUnknownOption(
  Schema.Struct({ field: optionalText, message: optionalText, code: optionalText }),
)

export function explanation(
  report: typeof Report.Type | undefined,
  headers: Readonly<Record<string, string>>,
  redact: (message: string) => string,
  chat?: { functions: string[]; errors?: string[] },
) {
  const code = report?.error_code || headers["x-north-error-code"]
  const request = (typeof report?.request_id === "string" && report.request_id) || headers["x-request-id"]
  const message = typeof report?.message === "string" && report.message
  const fields = Option.getOrUndefined(decodeFields(report?.details ?? report?.context))
  const identify = (field?: string | null) => {
    const index = field && /^tools(?:\[(\d+)\]|\.(\d+))(?:\.|\[|$)/.exec(field)
    const name = index && chat?.functions[Number(index[1] ?? index[2])]
    return name ? ` Function: ${name}.` : ""
  }
  // Only the selected diagnostics belong in saved chat. Decode entries independently so a bad one can't hide the rest.
  const details = [
    code && (message ? ` ${code}: ${message}` : ` ${code}.`),
    fields?.field && ` Field: ${fields.field}.${identify(fields.field)}`,
    ...(fields?.field_errors ?? []).map((item) => {
      const entry = Option.getOrUndefined(decodeField(item))
      if (!entry) return
      const detail = [entry.field, entry.message].filter(Boolean).join(": ")
      if (detail) return ` Field: ${detail}${entry.code ? ` (${entry.code})` : ""}.${identify(entry.field)}`
    }),
    ...(chat?.errors ?? []).map((error) => ` ${error}`),
    request && ` Request ID: ${request}.`,
  ]
  return redact(details.join(""))
}

export const redactor = (token: string, transport?: GuardedFetch) =>
  transport?.redactNorth ?? ((message: string) => message.replaceAll(token, "[redacted]"))

const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Report))
function connectionError(
  operation: string,
  response: HttpClientResponse.HttpClientResponse,
  redact: ((message: string) => string) | undefined,
  body?: unknown,
) {
  const status = response.status
  const report = Option.getOrUndefined(parse(body))
  const detail = redact ? explanation(report, response.headers, redact) : ""
  const message = `North ${operation} failed (HTTP ${status}).${detail}`
  const error = (text: string) =>
    Object.assign(new Error(text), { status, transient: SharedCache.transientStatus(status) })
  // Only an explicit account limit can justify replacing a managed upload. A rate or single-file limit cannot.
  if (
    status === 400 &&
    operation === "file upload" &&
    (report?.error_code === "FILE_COUNT_LIMIT_EXCEEDED" || report?.error_code === "STORAGE_QUOTA_EXCEEDED")
  )
    return Object.assign(error(message + " Check the account’s storage limits."), { quota: true })
  if (detail) return error(message)
  if (status === 401) return error(`${message} Check your credentials or renew your token.`)
  if (status === 403) return error(`${message} Your account lacks permission for this operation.`)
  if (status === 404) return error(`${message} Check the deployment URL and prefix.`)
  return error(message)
}

/** One call to the deployment. The installation is checked first, and a redirect never carries the login elsewhere. */
export const send = Effect.fnUntraced(
  function* <S extends Schema.Top>(
    baseURL: string,
    request: HttpClientRequest.HttpClientRequest,
    reply: { operation: string; schema: S; invalid: string; redact?: (message: string) => string },
  ) {
    yield* Installation.authorize("cohere-north", "key", baseURL)
    // Authentication can echo both password and token. Keep its diagnostic local.
    const token = request.headers.authorization?.slice("Bearer ".length)
    const redact = reply.redact ?? (token && reply.operation !== "authentication" ? redactor(token) : undefined)
    const response = yield* HttpClient.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.mapError((error) =>
        // The client for model requests fails on an error status instead of returning it.
        error.response
          ? connectionError(
              reply.operation,
              error.response,
              redact,
              error.reason.cause instanceof AIError ? error.reason.cause.reason.body : undefined,
            )
          : Object.assign(
              Installation.unreachable(error, "Cannot reach Cohere North. Check the HTTPS deployment base."),
              {
                transient: error.reason._tag === "TransportError",
              },
            ),
      ),
    )
    if (response.status !== 200) {
      const body = redact ? yield* response.text.pipe(Effect.orElseSucceed(() => "")) : undefined
      return yield* Effect.fail(connectionError(reply.operation, response, redact, body))
    }
    return yield* HttpClientResponse.schemaBodyJson(reply.schema)(response).pipe(
      Effect.mapError(() => new Error(reply.invalid)),
    )
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
)

const reply = { operation: "authentication", invalid: "Invalid North authentication response." }

export const authenticate = Effect.fn("North.authenticate")(
  function* (baseURL: string, secret: string, email?: string) {
    if (email !== undefined && (!email.trim() || !secret))
      return yield* Effect.fail(new Error("Enter your North email and password."))

    const token =
      email === undefined
        ? secret.trim()
        : (yield* send(
            baseURL,
            HttpClientRequest.post(`${baseURL}/v1/signin`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ email, password: secret }),
            ),
            { ...reply, schema: Token },
          )).token
    if ((email !== undefined && token === secret) || !/^[\x21-\x7e]+$/.test(token))
      return yield* Effect.fail(new Error("Invalid North API token."))

    const user = yield* send(
      baseURL,
      HttpClientRequest.get(`${baseURL}/v1/users/me`).pipe(
        HttpClientRequest.setHeader("Content-Type", "application/json"),
        HttpClientRequest.bearerToken(token),
      ),
      { ...reply, schema: User },
    )
    return { token, userID: user.id }
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(new Error("North authentication timed out.")),
  }),
)
