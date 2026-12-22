import { expect, test } from "bun:test"
import path from "node:path"
import { Diligence } from "@opencode/core/diligence/scope"
import { tmpdir } from "../fixture/tmpdir"

test("only a selected lead gets workbook tools and an unbound source can only be inspected", () => {
  const scope = { projectId: "Example", root: "/Example", revision: "1", files: ["Ledger.xlsx"], folders: [] }
  const bound = { ...scope, qa: { file: "Ledger.xlsx", sheet: "Requests", revision: "2", create: false } }
  expect(Diligence.tools(scope, false, true).has("qa_inspect")).toBe(true)
  expect(Diligence.tools(scope, false, true).has("qa_propose")).toBe(false)
  expect(Diligence.tools(bound, false, true).has("qa_write")).toBe(true)
  expect(Diligence.tools(bound, false, false).has("qa_write")).toBe(false)
  expect(Diligence.tools(bound, true, true).has("qa_write")).toBe(false)
})

test("an incomplete search blocks proposed questions until a narrower inspection", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await Bun.write(
    file,
    JSON.stringify({
      id: crypto.randomUUID(),
      state: "locked",
      connection: {
        providerID: "openai",
        method: "key",
        baseURL: "https://api.openai.com/v1",
        credentialID: "crd_qa_check",
        identity: "synthetic-workbook-test",
      },
    }),
  )
  // Register the real tools in an isolated sidecar. The synthetic pin cannot run an installed workbook engine.
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      "--define",
      `OPENDILIGENCE_WORKBOOK_SHA256:${JSON.stringify("0".repeat(64))}`,
      "--preload",
      "./test/diligence/preload.ts",
      "--timeout",
      "25000",
      "-t",
      "capped question evidence",
      "./test/diligence/sidecar.ts",
    ],
    {
      env: {
        ...process.env,
        OPENCODE_FLAGS: "document_readers,workbook_editing",
        OPENDILIGENCE_INSTALLATION: file,
      },
      stderr: "pipe",
    },
  )
  const output = await new Response(child.stderr).text()
  expect(await child.exited, output).toBe(0)
  // The child loads all of Core: up to 38s on a busy Windows runner. Its own 25s limit reports a hang.
}, 60_000)
