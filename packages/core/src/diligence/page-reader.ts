export * as PageReader from "./page-reader.js"

import { Media } from "@opencode/ai/effect"
import { Effect } from "effect"
import type { Generate } from "../generate.js"
import type { Model } from "../model.js"

interface Answer {
  readonly seen: readonly (readonly [page: number, text: string])[]
  /** Why the other pages are missing, if known. */
  readonly reason?: string
}

/** Says what is on pages of a PDF, for a model that can't be given a PDF in the chat. */
export type Interface = (
  /** Only `pages` of the document, in that order. */
  pdf: Uint8Array,
  pages: readonly number[],
  /** Those of `pages` that have text of their own. Only what else they show is needed. */
  known: readonly number[],
) => Effect.Effect<Answer, { readonly message: string }>

/** Pages in one request. North answers in one piece, however long that takes. */
export const limit = 10

/** Stands before what a reader saw in the text of a page. */
export const mark = "[Read from the page's image by AI]"

/** Asks North, which reads a PDF only in a request of its own. */
export const make =
  (generate: Pick<Generate.Interface, "text">, model: Model.Ref): Interface =>
  (pdf, pages, known) =>
    Effect.gen(function* () {
      const scans = pages.filter((page) => !known.includes(page))
      // Text on a page can look like the start of another page. It can't know this request's key.
      const start = `<<<${crypto.randomUUID().slice(0, 8)} Page`
      const prompt = [
        `The attached PDF holds pages ${pages.join(", ")} of a document, in that order.`,
        scans.length &&
          `Copy all text on pages ${scans.join(", ")} word for word in its own language, with tables, handwriting, stamps and signatures.`,
        known.length &&
          `The ordinary text of pages ${known.join(", ")} is known. Give only what their pictures, charts, drawings, handwriting, stamps and comments show, with all names and figures.`,
        `Start each page with its number in this form: ${start} 12>>>.`,
        "Do not summarize, correct or guess. Write [illegible] for words you cannot read, [nothing] for a page with nothing to give and [unreadable] for a page you cannot see.",
      ]
      const answer = yield* generate.text({
        model,
        prompt: prompt.filter(Boolean).join("\n"),
        file: Media.bytes(pdf, "application/pdf"),
      })
      const seen = [...answer.matchAll(new RegExp(`${start} (\\d+)>>>([^]*?)(?=${start} \\d+>>>|$)`, "g"))]
        .map(([, page, text]) => [Number(page), text!.trim()] as const)
        .filter(
          ([page, text]) =>
            pages.includes(page) && text && text !== "[unreadable]" && !text.endsWith("[North response truncated.]"),
        )
      const reason = answer.endsWith("[North response truncated.]")
        ? `North's answer was cut off because it was too long.${pages.length > 1 ? " Reading fewer pages at a time can help." : ""}`
        : undefined
      if (seen.length) return { seen, ...(reason && { reason }) }
      return yield* Effect.fail({
        message:
          reason ?? "North could not see them. It reads scans and pictures only if an administrator has set that up.",
      })
    })
