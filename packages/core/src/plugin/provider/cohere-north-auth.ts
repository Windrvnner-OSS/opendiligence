import { AIError } from "@opencode/ai/effect"
import { SharedCache } from "../../shared-cache.js"
import { Installation } from "../../diligence/installation.js"
import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const Token = Schema.Struct({ token: Schema.NonEmptyString })
const User = Schema.Struct({ id: Schema.NonEmptyString.check(Schema.isTrimmed()) })

// Only an explicit account limit can justify replacing a managed upload. A rate or single-file limit cannot.
const quota = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error_code: Schema.Literals(["FILE_COUNT_LIMIT_EXCEEDED", "STORAGE_QUOTA_EXCEEDED"]),
    }),
  ),
)

function connectionError(operation: string, status: number, body?: unknown) {
  const message = `North ${operation} failed (HTTP ${status}).`
  const error = (text: string) =>
    Object.assign(new Error(text), { status, transient: SharedCache.transientStatus(status) })
  if (status === 400 && operation === "file upload" && quota(body)._tag === "Some")
    return Object.assign(error("North My Files storage is full. Check the account’s storage limits."), { quota: true })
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
    reply: { operation: string; schema: S; invalid: string },
  ) {
    yield* Installation.authorize("cohere-north", "key", baseURL)
    const response = yield* HttpClient.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.mapError((error) =>
        // The client for model requests fails on an error status instead of returning it.
        error.response
          ? connectionError(
              reply.operation,
              error.response.status,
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
    if (response.status === 400 && reply.operation === "file upload")
      return yield* Effect.fail(
        connectionError(reply.operation, response.status, yield* response.text.pipe(Effect.orElseSucceed(() => ""))),
      )
    if (response.status !== 200) return yield* Effect.fail(connectionError(reply.operation, response.status))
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
