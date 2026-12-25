import { expect, test } from "bun:test"
import { inArchive, isArchiveFolder, leftOut, skipping } from "@opencode/core/diligence/archive"

test("archive folders match whole names with an optional number and separator", () => {
  for (const name of ["Archive", "aRcHivEs", "0. Archive", "00 - Archives", "99_ARCHIVE", "1 Archive"]) {
    expect(isArchiveFolder(name)).toBe(true)
  }
  for (const name of ["Archive Policy", "Archived", "Archive.xlsx", "1Archive", "Q&A Archives", "02 - Archives 2025"]) {
    expect(isArchiveFolder(name)).toBe(false)
  }
})

test("dotted folder numbers still require a separator and a whole archive name", () => {
  for (const name of ["1.2 Archive", "01.03 Archive", "1.2. Archive", "4.3.1 - Archives", "1.02_ARCHIVE"]) {
    expect(isArchiveFolder(name)).toBe(true)
  }
  for (const name of ["1.2Archive", "1.2 Archive Policy", "1.A Archive", "1.2. Archived"]) {
    expect(isArchiveFolder(name)).toBe(false)
  }
})

test("only directory components mark a file as historical, at any depth", () => {
  expect(inArchive("Archive/2024/return.xlsx")).toBe(true)
  expect(inArchive("VDR/1.2 Archive/x.pdf")).toBe(true)
  expect(inArchive("Q&A/00 - Archives/log.xlsx")).toBe(true)
  expect(inArchive("C:\\Deal\\VDR\\99_ARCHIVE\\data.csv")).toBe(true)
  expect(inArchive("VDR/Archive/")).toBe(true)
  expect(inArchive("Archive Policy/Archive")).toBe(false)
  expect(inArchive("Q&A/Archive.xlsx")).toBe(false)
})

test("files left out are counted by their outermost archive folder, without lock files", () => {
  const { exclude, folders } = skipping()
  const files = ["VDR/Archive/a.pdf", "VDR/Archive/2024/1. Archive/b.pdf", "VDR/Archive/~$a.docx", "Archive\\c.pdf"]
  for (const file of files) expect(exclude(file)).toBe(true)
  expect(exclude("VDR/~$a.docx")).toBe(true)
  expect(exclude("VDR/Archive.pdf")).toBe(false)
  expect(leftOut(folders)).toEqual([
    "Files left out because they are in Archive folders: Archive (1), VDR/Archive (2).",
  ])
  expect(leftOut(new Map())).toEqual([])
  expect(leftOut(new Map([["Archive", undefined]]))).toEqual([
    "Files left out because they are in Archive folders: Archive (couldn't be counted).",
  ])
})
