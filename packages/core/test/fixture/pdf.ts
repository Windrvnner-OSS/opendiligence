/**
 * A PDF of `count` pages. Each page has the text `text` gives it, or a filled rectangle and no text, as a scan would.
 * Pages for which `drawn` is true have both. `pictures` places pictures on a page, each given as its PDF matrix.
 */
export function pdfOf(
  count: number,
  text: (page: number) => string | undefined = () => undefined,
  drawn: (page: number) => boolean = () => false,
  pictures: (page: number) => readonly string[] = () => [],
) {
  const numbers = Array.from({ length: count }, (_, index) => index + 1)
  const kids = numbers.map((page) => `${2 + page * 2} 0 R`).join(" ")
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${kids}]/Count ${count}/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>>>`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>",
    ...numbers.flatMap((page) => {
      const words = text(page)
      const content = [
        ...pictures(page).map((placed) => `q ${placed} cm BI /W 1 /H 1 /CS /G /BPC 8 ID A EI Q`),
        ...(words === undefined || drawn(page) ? [`${page} 10 100 100 re f`] : []),
        ...(words === undefined ? [] : [`BT /F1 12 Tf 40 700 Td (${words}) Tj ET`]),
      ].join(" ")
      return [
        `<</Type/Page/Parent 2 0 R/Contents ${3 + page * 2} 0 R>>`,
        `<</Length ${content.length}>>\nstream\n${content}\nendstream`,
      ]
    }),
  ]
  const parts = objects.map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`)
  const header = "%PDF-1.4\n"
  const offsets = parts.map((_, index) => parts.slice(0, index).reduce((sum, part) => sum + part.length, header.length))
  const end = offsets.at(-1)! + parts.at(-1)!.length
  return Buffer.from(
    `${header}${parts.join("")}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
      .join("")}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${end}\n%%EOF\n`,
    "latin1",
  )
}
