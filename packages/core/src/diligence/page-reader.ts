export * as PageReader from "./page-reader.js"

import { Media } from "@opencode/ai/effect"
import { Effect } from "effect"
import type { Generate } from "../generate.js"
import type { Model } from "../model.js"

/** Says what is on pages of a PDF, for a model that can't be given a PDF in the chat. */
export type Interface = (
  /** Only `pages` of the document, in that order. */
  pdf: Uint8Array,
  pages: readonly number[],
  /** Those of `pages` that have text of their own. Only what else they show is needed. */
  known: readonly number[],
) => Effect.Effect<readonly (readonly [page: number, seen: string])[], { readonly message: string }>

/** Pages in one request. North answers in one piece, however long that takes. */
export const limit = 10

/** Stands before what a reader saw in the text of a page. */
export const mark = "[Read from the page's image by AI]"

/** OCR runs off the service thread, even for a single page. Only text comes back. */
export async function recognize(
  bytes: Uint8Array,
  range: { first: number; last: number } | undefined,
  signal: AbortSignal,
) {
  const { Worker } = await import("node:worker_threads")
  signal.throwIfAborted()
  const worker = new Worker(new URL("./ocr-worker.js", import.meta.url), { workerData: { bytes, range } })
  try {
    return await new Promise<{ pages: number; rows: [string, string][] }>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
      worker.once("exit", () => reject(new Error("OCR stopped before returning text.")))
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  } finally {
    await worker.terminate()
  }
}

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
      if (seen.length) return seen
      return yield* Effect.fail({
        message: "North could not see them. It reads scans and pictures only if an administrator has set that up.",
      })
    })
