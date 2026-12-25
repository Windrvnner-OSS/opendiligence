export * as SkillScan from "./skill-scan.js"

import { FSUtil } from "@opencode/util/fs-util"
import path from "path"
import { Effect } from "effect"

const MAX_DEPTH = 6

export const ignore = [...FSUtil.ignoreGlobs, "**/.*", "**/.*/**"]

export const scan = Effect.fn("SkillScan.scan")(function* (root: string) {
  const fs = yield* FSUtil.Service
  const files: string[] = []
  // What the user has to correct before a skill here is found.
  const problems: string[] = []
  const queue = [{ directory: root, depth: 0 }]
  for (const item of queue) {
    const entries = yield* fs.readDirectoryEntries(item.directory).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (error.reason._tag !== "NotFound")
            problems.push(`${item.directory} can't be read, so its skills aren't used.`)
          return []
        }),
      ),
    )
    const children = yield* Effect.forEach(
      entries.filter((entry) => !entry.name.startsWith(".") && !FSUtil.ignoredDirectories.includes(entry.name)),
      (entry) => {
        const target = path.join(item.directory, entry.name)
        if (entry.type !== "SymbolicLink") return Effect.succeed({ name: entry.name, path: target, type: entry.type })
        return fs.stat(target).pipe(
          Effect.map((info) => info.type),
          Effect.catch(() =>
            Effect.sync(() => {
              problems.push(`${target} is a broken link, so it isn't used.`)
              return "Unknown" as const
            }),
          ),
          Effect.map((type) => ({ name: entry.name, path: target, type })),
        )
      },
    )
    const skill = children.find((child) => child.type === "File" && child.name === "SKILL.md")
    if (skill) {
      files.push(skill.path)
      continue
    }
    // Windows hides the ending of a file called SKILL.md.txt.
    const misnamed = children.find((child) => child.type === "File" && /^skill\.md(\.txt)?$/i.test(child.name))
    if (misnamed && !(item.depth === 0 && misnamed.name.endsWith(".md")))
      problems.push(`${misnamed.path} isn't used, because a skill's file must be called SKILL.md.`)
    if (item.depth === 0)
      files.push(
        ...children.filter((child) => child.type === "File" && child.name.endsWith(".md")).map((child) => child.path),
      )
    if (item.depth < MAX_DEPTH)
      queue.push(
        ...children
          .filter((child) => child.type === "Directory")
          .map((child) => ({ directory: child.path, depth: item.depth + 1 })),
      )
  }
  return { files: files.toSorted(), problems }
})
