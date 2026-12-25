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
            const actual = await Installation.protect(file, {
              read: async () => receipt,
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

test.each(["for a moment", "for good"])(
  "keeps the connection while its file can't be replaced %s",
  async (scenario) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
        import assert from "node:assert/strict"
        import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
        import { tmpdir } from "node:os"
        import { join } from "node:path"
        import { Installation } from "./src/diligence/installation.ts"
        import { Hash } from "@opencode/util/hash"

        const scenario = process.argv.at(-1)
        const root = realpathSync(mkdtempSync(join(tmpdir(), "od-replace-")))
        try {
          const file = join(root, "installation.json")
          const prior = { id: "00000000-0000-4000-8000-000000000001", state: "setup" }
          const original = JSON.stringify(prior)
          writeFileSync(file, original)
          let receipt = Hash.sha256(original)
          let blocked = true
          let during
          await Installation.protect(file, {
            read: async () => receipt,
            save: async (value) => {
              receipt = value
              if (!blocked || value === Hash.sha256(original)) return
              // Without its stage, the file can't be replaced.
              const stage = file + "." + value
              renameSync(stage, stage + ".held")
              during = Bun.sleep(30).then(async () => {
                const found = await Installation.verified()
                if (scenario === "for a moment") renameSync(stage + ".held", stage)
                return found
              })
            },
          })
          const failure = await Installation.reinstall(prior.id).then(
            () => undefined,
            (error) => error,
          )
          assert.deepEqual(await during, prior)
          const saved = await Installation.verified()
          assert.equal(Hash.sha256(readFileSync(file, "utf8")), receipt)
          if (scenario === "for a moment") {
            assert.equal(failure, undefined)
            assert.notEqual(saved.id, prior.id)
          }
          if (scenario === "for good") {
            assert(failure instanceof Installation.SaveError)
            assert.deepEqual(saved, prior)
            blocked = false
            await Installation.reinstall(prior.id)
            assert.notEqual((await Installation.verified()).id, prior.id)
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
