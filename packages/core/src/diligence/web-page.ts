export * as WebPage from "./web-page.js"

import { HttpClientError } from "effect/http"
import { certificateText } from "../model-retry.js"
import { toSessionError } from "../session/to-session-error.js"

/** Why a web page could not be opened, for the user and the assistant. */
export const failure = (error: unknown) => {
  if (!HttpClientError.isHttpClientError(error)) return toSessionError(error).message
  if (error.reason._tag === "StatusCodeError") return refused(error.reason.response.status)
  const cause = "cause" in error.reason ? error.reason.cause : undefined
  const code = cause instanceof Error && "code" in cause ? String(cause.code) : ""
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "The site wasn't found"
  if (certificateText(`${code} ${cause instanceof Error ? cause.message : ""}`)) return "The site's certificate isn't trusted"
  return "The site couldn't be reached"
}

const refused = (status: number) => {
  if (status === 401) return "The site asks for a sign-in (401)"
  if (status === 403) return "The site refused access (403)"
  if (status === 404 || status === 410) return `The page doesn't exist (${status})`
  if (status === 429) return "The site refused because of too many requests (429)"
  if (status >= 500) return `The site has a problem (${status})`
  return `The site refused the request (${status})`
}

/** What to know about a page that opened: another address than the one asked for, or nothing to read. */
export const notes = (asked: string, opened: string, content: string) => [
  ...(address(asked) === address(opened)
    ? []
    : [{ summary: "Led to another address", detail: `The site led to ${opened}`, minor: true }]),
  ...(content.trim() === ""
    ? [{ summary: "No readable text", detail: "The page has no readable text. It may need JavaScript or a sign-in.", minor: false }]
    : []),
]

// The same page over https, with or without "www." or a last slash, is no news.
const address = (url: string) => new URL(url).href.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")
