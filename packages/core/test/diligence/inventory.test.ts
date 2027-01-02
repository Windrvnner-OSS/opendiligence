import { expect, test } from "bun:test"
import { Inventory } from "@opencode/core/diligence/inventory"
import type { Diligence } from "@opencode/core/diligence/scope"

test("inventory is shared by selection and invalidated by revocation", () => {
  const scope: Diligence.Scope = {
    projectId: "inventory-test",
    root: "/deal",
    revision: "first",
    folders: ["b", "a"],
    files: [],
    logs: [],
  }
  const snapshot: Inventory.Snapshot = {
    listing: { files: ["a/file.pdf"], roots: [], links: [], missing: [], unread: [], archives: [], historical: false },
    stamps: new Map([["a/file.pdf", "1:2:3:4"]]),
    refreshedAt: 42,
  }
  Inventory.record(scope, snapshot)
  expect(Inventory.get({ ...scope, folders: ["a", "b"] })).toBe(snapshot)
  Inventory.record(scope, { ...snapshot, refreshedAt: 41 })
  expect(Inventory.get(scope)).toBe(snapshot)
  expect(Inventory.get({ ...scope, files: ["new.pdf"] })).toBeUndefined()
  expect(Inventory.previous({ ...scope, files: ["new.pdf"] })).toBe(snapshot)
  expect(Inventory.get({ ...scope, revision: "after-revocation" })).toBeUndefined()
  expect(Inventory.previous({ ...scope, revision: "after-revocation" })).toBeUndefined()
  expect(Inventory.get({ ...scope, projectId: "other" })).toBeUndefined()
  Inventory.remove(scope)
  expect(Inventory.get(scope)).toBeUndefined()
})
