export * as Template from "./template.js"

import { readFileSync } from "node:fs"
import file from "#qa-template-file"

// These match template.xlsx, which new logs start from.
export const sheet = "Q&A"
export const columns = {
  number: "Number",
  raised: "Date of Question",
  party: "Asking Party / Firm",
  category: "Category",
  status: "Status",
  priority: "Priority",
  question: "Question / Request",
  date: "Response Date",
  answer: "Answer",
  reference: "VDR Reference Folder / referenced file",
}
export const bytes = () => readFileSync(file)
