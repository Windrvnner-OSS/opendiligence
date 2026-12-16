export * as Search from "./search.js"

import { Effect } from "effect"
import path from "node:path"
import { FileSystem } from "../filesystem.js"
import type { Ripgrep } from "../ripgrep.js"
import { RelativePath } from "../schema.js"
import { Diligence } from "./scope.js"

type Input = { scope: Diligence.Scope; path?: string; rg: Ripgrep.Interface }
function localPattern(relative: string, pattern: string) {
  const prefix = relative.split(path.sep).join("/") + "/"
  return pattern.startsWith(prefix) ? pattern.slice(prefix.length) : pattern
}

export const glob = Effect.fn("Search.glob")(function* (input: Input & Omit<Ripgrep.GlobInput, "cwd">) {
  const hits: FileSystem.Entry[] = []
  const targets = yield* Effect.promise(() => Diligence.targets(input.scope, input.path ?? "."))
  for (const target of targets) {
    const relative = path.relative(input.scope.root, target.absolute)
    if (!target.directory) {
      if ((input.hidden || !relative.startsWith(".")) && path.matchesGlob(relative, input.pattern))
        hits.push({ path: RelativePath.make(relative), type: "file" })
    } else {
      const pattern = localPattern(relative, input.pattern)
      const entries = yield* input.rg.glob({
        environment: input.environment,
        cwd: target.absolute,
        pattern,
        hidden: input.hidden,
        limit: input.limit - hits.length,
      })
      for (const entry of entries) hits.push({ ...entry, path: RelativePath.make(path.join(relative, entry.path)) })
    }
    if (hits.length >= input.limit) break
  }
  return hits
})

export const grep = Effect.fn("Search.grep")(function* (input: Input & Omit<Ripgrep.GrepInput, "cwd" | "file">) {
  const hits: FileSystem.Match[] = []
  const targets = yield* Effect.promise(() => Diligence.targets(input.scope, input.path ?? "."))
  for (const target of targets) {
    const cwd = target.directory ? target.absolute : path.dirname(target.absolute)
    const file = target.directory ? undefined : path.basename(target.absolute)
    if (file && input.include && !path.matchesGlob(file, input.include)) continue
    const matches = yield* input.rg.grep({
      environment: input.environment,
      cwd,
      file,
      pattern: input.pattern,
      include: input.include && localPattern(path.relative(input.scope.root, cwd), input.include),
      literal: input.literal,
      caseSensitive: input.caseSensitive,
      limit: input.limit - hits.length,
    })
    for (const match of matches)
      hits.push({
        ...match,
        entry: {
          ...match.entry,
          path: RelativePath.make(path.relative(input.scope.root, path.resolve(cwd, match.entry.path))),
        },
      })
    if (hits.length >= input.limit) break
  }
  return hits
})
