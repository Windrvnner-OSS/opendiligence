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

test("provisional credits are scoped to a live preparation and discarded on removal", () => {
  const scope: Diligence.Scope = {
    projectId: "provisional-test",
    root: "/deal",
    revision: "1",
    folders: ["a"],
    files: [],
    logs: [],
  }
  const stamps = new Map<string, string>()
  const snapshot: Inventory.Snapshot = {
    listing: { files: ["a/file.pdf"], roots: [], links: [], missing: [], unread: [], archives: [], historical: false },
    stamps,
    refreshedAt: 1,
  }
  Inventory.begin(scope, snapshot)
  expect(Inventory.search(scope)).toBe(snapshot)
  expect(Inventory.get(scope)).toBeUndefined()
  Inventory.credit(scope, snapshot, "a/file.pdf", "one")
  expect(stamps.get("a/file.pdf")).toBe("one")
  Inventory.credit({ ...scope, revision: "revoked" }, snapshot, "a/file.pdf", "two")
  expect(stamps.get("a/file.pdf")).toBe("one")
  Inventory.end(scope, snapshot)
  expect(Inventory.search(scope)).toBeUndefined()
  Inventory.record(scope, snapshot)
  const next = { ...snapshot, stamps: new Map<string, string>(), refreshedAt: 2 }
  Inventory.begin(scope, next)
  expect(Inventory.search(scope)).toBe(snapshot)
  Inventory.end(scope, next)
  expect(Inventory.get(scope)).toBe(snapshot)
  Inventory.removeDeal(scope.projectId)
  Inventory.begin(scope, { ...snapshot, stamps: new Map() })
  Inventory.credit(scope, snapshot, "a/file.pdf", "old")
  expect(Inventory.search(scope)?.stamps.size).toBe(0)
  Inventory.removeDeal(scope.projectId)
})
