import { Media } from "@opencode/ai/effect"
import { PageReader } from "@opencode/core/diligence/page-reader"
import { Generate } from "@opencode/core/generate"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "../lib/effect"

const model = Model.Ref.make({ providerID: Provider.ID.make("cohere-north"), id: Model.ID.make("chat") })
const pdf = new TextEncoder().encode("%PDF-scan")
// Pages 3 and 5 are scans. Page 9 has text of its own. KEY in an answer is the one the question gives.
const read = (answer: Effect.Effect<string, Generate.Error>, asked: Generate.TextInput[] = [], pages = [3, 5, 9]) =>
  PageReader.make(
    {
      text: (input) => {
        asked.push(input)
        const key = /<<<(\w+) Page/.exec(input.prompt)?.[1] ?? ""
        return Effect.map(answer, (text) => text.replaceAll("KEY", key))
      },
    },
    model,
  )(pdf, pages, [9])

it.effect("returns what North saw by the document's page numbers", () =>
  Effect.gen(function* () {
    const asked: Generate.TextInput[] = []
    const pages = yield* read(
      Effect.succeed(
        "Here it is.\n<<<KEY Page 3>>>\nPage 5 of 9\n<<<Page 9>>>\nRent: 100\n<<<KEY Page 5>>>\n[unreadable]\n<<<KEY Page 9>>>\n[nothing]\n<<<KEY Page 40>>>\nInvented",
      ),
      asked,
    )
    expect(pages).toEqual({
      seen: [
        [3, "Page 5 of 9\n<<<Page 9>>>\nRent: 100"],
        [9, "[nothing]"],
      ],
    })
    expect(asked[0]!.model).toEqual(model)
    expect(asked[0]!.prompt).toContain("holds pages 3, 5, 9 of a document")
    expect(asked[0]!.prompt).toContain("Copy all text on pages 3, 5 ")
    expect(asked[0]!.prompt).toContain("The ordinary text of pages 9 is known.")
    expect(asked[0]!.file).toEqual(Media.bytes(pdf, "application/pdf"))
  }),
)

it.effect("does not keep the page a cut-off answer ends in, and says that it was cut off", () =>
  Effect.gen(function* () {
    const half = "<<<KEY Page 5>>>\nHalf a sen\n[North response truncated.]"
    const several = "North's answer was cut off because it was too long. Reading fewer pages at a time can help."
    expect(yield* read(Effect.succeed("<<<KEY Page 3>>>\nWhole\n" + half))).toEqual({
      seen: [[3, "Whole"]],
      reason: several,
    })
    expect((yield* read(Effect.succeed(half)).pipe(Effect.flip)).message).toBe(several)
    expect((yield* read(Effect.succeed(half), [], [5]).pipe(Effect.flip)).message).toBe(
      "North's answer was cut off because it was too long.",
    )
  }),
)

it.effect("an answer without any page is a failure that says what North needs", () =>
  Effect.gen(function* () {
    for (const answer of ["I can't see a document.", "<<<KEY Page 3>>>\n[unreadable]"])
      expect((yield* read(Effect.succeed(answer)).pipe(Effect.flip)).message).toBe(
        "North could not see them. It reads scans and pictures only if an administrator has set that up.",
      )
    const down = new Generate.UnavailableError({ message: "North file upload failed (HTTP 503)." })
    expect((yield* read(Effect.fail(down)).pipe(Effect.flip)).message).toBe("North file upload failed (HTTP 503).")
  }),
)
