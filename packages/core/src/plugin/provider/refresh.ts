export * as ProviderRefresh from "./refresh.js"

import { Context, Duration, Effect, Equal, Fiber, FiberHandle, Layer, Scope, Semaphore, Stream } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Installation } from "../../diligence/installation.js"
import { SavedModels } from "../../diligence/saved-models.js"
import { Bus } from "../../bus.js"
import { Credential } from "../../credential.js"
import { Integration } from "@opencode/schema/integration"
import { IntegrationConnection } from "../../integration/connection.js"
import { SharedCache } from "../../shared-cache.js"

type Connection = Parameters<typeof IntegrationConnection.key>[0]

/** How a load asks `SharedCache.get` for its list. */
export type Options = { readonly interval?: Duration.Input; readonly force?: boolean }

/**
 * A provider config reload another part of the app can ask a plugin for, such as usage limits seeing a Go
 * subscription the cached Console config predates. A plugin registers it at activation; a caller never waits for one
 * to load.
 */
export interface Interface {
  /** Registers how to reload `integrationID`'s provider config, until the scope closes. */
  readonly register: (integrationID: string, refresh: Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>
  /** Runs the registered reload in the background, or does nothing while no plugin has registered one. */
  readonly request: (integrationID: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ProviderRefresh") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const refreshes = new Map<string, Effect.Effect<void>>()
    return Service.of({
      register: (integrationID, refresh) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            refreshes.set(integrationID, refresh)
          }),
          () =>
            Effect.sync(() => {
              if (refreshes.get(integrationID) === refresh) refreshes.delete(integrationID)
            }),
        ),
      // Forked: the caller answers its own request instead of waiting on a Console fetch it did not ask to complete.
      request: (integrationID) =>
        Effect.suspend(() => refreshes.get(integrationID) ?? Effect.void).pipe(Effect.forkIn(scope), Effect.asVoid),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [] })

// Installed Connect has one provider, selected after activation. Resolve its ID on
// demand so setup does not allocate one subscription and polling loop per catalog row.
type Selection = string | (() => string | undefined)
const selected = (id: Selection) => (typeof id === "string" ? id : id())

/** Runs `effect` each time the active credential of `integrationID` switches, until the scope closes. */
export const onSwitch = <E, R>(integrationID: Selection, effect: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    yield* bus.subscribe(Credential.Event.Switched).pipe(
      Stream.filter((event) => event.data.integrationID === selected(integrationID)),
      Stream.runForEach(() => effect),
      Effect.forkScoped({ startImmediately: true }),
    )
  })

/** While the login stays active, propagate model edits from Settings to all open Locations. */
export const onModelEdit = <R>(refresh: Effect.Effect<void, never, R>) =>
  Bus.Service.use((bus) =>
    bus.subscribe(Integration.Event.Updated).pipe(
      Stream.runForEach(() => refresh),
      Effect.forkScoped({ startImmediately: true }),
    ),
  )

/** How soon a list that failed to load for a reason that may pass is asked for again. */
const retry: Duration.Input = "1 minute"

/** Runs `reload` when `load` reports that the derived state changed. */
export const reloadIfChanged = <E, R>(load: Effect.Effect<boolean, E, R>, reload: Effect.Effect<void>) =>
  load.pipe(Effect.flatMap((changed) => (changed ? reload : Effect.void)))

/**
 * After an account switch, applies the account's list from the cache at once, however old, while a forced load runs
 * alongside and is applied when it finishes. With nothing cached the first step joins the forced load, so one request
 * serves both; after a failed load the forced load is the retry.
 */
export const switched = <A>(load: (options: Options) => Effect.Effect<A>, apply: (next: A) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const fresh = yield* load({ force: true }).pipe(Effect.forkChild({ startImmediately: true }))
    yield* load({ interval: Duration.infinity }).pipe(Effect.flatMap(apply))
    yield* Fiber.join(fresh).pipe(Effect.flatMap(apply))
  })

