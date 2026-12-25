export * as ConfigSkillPlugin from "./skill.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import path from "path"
import { isDeepStrictEqual } from "node:util"
import { Effect, FiberMap, PubSub, Semaphore, Stream } from "effect"
import { Config } from "../../config.js"
import { Installation } from "../../diligence/installation.js"
import { Watcher } from "../../filesystem/watcher.js"
import { Location } from "../../location.js"
import { AbsolutePath } from "../../schema.js"
import { Skill } from "../../skill.js"
import { SkillDiscovery } from "../../skill/discovery.js"
import { SkillFile } from "./skill-file.js"
import { SkillScan } from "./skill-scan.js"

type Source = Skill.DirectorySource | Skill.UrlSource

/**
 * Watches skill sources and coalesces bursts of file events into one serialized rescan.
 * The skill plugin and the `.claude`/`.agents` compatibility plugin each own one pipeline.
 */
const sourceWatches = Effect.fnUntraced(function* () {
  const watcher = yield* Watcher.Service
  const watches = yield* FiberMap.make<string>()
  const changes = yield* PubSub.sliding<string>(1)
  const lock = Semaphore.makeUnsafe(1)
  const key = (type: "file" | "directory", target: string) => `${type}:${path.resolve(target)}`

  const watch = Effect.fn("ConfigSkillPlugin.watch")(function* (target: string, type: "file" | "directory") {
    const resolved = path.resolve(target)
    const updates = yield* watcher.subscribe(
      type === "directory" ? { path: resolved, type, ignore: SkillScan.ignore } : { path: resolved, type },
    )
    yield* FiberMap.run(
      watches,
      key(type, resolved),
      updates.pipe(Stream.runForEach((update) => PubSub.publish(changes, update.path).pipe(Effect.asVoid))),
      { onlyIfMissing: true, startImmediately: true },
    )
  })

  return {
    watch,
    /** Drops a watch for a target that disappeared, so its re-creation is watched again. */
    forget: (type: "file" | "directory", target: string) => FiberMap.remove(watches, key(type, target)),
    clear: FiberMap.clear(watches),
    /** Feeds one change into the rescan pipeline. */
    publish: (file: string) => PubSub.publish(changes, file).pipe(Effect.asVoid),
    /** Serializes rescans so two config updates cannot interleave their watch sets. */
    serialized: <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermit(effect),
    /**
     * Runs `rescan` once per burst. Subscribing before debouncing keeps updates that arrive
     * while the debounce starts its pull.
     */
    rescan: <R>(rescan: (file: string) => Effect.Effect<void, never, R>) =>
      PubSub.subscribe(changes).pipe(
        Effect.flatMap((updates) =>
          Stream.fromSubscription(updates).pipe(
            Stream.debounce("100 millis"),
            Stream.runForEach(rescan),
            Effect.forkScoped({ startImmediately: true }),
          ),
        ),
      ),
  }
})

/** The skill in one file, or why it isn't used. */
const readSkill = Effect.fn("ConfigSkillPlugin.readSkill")(function* (directory: string, filepath: string) {
  const fs = yield* FSUtil.Service
  const content = yield* fs.readFileStringSafe(filepath).pipe(Effect.orElseSucceed(() => undefined))
  if (content === undefined) return `${filepath} can't be read, so it isn't used.`
  if (!content) return `${filepath} is empty, so it isn't used.`
  if (content.includes("\0")) return `${filepath} isn't used, because it isn't saved as UTF-8 text.`
  const parsed = SkillFile.parse(directory, filepath, content)
  if (parsed._tag === "Parsed") return parsed.skill
  yield* Effect.logDebug("skill file skipped", {
    filepath,
    reason: parsed.reason,
    ...(parsed.reason === "frontmatter" ? { issue: parsed.issue } : {}),
  })
  return `${filepath} isn't used, because the part between the --- lines at its top has a mistake.`
})

