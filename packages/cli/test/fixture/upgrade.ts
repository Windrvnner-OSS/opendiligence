import { NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { Command } from "effect/cli"
import { Commands } from "../../src/commands/commands"
import upgrade from "../../src/commands/handlers/upgrade"
import { Updater } from "../../src/services/updater"

export type UpgradeOptions = {
  readonly method?: string
  readonly latestError?: boolean
  readonly installError?: boolean
}

/** The real upgrade command over an updater that records what it is asked to do and installs nothing. */
export function runUpgrade(args: ReadonlyArray<string>, options: UpgradeOptions, record: (event: unknown) => void) {
  return Command.runWith(Commands.commands.upgrade.spec.pipe(Command.withHandler(upgrade)), { version: "test" })(
    args,
  ).pipe(
    Effect.provideService(Updater.Service, {
      run: () => Effect.die("Manual upgrades must not check for automatic updates"),
      check: () => Effect.die("Manual upgrades must not check for TUI updates"),
      apply: () => Effect.die("Manual upgrades must not apply TUI updates"),
      removal: () => undefined,
      managed: () => Effect.succeed(undefined),
      method: () =>
        Effect.sync(() => {
          record("method")
          return Updater.methods.find((method) => method === (options.method ?? "npm"))
        }),
      latest: (method) =>
        Effect.suspend(() => {
          record({ latest: method })
          return options.latestError ? Effect.fail(new Error("Update check failed")) : Effect.succeed("0.0.0-beta-new")
        }),
      upgrade: (method, version) =>
        Effect.suspend(() => {
          record({ method, version })
          return options.installError ? Effect.fail(new Error("Permission denied")) : Effect.void
        }),
    }),
    Effect.provide(NodeServices.layer),
  )
}

if (import.meta.main)
  await Effect.runPromise(
    runUpgrade(process.argv.slice(2), { installError: true }, (event) => console.log(`EVENT ${JSON.stringify(event)}`)),
  )
