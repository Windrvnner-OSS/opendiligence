import { expect, test } from "bun:test"

test.each(["committed", "uncommitted", "tampered", "invalid", "save-interrupted"])(
  "handles an interrupted installation replacement (%s)",
  async (scenario) => {
    // Installation.protect owns process-wide state. Give each case its own marker and authority.
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
          import assert from "node:assert/strict"
          import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
          import { tmpdir } from "node:os"
          import { join } from "node:path"
          import { Installation } from "./src/diligence/installation.ts"
          import { Hash } from "@opencode/util/hash"

          const scenario = process.argv.at(-1)
          const root = realpathSync(mkdtempSync(join(tmpdir(), "od-recover-")))
          try {
            const file = join(root, "installation.json")
            const prior = { id: "00000000-0000-4000-8000-000000000001", state: "setup" }
            const next = { id: "00000000-0000-4000-8000-000000000002", state: "setup" }
            const original = JSON.stringify(prior)
            const text = JSON.stringify(scenario === "invalid" ? { ...next, state: "unknown" } : next)
            const digest = Hash.sha256(text)
            const stage = file + "." + digest
            const rejected = scenario === "tampered" || scenario === "invalid"
            const committed = scenario === "committed" || rejected
            let receipt = committed ? digest : Hash.sha256(original)
            writeFileSync(file, original)
            if (scenario !== "save-interrupted")
              writeFileSync(stage, scenario === "tampered" ? original : text)

            const failure = new Error("Credential store lost its response")
            let locked = false
            const actual = await Installation.protect(file, {
              read: async () => {
                if (locked) throw new Error("The credential store is locked")
                return receipt
              },
              save: async (value) => {
                assert.equal(scenario, "save-interrupted", "Recovery must never change the receipt")
                receipt = value
                throw failure
              },
            })
            const expected = scenario === "committed" ? next : rejected ? undefined : prior
            assert.deepEqual(actual, expected)
            assert.deepEqual(await Installation.verified(), expected)
            assert.equal(readFileSync(file, "utf8"), scenario === "committed" ? text : original)
            assert.equal(existsSync(stage), scenario === "uncommitted" || rejected)

            if (scenario === "committed") {
              locked = true
              assert.equal(await Installation.verified(), undefined)
              await assert.rejects(Installation.reinstall(next.id), { message: Installation.restore })
              locked = false
              assert.deepEqual(await Installation.verified(), next)
            }

            if (scenario === "save-interrupted") {
              await assert.rejects(Installation.reinstall(prior.id), failure)
              assert.equal(readFileSync(file, "utf8"), original)
              assert.equal(await Installation.verified(), undefined)
              const pending = readFileSync(file + "." + receipt, "utf8")
              assert.equal(Hash.sha256(pending), receipt)
              const marker = JSON.parse(pending)
              assert.equal(marker.state, "setup")
              assert.notEqual(marker.id, prior.id)
            }
          } finally {
            rmSync(root, { recursive: true, force: true })
          }
        `,
        scenario,
      ],
      { cwd: import.meta.dir + "/../..", stderr: "pipe" },
    )
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(status, stderr).toBe(0)
  },
)