export const Plugin = define({
  id: "opencode.config.skill",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const discovery = yield* SkillDiscovery.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const registry = yield* Skill.Service
    const loaded: {
      sources: Source[]
      beside: string[]
      skills: Skill.Info[]
      problems: string[]
      complete: boolean
    } = {
      sources: [],
      // The folders of the settings files. Their own `skill` and `skills` folders needn't exist.
      beside: [],
      skills: [],
      problems: [],
      complete: false,
    }
    const sources = yield* sourceWatches()

    function firstMissing(target: string): Effect.Effect<string | undefined> {
      const parent = path.dirname(target)
      if (parent === target) return Effect.undefined
      return fs.isDir(parent).pipe(Effect.flatMap((exists) => (exists ? Effect.succeed(target) : firstMissing(parent))))
    }

    const watchDirectory: (directory: string) => Effect.Effect<string[]> = Effect.fn(
      "ConfigSkillPlugin.watchDirectory",
    )(function* (directory: string) {
      const target = path.resolve(directory)
      const resolved = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined))
      if (resolved) {
        yield* sources.watch(resolved, "directory")
        if (resolved !== target) yield* sources.watch(target, "file")
        return resolved === target ? [target] : [target, resolved]
      }
      const missing = yield* firstMissing(target)
      if (missing) yield* sources.watch(missing, "file")
      if (
        yield* fs.realPath(directory).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      ) {
        if (missing) yield* sources.forget("file", missing)
        return yield* watchDirectory(directory)
      }
      return [target]
    })

    function resolve(entries: Entry[]) {
      const result: Source[] = []
      const add = (source: Source) => {
        if (result.some((item) => Skill.Source.equals(item, source))) return
        result.push(source)
      }
      const directories = entries.flatMap((entry) => (entry.type === "directory" ? [entry.path] : []))
      const items = entries.flatMap((entry) =>
        entry.type === "document"
          ? (entry.info.skills ?? []).map((item) => ({
              item,
              // The open folder is a deal folder in the installed app, so a path starts at the settings file instead.
              base: Installation.desktop && entry.path ? path.dirname(entry.path) : location.directory,
            }))
          : [],
      )
      for (const directory of directories) {
        add(Skill.DirectorySource.make({ type: "directory", path: AbsolutePath.make(path.join(directory, "skill")) }))
        add(Skill.DirectorySource.make({ type: "directory", path: AbsolutePath.make(path.join(directory, "skills")) }))
      }
      for (const { item, base } of items) {
        if (URL.canParse(item) && /^(https?:)$/.test(new URL(item).protocol)) {
          add(Skill.UrlSource.make({ type: "url", url: item }))
          continue
        }
        const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
        add(
          Skill.DirectorySource.make({
            type: "directory",
            path: AbsolutePath.make(path.isAbsolute(expanded) ? expanded : path.join(base, expanded)),
          }),
        )
      }
      return result
    }

    const load = Effect.fn("ConfigSkillPlugin.load")(function* (source: Source) {
      const failed: string[] = []
      const directories =
        source.type === "directory"
          ? [source.path]
          : yield* discovery
              .pull(source.url, (skill) => failed.push(skill))
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed to load skill source", {
                    source: Skill.Source.key(source),
                    cause,
                  }).pipe(Effect.as([] as AbsolutePath[])),
                ),
              )
      // A failed pull yields no directories, the same as an empty index.
      if (source.type === "url" && directories.length + failed.length === 0)
        loaded.problems.push(`No skills came from ${source.url}. It may not answer, or have no list of skills.`)
      if (source.type === "url")
        loaded.problems.push(
          ...failed.map((skill) => `The skill ${skill} from ${source.url} couldn't be downloaded, or not completely.`),
        )
      if (source.type === "url" && (directories.length === 0 || failed.length > 0)) loaded.complete = false
      if (
        source.type === "directory" &&
        !loaded.beside.some((folder) => ["skill", "skills"].some((name) => path.join(folder, name) === source.path)) &&
        !(yield* fs.isDir(source.path))
      )
        loaded.problems.push(`${source.path} is in your settings as a folder with skills, but there is no such folder.`)
      const roots = (yield* Effect.forEach(directories, watchDirectory)).flat()
      const skills: Skill.Info[] = []
      for (const directory of directories) {
        const found = yield* SkillScan.scan(directory)
        loaded.problems.push(...found.problems)
        for (const filepath of found.files) {
          const resolved = yield* fs.realPath(filepath).pipe(Effect.orElseSucceed(() => filepath))
          if (!roots.some((root) => FSUtil.contains(root, resolved))) yield* sources.watch(resolved, "file")
          const skill = yield* readSkill(directory, filepath)
          if (typeof skill === "string") loaded.problems.push(skill)
          else skills.push(skill)
        }
      }
      yield* Effect.logDebug("skill source loaded", {
        source: Skill.Source.key(source),
        type: source.type,
        directories,
        skills: skills.map((skill) => skill.id),
      })
      return skills
    })

    const refresh = Effect.fn("ConfigSkillPlugin.refresh")(
      function* (file?: string) {
        // Without a changed file the rescan comes from config. The same sources are already loaded and
        // watched, so skip it unless the last rescan left a remote source unloaded.
        if (!file) {
          const entries = yield* config.entries()
          const next = resolve(entries)
          if (loaded.complete && isDeepStrictEqual(loaded.sources, next)) return false
          loaded.sources = next
          loaded.beside = entries.flatMap((entry) => (entry.type === "directory" ? [entry.path] : []))
        }
        yield* sources.clear
        loaded.complete = true
        loaded.problems = []
        const current = loaded.sources
        // A later source wins; the registry reports the skill it replaces.
        loaded.skills = (yield* Effect.forEach(current, load)).flat()
        if (file) {
          yield* Effect.logInfo("skills rescanned", {
            file,
            sources: current.map(Skill.Source.key),
            skills: loaded.skills.map((skill) => skill.id),
          })
        }
        return true
      },
      (effect, ..._args: [file?: string]) => sources.serialized(effect),
    )

    // Editor saves arrive as bursts of watcher events; settle before rescanning once.
    yield* sources.rescan((file) => refresh(file).pipe(Effect.andThen(ctx.skill.reload())))
    // Subscribe before the first config read so an update in between still triggers a rescan.
    yield* ctx.event.subscribe({ types: ["config.updated"] }).pipe(
      Stream.runForEach(() =>
        refresh().pipe(Effect.flatMap((rescanned) => (rescanned ? ctx.skill.reload() : Effect.void))),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh()
    yield* registry.transform((editor) => {
      for (const skill of loaded.skills) editor.add(skill)
      for (const problem of loaded.problems) editor.problem(problem)
    })
  }),
})

