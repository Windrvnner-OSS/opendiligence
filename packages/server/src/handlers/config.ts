import { Config } from "@opencode/core/config"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { ShellSelect } from "@opencode/core/shell/select"
import { Skill } from "@opencode/core/skill"
import { Directory } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const ConfigHandler = HttpApiBuilder.group(Api, "server.config", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    return handlers
      .handle(
        "config.get",
        Effect.fnUntraced(function* () {
          const config = yield* Config.Service
          const discovery = yield* InstructionDiscovery.Service
          const files = yield* discovery.list()
          const entries = yield* config.entries()
          const skills = yield* Skill.Service
          const problems = yield* skills.problems()
          const instructions = Array.isArray(files) ? files.map((file) => file.path) : []
          if (instructions.length === 0 && problems.length === 0) return entries
          return entries.map((entry) =>
            entry.type === "directory" && entry.path === global.config
              ? new Directory({
                  ...entry,
                  experimental: {
                    ...entry.experimental,
                    ...(instructions.length ? { instructions } : {}),
                    ...(problems.length ? { problems: [...(entry.experimental?.problems ?? []), ...problems] } : {}),
                  },
                })
              : entry,
          )
        }),
      )
      .handle(
        "config.update",
        Effect.fnUntraced(function* (ctx) {
          const config = yield* Config.Service
          if (!config.update) return yield* Effect.die(new Error("Config updates are unavailable"))
          return yield* config.update(ctx.payload).pipe(Effect.orDie)
        }),
      )
      .handle(
        "config.shells",
        Effect.fnUntraced(function* () {
          const shell = yield* ShellSelect.Service
          if (!shell.list) return yield* Effect.die(new Error("Shell discovery is unavailable"))
          return yield* shell.list()
        }),
      )
  }),
)
