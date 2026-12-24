export * as Network from "./network.js"

import { Effect } from "effect"
import { HttpClient, HttpClientError } from "effect/http"
import { ModelRetry } from "../model-retry.js"
import { Installation } from "./installation.js"

/** Whether an answer is a web page, such as a network's sign-in page. No provider answers a question with one. */
export const webPage = (contentType: string | null | undefined) => /^\s*text\/html\b/i.test(contentType ?? "")

/** What answered in the provider's place, or undefined when the provider did. Never names a redirect's path or query. */
export function interception(status: number, headers: Headers, url: string) {
  if (status >= 300 && status < 400) {
    const target = URL.parse(headers.get("location") ?? "", url)?.hostname
    return blocked(`HTTP ${status}${target ? ` to ${target}` : ""}`)
  }
  // 511 is a network's own way of asking for its sign-in.
  if (status === 511) return blocked("HTTP 511")
  if (status >= 200 && status < 300 && webPage(headers.get("content-type")))
    return blocked(`HTTP ${status}, a web page`)
}

const blocked = (detail: string) => new Installation.BlockedError(`${Installation.networkPage} (${detail})`)

/** The advice for a certificate this computer refused, or undefined for any other failure. */
function refused(error: unknown, url: string): Installation.BlockedError | undefined {
  if (!(error instanceof Error)) return
  const code = "code" in error && typeof error.code === "string" ? error.code : ""
  if (ModelRetry.CERTIFICATE_FAILURE.test(`${code} ${error.message}`))
    return new Installation.BlockedError(Installation.certificate(url, code || error.message))
  return refused(error.cause, url)
}

/** A fetch that says when a certificate or a sign-in page kept a request from the provider. Never follows a redirect. */
export const fetch =
  (send: typeof globalThis.fetch) =>
  async (request: Request): Promise<Response> => {
    const response = await send(request, { redirect: "manual" }).catch((error: unknown) => {
      throw refused(error, request.url) ?? error
    })
    const page = interception(response.status, response.headers, request.url)
    if (!page) return response
    await response.body?.cancel().catch(() => undefined)
    throw page
  }

/** The same for an HTTP client, whose requests must not follow redirects. `Installation.unreachable` finds the reason. */
export const client = (http: HttpClient.HttpClient) =>
  HttpClient.transform(http, (effect, request) => {
    const fail = (cause: Error) =>
      new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) })
    const page = (response: { status: number; headers: Record<string, string> }) =>
      interception(response.status, new Headers(response.headers), request.url)
    return effect.pipe(
      Effect.mapError((error) => {
        // Some clients fail on an error status instead of returning it.
        const cause = error.response ? page(error.response) : refused(error.cause, request.url)
        return cause ? fail(cause) : error
      }),
      Effect.flatMap((response) => {
        const cause = page(response)
        return cause ? Effect.fail(fail(cause)) : Effect.succeed(response)
      }),
    )
  })
