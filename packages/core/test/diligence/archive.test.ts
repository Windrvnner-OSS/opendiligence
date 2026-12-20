import { expect, test } from "bun:test"
import { inArchive, isArchiveFolder } from "@opencode/core/diligence/archive"

test("archive folders match whole names with an optional number and separator", () => {
  for (const name of ["Archive", "aRcHivEs", "0. Archive", "00 - Archives", "99_ARCHIVE", "1 Archive"]) {
    expect(isArchiveFolder(name)).toBe(true)
  }
  for (const name of ["Archive Policy", "Archived", "Archive.xlsx", "1Archive", "Q&A Archives", "02 - Archives 2025"]) {
    expect(isArchiveFolder(name)).toBe(false)
  }
})

test("only directory components mark a file as historical, at any depth", () => {
  expect(inArchive("Archive/2024/return.xlsx")).toBe(true)
  expect(inArchive("Q&A/00 - Archives/log.xlsx")).toBe(true)
  expect(inArchive("C:\\Deal\\VDR\\99_ARCHIVE\\data.csv")).toBe(true)
  expect(inArchive("VDR/Archive/")).toBe(true)
  expect(inArchive("Archive Policy/Archive")).toBe(false)
  expect(inArchive("Q&A/Archive.xlsx")).toBe(false)
})