/**
 * Keeps a Location's copy of a provider's shared list current: loads in the background at startup, on an account
 * switch (see `switched`) and every `interval`, and reloads providers only when the value changed. `load` passes the
 * options it gets to `SharedCache.get`. A switch replaces a waiting load. A value loaded for a connection that is no
 * longer active is dropped.
 */
export const start = Effect.fnUntraced(function* <A>(input: {
  readonly integrationID: Selection
  readonly initial: A
  readonly interval?: Duration.Input
  readonly active: Effect.Effect<Connection>
  readonly load: (
    current: A,
    options: Options,
  ) => Effect.Effect<{
    readonly connection: Connection
    readonly value: A
    readonly poll?: boolean
    /** Present for the installed provider: why its list isn't current, or undefined when it is. */
    readonly failure?: SavedModels.Failure | undefined
  }>
  readonly reload: Effect.Effect<void>
  /** Whether a desktop switch only renewed the same account's login, so its value stays until the refresh answers. */
  readonly keep?: Effect.Effect<boolean>
}): Effect.fn.Return<{ readonly current: A; readonly refresh: Effect.Effect<void> }, never, Bus.Service | Scope.Scope> {
  const interval = input.interval ?? SharedCache.interval
  const bus = yield* Bus.Service
  const lock = Semaphore.makeUnsafe(1)
  const loading = yield* FiberHandle.make<void, never>()
  const polling = yield* FiberHandle.make<void, never>()
  const state = { current: input.initial, interval }
  const load = (options: Options) =>
    Effect.suspend(() => input.load(state.current, { interval: state.interval, ...options }))
  const apply = (next: {
    readonly connection: Connection
    readonly value: A
    readonly poll?: boolean
    readonly failure?: SavedModels.Failure | undefined
  }): Effect.Effect<void> =>
    lock
      .withPermit(
        Effect.gen(function* () {
          if (IntegrationConnection.key(next.connection) !== IntegrationConnection.key(yield* input.active)) return
          state.interval = next.failure?.retry ? retry : interval
          // Settings reads the reason with the integration.
          if ("failure" in next && SavedModels.report(next.failure))
            yield* bus.publish(Integration.Event.Updated, {}, { global: true })
          yield* (next.poll ?? next.connection !== undefined)
            ? FiberHandle.run(
                polling,
                Effect.suspend(() => Effect.sleep(state.interval)).pipe(
                  Effect.andThen(FiberHandle.run(loading, refresh, { onlyIfMissing: true })),
                  Effect.flatMap(Fiber.await),
                  Effect.forever,
                ),
                { onlyIfMissing: true },
              )
            : FiberHandle.clear(polling)
          if (Equal.equals(next.value, state.current)) return
          state.current = next.value
          yield* input.reload
        }),
      )
      .pipe(Effect.uninterruptible)
  const refresh = load({}).pipe(Effect.flatMap(apply))
  const onChange = Installation.desktop
    ? Effect.gen(function* () {
        if (state.current !== input.initial && !(input.keep && (yield* input.keep))) {
          state.current = input.initial
          yield* input.reload
        }
        // Desktop resets the login cache on sign-out or renewal. Activation can reuse
        // the list just checked by Connect, even when several Locations are open.
        yield* refresh
      })
    : switched(load, apply)
  yield* onSwitch(input.integrationID, FiberHandle.run(loading, onChange))
  const initial = yield* FiberHandle.run(loading, refresh, { onlyIfMissing: true }).pipe(Effect.forkScoped)
  // An installed session can resume on its saved model as soon as plugin activation finishes.
  if (Installation.desktop && Installation.current()?.connection?.providerID === selected(input.integrationID))
    yield* Fiber.join(initial).pipe(Effect.flatMap(Fiber.await))
  return {
    get current() {
      return state.current
    },
    refresh: FiberHandle.run(loading, refresh).pipe(Effect.asVoid),
  }
})
