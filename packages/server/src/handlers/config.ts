import { Config } from "@opencode/core/config"
import { Installation } from "@opencode/core/diligence/installation"
import { SettingsFile } from "@opencode/core/diligence/settings-file"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { ShellSelect } from "@opencode/core/shell/select"
import { InvalidRequestError } from "@opencode/protocol/errors"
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
          if (!Array.isArray(files) || files.length === 0) return entries
          return entries.map((entry) =>
            entry.type === "directory" && entry.path === global.config
              ? new Directory({
                  ...entry,
                  experimental: { ...entry.experimental, instructions: files.map((file) => file.path) },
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
          return yield* config
            .update(ctx.payload)
            .pipe(
              Effect.catch((error) =>
                Installation.desktop
                  ? Effect.fail(new InvalidRequestError({ message: SettingsFile.reason(error), kind: "settings-file" }))
                  : Effect.die(error),
              ),
            )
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
