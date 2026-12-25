export * as Refusal from "./refusal.js"

import { Option, Schema } from "effect"
import { Installation } from "./installation.js"

/** Removes logins from what a provider says, also where it repeats them encoded. */
export function redact(text: string, secrets: Iterable<string>) {
  return [...secrets]
    .flatMap((secret) => {
      const bytes = Buffer.from(secret)
      // The last characters of Base64 depend on what follows, such as the colon of a Basic login.
      const whole = bytes.subarray(0, bytes.length - (bytes.length % 3))
      return [
        secret,
        JSON.stringify(secret).slice(1, -1),
        encodeURIComponent(secret),
        whole.toString("base64"),
        whole.toString("base64url"),
      ]
    })
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((said, form) => said.replaceAll(form, "[redacted]"), text)
}

/** An AI provider's API never answers with a web page. Something on the way, such as a web filter, does. */
export const webPage = (type: string | null | undefined) => /^text\/html\b/i.test(type ?? "")

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
      Schema.Struct({ error: Schema.String }),
      Schema.Struct({ message: Schema.String }),
    ]),
  ),
)

/** Why a provider refused a request while connecting, in its own words, and what the user can do about it. */
export function connecting(input: {
  readonly status: number
  readonly type?: string | null
  readonly body?: string
  readonly secrets: Iterable<string>
  /** The model ID being checked. Without one, the provider was asked for its list. */
  readonly model?: string
}) {
  const page = webPage(input.type) || /^\s*<(?:!doctype|html)/i.test(input.body ?? "")
  if (page && (input.status === 401 || input.status === 403)) return new Error(Installation.blocked)
  const reason = page ? "" : redact(said(input.body ?? ""), input.secrets).trim()
  const answer = `The provider answered with HTTP ${input.status}${reason && ": " + reason}`
  return Object.assign(
    new Error(
      [/[.!?]$/.test(answer) ? answer : answer + ".", advice(input.status, reason, input.model)].join(" ").trim(),
    ),
    { status: input.status },
  )
}

function said(body: string) {
  const found = Option.getOrUndefined(decode(body))
  if (!found) return body
  if ("message" in found) return found.message
  return typeof found.error === "string" ? found.error : found.error.message
}

function advice(status: number, reason: string, model?: string) {
  if (status === 401) return "Check the API key."
  if (status === 429) return "Try again later, or check your plan and credit with the provider."
  if (status >= 500) return "Try again later."
  if (status === 404) return model ? "Check the model ID and the API base URL." : "Check the API base URL."
  // A 403 can also be about the network or the account, so only a missing reason leaves the key to check.
  if (status === 403) return reason ? "" : "Check the API key and its model access."
  return model ? "Check the model ID." : ""
}
