import { expect, test } from "bun:test"
import path from "node:path"
import { Diligence } from "@opencode/core/diligence/scope"
import { tmpdir } from "../fixture/tmpdir"

test("only a selected lead gets workbook tools and qa_select is offered only without a log", () => {
  const scope = { projectId: "Example", root: "/Example", revision: "1", files: ["Ledger.xlsx"], folders: [] }
  const bound = { ...scope, qa: { file: "Ledger.xlsx", sheet: "Requests", revision: "2", create: false } }
  const tools = (...input: Parameters<typeof Diligence.tools>) =>
    [...Diligence.tools(...input)].filter((name) => name.startsWith("qa_"))
  expect(tools(scope, false, true)).toEqual(["qa_inspect", "qa_select", "qa_propose", "qa_write"])
  expect(tools(bound, false, true)).toEqual(["qa_inspect", "qa_propose", "qa_write"])
  for (const log of [scope, bound])
    for (const [reviewer, workbook] of [
      [true, true],
      [false, false],
    ] as const)
      expect(tools(log, reviewer, workbook)).toEqual([])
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