/** Loads `.claude` and `.agents` skills through the same pipeline, filtered to the compatibility roots. */
export const CompatibilityPlugin = define({
  id: "opencode.config.compatibility",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const sources = yield* sourceWatches()
    const registry = yield* Skill.Service
    const skills: Skill.Info[] = []
    const problems: string[] = []
    const compatibility = () =>
      config.compatibility ? config.compatibility() : Effect.succeed({ claude: [], agents: [] })

    const refresh = Effect.fn("ConfigCompatibilityPlugin.refresh")(
      function* () {
        yield* sources.clear
        const roots = yield* compatibility()
        const directories = [...roots.claude, ...roots.agents].map((root) => path.join(root, "skills"))
        const loaded: Array<Skill.Info | string> = []
        for (const directory of directories) {
          const resolved = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined))
          if (!resolved) continue
          yield* sources.watch(resolved, "directory")
          const found = yield* SkillScan.scan(resolved)
          loaded.push(...found.problems)
          for (const filepath of found.files) loaded.push(yield* readSkill(resolved, filepath))
        }
        skills.splice(0, skills.length, ...loaded.filter((item) => typeof item !== "string"))
        problems.splice(0, problems.length, ...loaded.filter((item) => typeof item === "string"))
      },
      (effect) => sources.serialized(effect),
    )

    yield* sources.rescan(() => refresh().pipe(Effect.andThen(ctx.skill.reload())))
    yield* config.changes().pipe(
      Stream.filterEffect((update) =>
        Effect.map(compatibility(), (roots) => isCompatibilitySource(roots, update.path)),
      ),
      Stream.runForEach((update) => sources.publish(update.path)),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh()
    yield* registry.transform((editor) => {
      for (const skill of skills) editor.add(skill)
      for (const problem of problems) editor.problem(problem)
    })
  }),
})

const sourceDirectories = [".claude", ".agents"] as const

function isCompatibilitySource(
  roots: { readonly claude: readonly string[]; readonly agents: readonly string[] },
  file: string,
) {
  return (
    sourceDirectories.some((name) => path.basename(file) === name) ||
    [...roots.claude, ...roots.agents].some((root) => FSUtil.contains(root, file))
  )
}
