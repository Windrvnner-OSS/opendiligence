import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { normalizeNorthURL } from "./cohere-north-url.js"

const Token = Schema.Struct({ token: Schema.NonEmptyString })
const User = Schema.Struct({ id: Schema.NonEmptyString.check(Schema.isTrimmed()) })

export function connectionError(operation: string, status: number) {
  const message = `North ${operation} failed (HTTP ${status}).`
  const error = (text: string) => Object.assign(new Error(text), { status })
  if (status === 401) return error(`${message} Check your credentials or renew your token.`)
  if (status === 403) return error(`${message} Your account lacks permission for this operation.`)
  if (status === 404) return error(`${message} Check the deployment URL and prefix.`)
  return error(message)
}

/** North answered that this login may not use the request: a denial, not an outage. */
export const refused = (error: Error): error is Error & { status: 401 | 403 } =>
  "status" in error && (error.status === 401 || error.status === 403)

function request<S extends Schema.Top>(req: HttpClientRequest.HttpClientRequest, schema: S) {
  return Effect.gen(function* () {
    const response = yield* HttpClient.execute(HttpClientRequest.acceptJson(req)).pipe(
      Effect.mapError(() => new Error("Cannot reach Cohere North. Check the HTTPS deployment base.")),
    )
    if (response.status !== 200) return yield* Effect.fail(connectionError("authentication", response.status))
    return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError(() => new Error("Invalid North authentication response.")),
    )
  })
}

export const authenticate = Effect.fn("North.authenticate")(
  function* (input: string, secret: string, email?: string) {
    const baseURL = normalizeNorthURL(input)
    if (!baseURL) return yield* Effect.fail(new Error("Enter the North HTTPS deployment base."))
    if (email !== undefined && (!email.trim() || !secret))
      return yield* Effect.fail(new Error("Enter your North email and password."))

    const token =
      email === undefined
        ? secret.trim()
        : (yield* request(
            HttpClientRequest.post(`${baseURL}/v1/signin`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ email, password: secret }),
            ),
            Token,
          )).token
    if ((email !== undefined && token === secret) || !/^[\x21-\x7e]+$/.test(token))
      return yield* Effect.fail(new Error("Invalid North bearer token."))

    const user = yield* request(
      HttpClientRequest.get(`${baseURL}/v1/users/me`).pipe(
        HttpClientRequest.setHeader("Content-Type", "application/json"),
        HttpClientRequest.bearerToken(token),
      ),
      User,
    )
    return { token, userID: user.id }
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(new Error("North authentication timed out.")),
  }),
)
