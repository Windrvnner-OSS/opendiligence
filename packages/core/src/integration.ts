export * as Integration from "./integration.js"

import { Installation } from "./diligence/installation.js"
import { ManualModels } from "./diligence/manual-models.js"
import { HttpClient } from "effect/http"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { EffectFlock } from "@opencode/util/effect-flock"
import { SharedCache } from "./shared-cache.js"
import {
  accountModels,
  accountModelsKey,
  DiscoveryUnavailable,
} from "./plugin/provider/account-model-discovery.js"
import { authenticate } from "./plugin/provider/cohere-north-auth.js"
import { discover, northModelsKey } from "./plugin/provider/cohere-north-discovery.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Equal,
  Exit,
  Fiber,
  Layer,
  Queue,
  Schema,
  Scope,
  Stream,
  SynchronizedRef,
  Types,
} from "effect"
import { Integration } from "@opencode/schema/integration"
import { Credential } from "./credential.js"
import { State } from "./state.js"
import { Bus } from "./bus.js"
import { IntegrationConnection } from "./integration/connection.js"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { Form } from "./form.js"

export const ID = Integration.ID
export type ID = Integration.ID

export const MethodID = Integration.MethodID
export type MethodID = Integration.MethodID

export const AttemptID = Integration.AttemptID
export type AttemptID = typeof AttemptID.Type

export const OAuthMethod = Integration.OAuthMethod
export type OAuthMethod = Integration.OAuthMethod

export const CommandMethod = Integration.CommandMethod
export type CommandMethod = Integration.CommandMethod

export const KeyMethod = Integration.KeyMethod
export type KeyMethod = Integration.KeyMethod

export const ExternalMethod = Integration.ExternalMethod
export type ExternalMethod = Integration.ExternalMethod

export const EnvMethod = Integration.EnvMethod
export type EnvMethod = Integration.EnvMethod

export const Method = Integration.Method
export type Method = Integration.Method

export const Info = Integration.Info
export type Info = Integration.Info

export type OAuthAuthorization = {
  readonly url: string
  readonly instructions: string
  /** A note shown while the user signs in, such as terms that apply. */
  readonly notice?: string
  readonly expiresAt?: number
} & (
  | {
      readonly mode: "auto"
      readonly callback: Effect.Effect<Credential.OAuth, unknown>
      /** Hands `callback` the redirect URL a user pasted, for when the browser cannot reach this machine. */
      readonly submit?: (redirect: string) => Effect.Effect<void, unknown>
    }
  | {
      readonly mode: "code"
      readonly callback: (code: string) => Effect.Effect<Credential.OAuth, unknown>
    }
)

export interface OAuthImplementation {
  readonly integrationID: ID
  readonly method: OAuthMethod
  /**
   * A sign-in shared with other integrations, such as a company identity several providers use. Its credentials are
   * stored once under `integrationID` here, and every integration offering it lists them as its connections.
   */
  readonly identity?: {
    readonly integrationID: ID
    readonly name: string
    /** A problem with a saved sign-in, such as one the identity provider refused, shown on its connection. */
    readonly status?: (credential: Credential.Value) => IntegrationConnection.Status | undefined
    /** Reported on each integration that offers this sign-in while it has none, before the first and after a sign-out. */
    readonly required?: IntegrationConnection.Status
  }
  readonly authorize: (answer: Form.Answer) => Effect.Effect<OAuthAuthorization, unknown, Scope.Scope>
  readonly refresh?: (credential: Credential.OAuth) => Effect.Effect<Credential.OAuth, unknown>
  /** Signs the credential out remotely before it is removed; a failure is logged and removal continues. */
  readonly revoke?: (credential: Credential.OAuth) => Effect.Effect<void, unknown>
  readonly label?: (credential: Credential.OAuth) => string | undefined
}

export interface KeyImplementation {
  readonly integrationID: ID
  readonly method: KeyMethod
}

export interface ExternalImplementation {
  readonly integrationID: ID
  readonly method: ExternalMethod
}

export interface CommandImplementation {
  readonly integrationID: ID
  readonly method: CommandMethod
}

export interface EnvImplementation {
  readonly integrationID: ID
  readonly method: EnvMethod
}

export type Implementation =
  | OAuthImplementation
  | CommandImplementation
  | KeyImplementation
  | ExternalImplementation
  | EnvImplementation

export const Attempt = Integration.Attempt
export type Attempt = Integration.Attempt

export const AttemptStatus = Integration.AttemptStatus
export type AttemptStatus = typeof AttemptStatus.Type

export const CommandAttempt = Integration.CommandAttempt
export type CommandAttempt = Integration.CommandAttempt

export const CommandAttemptStatus = Integration.CommandAttemptStatus
export type CommandAttemptStatus = Integration.CommandAttemptStatus

export class CodeRequiredError extends Schema.TaggedError<CodeRequiredError>()("Integration.CodeRequired", {
  attemptID: AttemptID,
}) {}

export class AuthorizationError extends Schema.TaggedError<AuthorizationError>()("Integration.Authorization", {
  cause: Schema.Defect(),
}) {
  override get message() {
    const cause = this.cause
    if (cause instanceof Error && cause.message) return cause.message
    return "Authorization failed"
  }
}

export class AttemptNotFoundError extends Schema.TaggedError<AttemptNotFoundError>()("Integration.AttemptNotFound", {
  integrationID: ID,
  attemptID: AttemptID,
}) {}

export type Error = CodeRequiredError | AuthorizationError | AttemptNotFoundError

export { Event } from "@opencode/schema/integration"
export { DiscoveryUnavailable }

export const Ref = Integration.Ref
export type Ref = Integration.Ref

type Entry = {
  ref: Types.DeepMutable<Ref>
  methods: Method[]
  implementations: Map<MethodID, OAuthImplementation>
}

type SetupCheck = (
  provider: string,
  value: Credential.Value,
  ids?: ReadonlySet<string>,
) => Effect.Effect<void, globalThis.Error>

/**
 * Sends the one fixed test message for `modelID` on a proposed or saved connection, through the provider's own route.
 * It fails unless the model may be used there and answers with completed text. It never retries.
 */
type ModelTest = (
  connection: Installation.Connection,
  value: Credential.Key,
  modelID: string,
  /** The account list already offers the ID: only refuse one this connection cannot use, and send nothing. */
  listed?: boolean,
) => Effect.Effect<void, globalThis.Error>

/** `listed`: the account list already offers it. `verified`: tested, saved when Connect finishes. `saved`: tested and saved. */
export type ModelTestResult = { readonly status: "listed" | "verified" | "saved" }

type Listed =
  | { readonly models: Effect.Success<ReturnType<typeof discover>> }
  | { readonly ids: ReadonlySet<string> }
  | { readonly unavailable: DiscoveryUnavailable }

type Data = {
  checkSetup?: SetupCheck
  modelTests: Map<ID, ModelTest>
  integrations: Map<ID, Entry>
  /** Integrations whose provider sends an identity's token instead of a credential of their own; see offered. */
  identities: Set<ID>
}

export type Editor = {
  checkSetup: (check: SetupCheck) => void
  /** Registers how a desktop connection verifies one model ID typed by hand while its account list is unavailable. */
  testModel: (integrationID: ID, test: ModelTest) => void
  list: () => readonly Types.DeepMutable<Ref>[]
  get: (id: ID) => Types.DeepMutable<Ref> | undefined
  update: (id: ID, update: (integration: Types.DeepMutable<Ref>) => void) => void
  remove: (id: ID) => void
  /** Marks an integration whose provider sends an identity's token, so it offers only the identity's sign-in, if any. */
  identity: (id: ID) => void
  method: {
    list: (integrationID: ID) => readonly Method[]
    /** Adds or replaces a method; `first` puts a new one ahead of the integration's other methods. */
    update: (implementation: Implementation, options?: { readonly first?: boolean }) => void
    remove: (integrationID: ID, method: Method) => void
  }
}

export interface Interface extends State.Transformable<Editor> {
  /** Revision of integration definitions; credential values remain owned by Credential. */
  readonly revision: () => number
  /** Registers a scoped transform over the integration registry. */
  /** Returns one integration with its methods and current connections. */
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  /** Returns all integrations with their methods and current connections. */
  readonly list: () => Effect.Effect<Info[]>
  readonly connection: {
    /** Returns the active connection for one integration. */
    readonly active: (id: ID) => Effect.Effect<IntegrationConnection.Info | undefined>
    /** Resolves a connection into credential material or an external credential-source reference. */
    readonly resolve: (
      connection: IntegrationConnection.Info,
    ) => Effect.Effect<Credential.Value | undefined, AuthorizationError>
    /** Runs a key method and stores the resulting credential. */
    readonly key: (input: {
      /** Integration receiving the credential. */
      readonly integrationID: ID
      /** Secret entered by the user. */
      readonly key: string
      /** Values collected from the method's form fields. */
      readonly answer?: Form.Answer
      /** User-facing label for the stored credential. */
      readonly label?: string
      /** A model ID that `testModel` verified for this same login, saved when its account list is unavailable. */
      readonly model?: string
    }) => Effect.Effect<void, AuthorizationError>
    /** Runs an external method and stores a reference configured by its form answers. */
    readonly external: (input: {
      /** Integration receiving the credential. */
      readonly integrationID: ID
      /** External method that defines the form and credential source. */
      readonly methodID: MethodID
      /** Values collected from the method's form fields. */
      readonly answer?: Form.Answer
      /** User-facing label for the stored credential. */
      readonly label?: string
    }) => Effect.Effect<void, AuthorizationError>
    /** Selects a stored credential as the active integration connection. */
    readonly activate: (credentialID: Credential.ID) => Effect.Effect<void>
    /** Removes a stored credential connection. */
    readonly remove: (credentialID: Credential.ID) => Effect.Effect<void>
    /** Reports or clears a runtime problem with a connection; `get` and `list` project it onto the connection. */
    readonly status: (input: {
      readonly integrationID: ID
      readonly connection: IntegrationConnection.Info
      readonly status: IntegrationConnection.Status | undefined
    }) => Effect.Effect<void>
  }
  /**
   * Checks one exact model ID typed by hand for the installed desktop connection. A typed ID never grants access by
   * itself. With `key` this checks the login Connect is about to save; without, the saved one. A readable account
   * list decides alone. Only when the list is unavailable does this send one fixed test message, once, and only a
   * completed text reply passes.
   */
  readonly testModel: (input: {
    readonly integrationID: ID
    readonly modelID: string
    readonly key?: string
    readonly answer?: Form.Answer
  }) => Effect.Effect<ModelTestResult, AuthorizationError>
  /** Removes a model ID saved by hand. A row the account list offers stays. */
  readonly removeModel: (input: { readonly integrationID: ID; readonly modelID: string }) => Effect.Effect<void>
  /** Drops the model IDs saved by hand that a healthy account list does not offer. */
  readonly retainModels: (input: {
    readonly integrationID: ID
    readonly keep: (modelID: string) => boolean
  }) => Effect.Effect<void>
  readonly oauth: {
    /** Starts a stateful OAuth attempt. */
    readonly connect: (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly answer?: Form.Answer
      readonly label?: string
    }) => Effect.Effect<Attempt, AuthorizationError>
    /** Returns the current state of an OAuth attempt. */
    readonly status: (input: {
      readonly integrationID: ID
      readonly attemptID: AttemptID
    }) => Effect.Effect<AttemptStatus, AttemptNotFoundError>
    /** Completes the attempt and stores its credential. */
    readonly complete: (input: {
      readonly integrationID: ID
      readonly attemptID: AttemptID
      readonly code?: string
    }) => Effect.Effect<void, CodeRequiredError | AuthorizationError | AttemptNotFoundError>
    /** Cancels an attempt and releases its resources. */
    readonly cancel: (input: { readonly integrationID: ID; readonly attemptID: AttemptID }) => Effect.Effect<void>
  }
  readonly command: {
    readonly connect: (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly label?: string
    }) => Effect.Effect<CommandAttempt, AuthorizationError>
    readonly status: (input: {
      readonly integrationID: ID
      readonly attemptID: AttemptID
    }) => Effect.Effect<CommandAttemptStatus, AttemptNotFoundError>
    readonly cancel: (input: { readonly integrationID: ID; readonly attemptID: AttemptID }) => Effect.Effect<void>
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Integration") {}

const attemptLifetime = Duration.toMillis(Duration.minutes(10))
const terminalRetention = Duration.toMillis(Duration.minutes(1))
const scrubInterval = Duration.seconds(30)

type AttemptTime = { created: number; expires: number }
type PendingAttempt = {
  status: "pending"
  completing: boolean
  persisting: boolean
  authorization: OAuthAuthorization
  integrationID: ID
  methodID: MethodID
  label?: string
  scope: Scope.Closeable
  time: AttemptTime
}
type TerminalAttempt = {
  status: "complete" | "failed" | "expired"
  integrationID: ID
  message?: string
  removeAt: number
  time: AttemptTime
}
type AttemptEntry = PendingAttempt | TerminalAttempt

type PendingCommandAttempt = {
  status: "pending"
  integrationID: ID
  label?: string
  message?: string
  persisting: boolean
  scope: Scope.Closeable
  time: AttemptTime
}
type CommandAttemptEntry = PendingCommandAttempt | TerminalAttempt

type AttemptRef<Pending> = SynchronizedRef.SynchronizedRef<Map<AttemptID, Pending | TerminalAttempt>>

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const cache = yield* SharedCache.Service
    const credentials = yield* Credential.Service
    const flock = yield* EffectFlock.Service
    const bus = yield* Bus.Service
    const processes = yield* AppProcess.Service
    const scope = yield* Scope.Scope
    const attempts = SynchronizedRef.makeUnsafe(new Map<AttemptID, AttemptEntry>())
    const commandAttempts = SynchronizedRef.makeUnsafe(new Map<AttemptID, CommandAttemptEntry>())
    // Runtime-only: statuses describe the current process's view of a connection and are not persisted.
    const statuses = new Map<string, IntegrationConnection.Status>()
    const statusKey = (integrationID: ID, connection: IntegrationConnection.Info) =>
      `${integrationID}:${IntegrationConnection.key(connection)}`
    const state = State.create<Data, Editor>({
      name: "integration",
      initial: () => ({
        integrations: new Map<ID, Entry>(),
        identities: new Set<ID>(),
        modelTests: new Map<ID, ModelTest>(),
      }),
      editor: (editor) => {
        const ensure = (id: ID): Entry => {
          const current = editor.integrations.get(id) ?? {
            ref: { id, name: id },
            methods: [],
            implementations: new Map(),
          }
          if (!editor.integrations.has(id)) editor.integrations.set(id, current)
          return current
        }
        return {
          checkSetup: (check) => {
            editor.checkSetup = check
          },
          testModel: (integrationID, test) => {
            editor.modelTests.set(integrationID, test)
          },
          list: () => Array.from(editor.integrations.values(), (entry) => entry.ref),
          get: (id) => editor.integrations.get(id)?.ref,
          update: (id, update) => {
            const current = ensure(id)
            update(current.ref)
            current.ref.id = id
          },
          remove: (id) => editor.integrations.delete(id),
          identity: (id) => editor.identities.add(id),
          method: {
            list: (integrationID) => editor.integrations.get(integrationID)?.methods ?? [],
            update: (implementation, options) => {
              const current = ensure(implementation.integrationID)
              const index = current.methods.findIndex((method) => sameMethod(method, implementation.method))
              if (index === -1 && options?.first) current.methods.unshift(implementation.method)
              else if (index === -1) current.methods.push(implementation.method)
              else current.methods[index] = implementation.method
              if ("authorize" in implementation) {
                current.implementations.set(implementation.method.id, implementation)
              }
            },
            remove: (integrationID, method) => {
              const current = editor.integrations.get(integrationID)
              if (!current) return
              const index = current.methods.findIndex((candidate) => sameMethod(candidate, method))
              if (index !== -1) current.methods.splice(index, 1)
              if (method.type === "oauth") current.implementations.delete(method.id)
            },
          },
        }
      },
      notify: State.changes(
        (data) =>
          Array.from(data.integrations.values(), (entry) =>
            project(data, entry, resolveConnections(entry, [], [])),
          ).toSorted((a, b) => a.name.localeCompare(b.name)),
        () => bus.publish(Integration.Event.Updated, {}).pipe(Effect.asVoid),
      ),
    })

    const sorted = new WeakMap<Map<ID, Entry>, Entry[]>()
    const sortedEntries = () => {
      const integrations = state.get().integrations
      const cached = sorted.get(integrations)
      if (cached) return cached
      const entries = Array.from(integrations.values()).toSorted((a, b) => a.ref.name.localeCompare(b.ref.name))
      sorted.set(integrations, entries)
      return entries
    }

    const manual = ManualModels.pending
    const verification = (connection: Installation.Connection, modelID: string) =>
      JSON.stringify([
        connection.providerID,
        connection.baseURL,
        connection.providerID === "cohere-north" ? connection.northAccount : connection.identity,
        modelID,
      ])

    const modelsKey = (connection: Installation.Connection, key: string) =>
      connection.providerID === "cohere-north"
        ? northModelsKey(connection.baseURL, connection.credentialID, key)
        : accountModelsKey(connection.providerID, connection.credentialID, key)

    // What the account says it may use. An unreadable list is the one failure that is not an answer: it comes back
    // as `unavailable`, never as a grant, and every refusal still fails. `shared` reads the list the provider plugin
    // loads for a saved login: `cached` is its last answer, `fresh` asks again and leaves the answer there for it.
    const listModels = (
      connection: Installation.Connection,
      key: string,
      shared?: "cached" | "fresh",
    ): Effect.Effect<Listed, globalThis.Error> => {
      const load = <A>(list: Effect.Effect<A, globalThis.Error, HttpClient.HttpClient>) => {
        const direct = list.pipe(Effect.provideService(HttpClient.HttpClient, http))
        return shared
          ? cache.get({ key: modelsKey(connection, key), force: shared === "fresh", keep: () => false, load: direct })
          : direct
      }
      const listed =
        connection.providerID === "cohere-north"
          ? load(discover(connection.baseURL, key)).pipe(Effect.map((models): Listed => ({ models })))
          : load(accountModels(connection.providerID, key)).pipe(Effect.map((ids): Listed => ({ ids })))
      return listed.pipe(
        Effect.catch((error) =>
          error instanceof DiscoveryUnavailable ? Effect.succeed({ unavailable: error }) : Effect.fail(error),
        ),
      )
    }

    const createCredential = Effect.fnUntraced(function* (
      input: Parameters<Credential.Interface["create"]>[0],
      northUserID?: string,
      model?: string,
    ) {
      if (Installation.desktop) {
        const connection = yield* authorize(
          Effect.try({
            try: () => Installation.prepare(input.integrationID, input.value, northUserID),
            catch: (cause) => cause,
          }),
        )
        const id = connection.credentialID
        // Always validate over the network. Publish only a successful result for the
        // approved credential, after retiring any previous login's cached lists.
        let ids: ReadonlySet<string> | undefined
        let publish = Effect.void
        let saved: readonly string[] = []
        if (input.value.type === "key") {
          const key = input.value.key
          const remember = (key: string, value: unknown) =>
            cache.get({ key, force: true, load: Effect.succeed(value) }).pipe(Effect.asVoid)
          // IDs this same login saved by hand stay with it through a renewal.
          const kept = ManualModels.read((yield* credentials.get(id))?.value)
          const listed = yield* authorize(listModels(connection, key))
          if ("unavailable" in listed) {
            const check = state.get().checkSetup
            if (!check) return yield* new AuthorizationError({ cause: new Error("Connection setup is unavailable.") })
            // A policy refusal is never presented as an outage.
            yield* authorize(check(input.integrationID, input.value))
            const requested = model?.trim()
            if (requested && manual.verified !== verification(connection, requested))
              return yield* new AuthorizationError({
                cause: new Error("Test this model ID on this login before connecting."),
              })
            saved = requested ? [...kept, requested] : kept
            // Without an ID that was tested on this login, the outage still fails setup. The cause tells Connect
            // that entering one by hand is possible, and names where its test would go.
            if (!saved.length)
              return yield* new AuthorizationError({
                cause: new DiscoveryUnavailable(
                  `${listed.unavailable.message} The model list for ${state.get().integrations.get(input.integrationID)?.ref.name ?? input.integrationID} at ${connection.baseURL} is unavailable. You can enter a model ID manually.`,
                ),
              })
            if (input.integrationID !== "cohere-north") ids = new Set(saved)
          } else if ("models" in listed) {
            if (!listed.models.length)
              return yield* new AuthorizationError({ cause: new Error("No North models available for this login.") })
            saved = kept.filter((id) => listed.models.some((model) => model.id === id || model.modelID === id))
            publish = remember(northModelsKey(connection.baseURL, id, key), listed.models)
          } else {
            ids = listed.ids
            saved = kept.filter((id) => listed.ids.has(id))
            publish = remember(accountModelsKey(input.integrationID, id, key), ids)
          }
        }
        if (Installation.current()?.state === "setup") {
          const check = state.get().checkSetup
          if (!check) return yield* new AuthorizationError({ cause: new Error("Connection setup is unavailable.") })
          yield* authorize(check(input.integrationID, input.value, ids))
        }
        // Serialize the marker check and atomic rename across sidecars sharing this installation.
        yield* authorize(
          Effect.try(() => Installation.lock(connection)).pipe(
            flock.withLock("diligence-installation"),
            Effect.mapError(() => new Error(Installation.restore)),
          ),
        )
        const value =
          input.value.type === "key"
            ? ManualModels.write(
                Credential.Key.make({
                  type: "key",
                  key: input.value.key,
                  ...(input.integrationID === "cohere-north" ? { metadata: { baseURL: connection.baseURL } } : {}),
                }),
                saved,
              )
            : input.value
        manual.verified = undefined
        const previous = yield* credentials.get(id)
        if (previous) Installation.resetLogin()
        yield* publish
        if (previous) {
          const active = (yield* credentials.list(input.integrationID)).at(-1)
          yield* credentials.update(id, { value })
          if (active?.id !== id) yield* credentials.activate(id)
          else
            yield* bus.publish(
              Credential.Event.Switched,
              { integrationID: input.integrationID, credentialID: id },
              { global: true },
            )
          return new Credential.Info({ ...previous, value })
        }
        return yield* credentials.create({ id, integrationID: input.integrationID, value, label: input.integrationID })
      }
      if (input.label !== undefined) return yield* credentials.create(input)
      const name = state.get().integrations.get(input.integrationID)?.ref.name ?? input.integrationID
      const labels = new Set((yield* credentials.list(input.integrationID)).map((credential) => credential.label))
      const label =
        Array.from({ length: labels.size + 1 }, (_, index) => (index === 0 ? name : `${name} ${index + 1}`)).find(
          (candidate) => !labels.has(candidate),
        ) ?? name
      return yield* credentials.create({ ...input, label })
    })

    // The shared sign-ins an integration's methods offer; see OAuthImplementation.identity.
    const sharedSignIns = (entry: Entry | undefined) =>
      Array.from(entry?.implementations.values() ?? []).flatMap((implementation) =>
        implementation.identity ? [implementation.identity] : [],
      )

    // The method that made a credential: its own integration's, or the shared sign-in whose credentials live there.
    const implementationFor = (integrationID: ID, methodID: MethodID) =>
      state.get().integrations.get(integrationID)?.implementations.get(methodID) ??
      Array.from(state.get().integrations.values())
        .flatMap((entry) => Array.from(entry.implementations.values()))
        .find((implementation) => implementation.identity?.integrationID === integrationID)

    const savedFor = Effect.fnUntraced(function* (id: ID, entry: Entry | undefined) {
      const own = yield* credentials.list(id)
      const shared = yield* Effect.forEach(sharedSignIns(entry), (identity) =>
        credentials.list(identity.integrationID).pipe(Effect.map((saved) => ({ identity, saved }))),
      )
      return { own, shared }
    })

    // A shared sign-in's credentials come first: whoever uses it signs in through it.
    const resolveConnections = (
      entry: Entry | undefined,
      saved: readonly Credential.Info[],
      shared: ReadonlyArray<{
        readonly identity: NonNullable<OAuthImplementation["identity"]>
        readonly saved: readonly Credential.Info[]
      }>,
    ) => {
      const credential = (item: Credential.Info) => ({
        type: "credential" as const,
        id: item.id,
        label: item.label,
        method: item.value.type,
      })
      if (Installation.desktop) {
        const active = saved.at(-1)
        return active && Installation.matches(active.integrationID, active.id, active.value) ? [credential(active)] : []
      }
      const credentials = [
        ...shared.flatMap((group) =>
          group.saved
            .map((item) => {
              const status = group.identity.status?.(item.value)
              return {
                ...credential(item),
                ...(status ? { status } : {}),
                experimental: { identity: group.identity.name },
              }
            })
            .toReversed(),
        ),
        ...saved.map(credential).toReversed(),
      ]
      const env = (entry?.methods ?? [])
        .filter((method) => method.type === "env")
        .flatMap((method) => method.names.filter((name) => process.env[name]))
        .map((name) => ({ type: "env" as const, name }))
      return [...credentials, ...env]
    }

    // The IDs saved by hand on the installed login, for Settings. Nothing for a login the installation does not match.
    const savedManual = (saved: readonly Credential.Info[]) => {
      const active = saved.at(-1)
      if (!Installation.desktop || !active) return
      if (Installation.matches(active.integrationID, active.id, active.value)) return ManualModels.read(active.value)
    }

    const project = (
      data: Data,
      entry: Entry,
      connections: IntegrationConnection.Info[],
      manualModels?: readonly string[],
    ): Info => {
      // A shared sign-in's credentials are listed with the identity's name, so none listed means nobody signed in.
      const required = sharedSignIns(entry).find(
        (identity) =>
          identity.required !== undefined &&
          !connections.some(
            (connection) => connection.type === "credential" && connection.experimental?.identity === identity.name,
          ),
      )?.required
      return Installation.project(
        Info.make({
          id: entry.ref.id,
          name: entry.ref.name,
          ...(entry.ref.metadata === undefined ? {} : { metadata: entry.ref.metadata }),
          methods: offered(data, entry),
          connections: connections.map((connection) => {
            const status = statuses.get(statusKey(entry.ref.id, connection))
            return status ? { ...connection, status } : connection
          }),
          ...(required ? { experimental: { status: required } } : {}),
        }),
        manualModels,
      )
    }

    // An integration whose provider sends an identity's token offers only the identity's shared sign-in, or nothing for
    // a command identity, which needs none: whatever its other methods saved would go unused. Connections made with
    // them stay listed, so they can still be removed.
    const offered = (data: Data, entry: Entry) => {
      const shared = entry.methods.filter(
        (method) => method.type === "oauth" && entry.implementations.get(method.id)?.identity,
      )
      return shared.length || data.identities.has(entry.ref.id) ? shared : entry.methods
    }

    const authorize = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new AuthorizationError({ cause })))

    const close = (attemptScope: Scope.Closeable) =>
      Scope.close(attemptScope, Exit.void).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)

    const message = (cause: Cause.Cause<unknown>) => {
      const error = Cause.squash(cause)
      return error instanceof Error ? error.message : String(error)
    }

    // Claims a pending attempt for settlement. A failed exit records the failure and closes the attempt.
    const claim = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      attemptID: AttemptID,
      exit: Exit.Exit<unknown, unknown>,
    ) {
      const now = yield* Clock.currentTimeMillis
      const attempt = yield* SynchronizedRef.modify(ref, (current) => {
        const match = current.get(attemptID)
        if (!match || match.status !== "pending" || match.persisting) return [undefined, current]
        const next: Pending | TerminalAttempt = Exit.isSuccess(exit)
          ? { ...match, persisting: true }
          : {
              status: "failed",
              integrationID: match.integrationID,
              message: message(exit.cause),
              time: match.time,
              removeAt: now + terminalRetention,
            }
        return [match, new Map(current).set(attemptID, next)]
      })
      if (attempt && Exit.isFailure(exit)) yield* close(attempt.scope)
      return attempt
    })

    const record = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      attemptID: AttemptID,
      attempt: Pending,
      persistence: Exit.Exit<void, unknown>,
    ) {
      const settledAt = yield* Clock.currentTimeMillis
      const terminal: TerminalAttempt = Exit.isSuccess(persistence)
        ? {
            status: "complete",
            integrationID: attempt.integrationID,
            time: attempt.time,
            removeAt: settledAt + terminalRetention,
          }
        : {
            status: "failed",
            integrationID: attempt.integrationID,
            message: message(persistence.cause),
            time: attempt.time,
            removeAt: settledAt + terminalRetention,
          }
      yield* SynchronizedRef.update(ref, (current) => new Map(current).set(attemptID, terminal))
    })

    const settle = Effect.fnUntraced(function* (attemptID: AttemptID, exit: Exit.Exit<Credential.OAuth, unknown>) {
      const attempt = yield* claim(attempts, attemptID, exit)
      if (!attempt || Exit.isFailure(exit)) return
      yield* Effect.gen(function* () {
        const persistence = yield* Effect.gen(function* () {
          const implementation = state
            .get()
            .integrations.get(attempt.integrationID)
            ?.implementations.get(attempt.methodID)
          const shared = implementation?.identity?.integrationID
          // A shared sign-in has one account: signing in again replaces it.
          const previous = shared ? yield* credentials.list(shared) : []
          const created = yield* createCredential({
            integrationID: shared ?? attempt.integrationID,
            label: attempt.label ?? implementation?.label?.(exit.value),
            value: exit.value,
          })
          yield* Effect.forEach(
            previous.filter((credential) => credential.id !== created.id),
            (credential) => credentials.remove(credential.id),
            { discard: true },
          )
        }).pipe(Effect.exit)
        // Persisting attempts cannot be cancelled, expired, or claimed again.
        yield* record(attempts, attemptID, attempt, persistence)
        yield* persistence
      }).pipe(Effect.ensuring(close(attempt.scope)))
    }, Effect.uninterruptible)

    const settleCommand = Effect.fnUntraced(function* (attemptID: AttemptID, exit: Exit.Exit<string, unknown>) {
      const attempt = yield* claim(commandAttempts, attemptID, exit)
      if (!attempt || Exit.isFailure(exit)) return
      const persistence = yield* createCredential({
        integrationID: attempt.integrationID,
        label: attempt.label,
        value: Credential.Key.make({ type: "key", key: exit.value }),
      }).pipe(Effect.asVoid, Effect.exit)
      yield* record(commandAttempts, attemptID, attempt, persistence)
      yield* close(attempt.scope)
    }, Effect.uninterruptible)

    const scrub = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      expire: (attemptID: AttemptID, attempt: Pending) => Effect.Effect<void>,
    ) {
      const now = yield* Clock.currentTimeMillis
      const expired = yield* SynchronizedRef.modify(ref, (current) => {
        const next = new Map(current)
        const closed: [AttemptID, Pending][] = []
        for (const [id, attempt] of current) {
          if (attempt.status === "pending" && !attempt.persisting && attempt.time.expires <= now) {
            closed.push([id, attempt])
            next.set(id, {
              status: "expired",
              integrationID: attempt.integrationID,
              time: attempt.time,
              removeAt: now + terminalRetention,
            })
            continue
          }
          if (attempt.status !== "pending" && attempt.removeAt <= now) next.delete(id)
        }
        return [closed, next]
      })
      yield* Effect.forEach(expired, ([id, attempt]) => expire(id, attempt), { discard: true })
    })

    const cancel = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      input: { readonly integrationID: ID; readonly attemptID: AttemptID },
      before: Effect.Effect<void> = Effect.void,
    ) {
      const attempt = yield* SynchronizedRef.modify(ref, (current) => {
        const match = current.get(input.attemptID)
        if (!match || match.integrationID !== input.integrationID || match.status !== "pending" || match.persisting)
          return [undefined, current]
        const next = new Map(current)
        next.delete(input.attemptID)
        return [match, next]
      })
      if (!attempt) return
      yield* before
      yield* Scope.close(attempt.scope, Exit.void)
    })

    // Arm each scrubber timer only while its map has entries so idle Locations keep no timers pending.
    const startScrubber = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      expire: (attemptID: AttemptID, attempt: Pending) => Effect.Effect<void>,
    ) {
      const wake = yield* Queue.sliding<void>(1)
      yield* Effect.gen(function* () {
        while (true) {
          yield* Queue.clear(wake)
          if ((yield* SynchronizedRef.get(ref)).size === 0) {
            yield* Queue.take(wake)
            continue
          }
          yield* Effect.sleep(scrubInterval)
          yield* scrub(ref, expire)
        }
      }).pipe(Effect.forkIn(scope, { startImmediately: true }))
      return () => Queue.offerUnsafe(wake, undefined)
    })

    const wakeOAuth = yield* startScrubber(attempts, (attemptID, attempt) =>
      Effect.logInfo("integration oauth attempt closed", {
        integrationID: attempt.integrationID,
        attemptID,
        reason: "expired",
      }).pipe(Effect.andThen(close(attempt.scope))),
    )
    const wakeCommand = yield* startScrubber(commandAttempts, (_, attempt) => close(attempt.scope))

    const connectOAuth = Effect.fn("Integration.oauth.connect")(function* (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly answer?: Form.Answer
      readonly label?: string
    }) {
      if (
        Installation.desktop &&
        (!Installation.active() ||
          !Installation.permits("integration.connect", input.integrationID) ||
          Installation.current()?.connection?.method === "key" ||
          input.methodID !== "chatgpt-token-sharing")
      )
        return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
      const method = state.get().integrations.get(input.integrationID)?.implementations.get(input.methodID)
      if (!method) {
        return yield* Effect.die(new Error(`OAuth method not found: ${input.integrationID}/${input.methodID}`))
      }
      const answer = input.answer ?? {}
      const invalid = answerError(method.method.form, answer)
      if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
      const attemptScope = yield* Scope.fork(scope)
      const authorization = yield* authorize(method.authorize(answer)).pipe(
        Scope.provide(attemptScope),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(attemptScope, exit) : Effect.void)),
      )
      const id = AttemptID.create()
      const created = yield* Clock.currentTimeMillis
      const time = { created, expires: authorization.expiresAt ?? created + attemptLifetime }
      yield* SynchronizedRef.update(attempts, (current) =>
        new Map(current).set(id, {
          status: "pending",
          completing: authorization.mode === "auto",
          persisting: false,
          authorization,
          integrationID: input.integrationID,
          methodID: input.methodID,
          label: input.label,
          scope: attemptScope,
          time,
        }),
      )
      wakeOAuth()
      if (authorization.mode === "auto") {
        yield* authorization.callback.pipe(
          Effect.exit,
          Effect.flatMap((exit) => settle(id, exit)),
          Effect.forkIn(attemptScope, { startImmediately: true }),
        )
      }
      return new Attempt({
        attemptID: id,
        url: authorization.url,
        instructions: authorization.instructions,
        ...(authorization.notice ? { notice: authorization.notice } : {}),
        mode: authorization.mode,
        ...(authorization.mode === "auto" && authorization.submit ? { paste: true } : {}),
        time,
      })
    })

    const connectCommand = Effect.fn("Integration.command.connect")(function* (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly label?: string
    }) {
      const method = state
        .get()
        .integrations.get(input.integrationID)
        ?.methods.find((method) => method.type === "command" && method.id === input.methodID)
      if (!method || method.type !== "command" || !method.command[0]) {
        return yield* Effect.die(new Error(`Command method not found: ${input.integrationID}/${input.methodID}`))
      }

      const attemptScope = yield* Scope.fork(scope)
      const attemptID = AttemptID.create()
      const created = yield* Clock.currentTimeMillis
      const time = { created, expires: created + attemptLifetime }
      yield* SynchronizedRef.update(commandAttempts, (current) =>
        new Map(current).set(attemptID, {
          status: "pending",
          integrationID: input.integrationID,
          label: input.label,
          persisting: false,
          scope: attemptScope,
          time,
        }),
      )
      wakeCommand()

      yield* Effect.gen(function* () {
        const handle = yield* processes.spawn(
          ChildProcess.make(method.command[0], method.command.slice(1), {
            extendEnv: true,
            stdin: "ignore",
          }),
        )
        const stdout = yield* AppProcess.collectStream(handle.stdout, undefined).pipe(Effect.forkScoped)
        yield* handle.stderr.pipe(
          Stream.decodeText,
          Stream.tap((chunk) =>
            SynchronizedRef.update(commandAttempts, (current) => {
              const attempt = current.get(attemptID)
              if (!attempt || attempt.status !== "pending") return current
              const message = (attempt.message ?? "") + chunk
              return new Map(current).set(attemptID, { ...attempt, message })
            }),
          ),
          Stream.runDrain,
        )
        const exitCode = yield* handle.exitCode
        if (exitCode !== 0) {
          const attempt = (yield* SynchronizedRef.get(commandAttempts)).get(attemptID)
          return yield* Effect.fail(new Error(attempt?.message?.trim() || `Authentication command exited ${exitCode}`))
        }
        const credential = (yield* Fiber.join(stdout)).buffer.toString("utf8").trim()
        if (!credential) return yield* Effect.fail(new Error("Authentication command returned no credential"))
        return credential
      }).pipe(
        Scope.provide(attemptScope),
        Effect.exit,
        Effect.flatMap((exit) => settleCommand(attemptID, exit)),
        Effect.forkIn(attemptScope, { startImmediately: true }),
      )

      return CommandAttempt.make({ attemptID, time })
    })

    // Validates a key method's form and, for North, signs in. Connect and its model test read the same entry this way.
    const enteredKey = Effect.fnUntraced(function* (input: {
      readonly integrationID: ID
      readonly key: string
      readonly answer?: Form.Answer
    }) {
      const method = state
        .get()
        .integrations.get(input.integrationID)
        ?.methods.find((method) => method.type === "key")
      if (!method) return yield* Effect.die(new Error(`Key method not found: ${input.integrationID}`))
      const north = Installation.desktop && input.integrationID === "cohere-north"
      const answer: Form.Answer = north ? { authentication: "token", ...input.answer } : (input.answer ?? {})
      const form = Installation.methods(input.integrationID, [method])[0]
      if (form?.type !== "key") return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
      const invalid = answerError(form.form, answer, "Key")
      if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
      if (!north)
        return {
          userID: undefined,
          value: Credential.Key.make({
            type: "key",
            key: input.key,
            ...(Object.keys(answer).length > 0 ? { metadata: answer } : {}),
          }),
        }
      const baseURL = yield* authorize(
        Effect.try({ try: () => Installation.northBase(answer.baseURL), catch: (cause) => cause }),
      )
      // Connect's secret field is transient. Pass only the authenticated token
      // into the ordinary credential creation path, never the original answer.
      const { token, userID } = yield* authorize(
        authenticate(baseURL, input.key, typeof answer.email === "string" ? answer.email : undefined).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        ),
      )
      return { userID, value: Credential.Key.make({ type: "key", key: token, metadata: { baseURL } }) }
    })

    // The installed login as stored, or nothing when it is signed out or no longer the one the installation pinned.
    const installedCredential = Effect.fnUntraced(function* (integrationID: ID) {
      const connection = Installation.active()?.connection
      if (connection?.providerID !== integrationID) return
      const credential = yield* credentials.get(connection.credentialID)
      if (!credential || !Installation.matches(credential.integrationID, credential.id, credential.value)) return
      return { connection, credential }
    })

    // Providers and clients follow a login through this event: its saved IDs or its account list changed in place.
    const changed = (credential: Credential.Info) =>
      bus.publish(
        Credential.Event.Updated,
        { integrationID: credential.integrationID, credentialID: credential.id },
        { global: true },
      )

    const saveManual = Effect.fnUntraced(function* (credential: Credential.Info, ids: readonly string[]) {
      if (credential.value.type !== "key") return
      yield* credentials.update(credential.id, { value: ManualModels.write(credential.value, ids) })
      yield* changed(credential)
    })

    const testModel = Effect.fn("Integration.testModel")(function* (input: {
      readonly integrationID: ID
      readonly modelID: string
      readonly key?: string
      readonly answer?: Form.Answer
    }) {
      const refuse = (message: string) => new AuthorizationError({ cause: new Error(message) })
      const modelID = input.modelID.trim()
      if (!Installation.desktop) return yield* refuse("Model IDs can be added only to an installed connection.")
      if (!modelID) return yield* refuse("Enter a model ID.")
      const login = Installation.loginSignal()
      const installed = input.key === undefined ? yield* installedCredential(input.integrationID) : undefined
      if (input.key === undefined && !installed) return yield* refuse(Installation.restore)
      // A sign-in is granted its models by its account list alone. No test and no API key stands in for that list.
      if (installed && installed.credential.value.type !== "key")
        return yield* refuse(
          "This sign-in uses only the models on its account list. A model that is missing can be used once the account list recovers.",
        )
      const entered =
        input.key === undefined
          ? undefined
          : yield* enteredKey({ integrationID: input.integrationID, key: input.key, answer: input.answer })
      const value = entered?.value ?? installed?.credential.value
      if (value?.type !== "key") return yield* refuse(Installation.restore)
      const connection =
        installed?.connection ??
        (yield* authorize(
          Effect.try({
            try: () => Installation.prepare(input.integrationID, value, entered?.userID),
            catch: (cause) => cause,
          }),
        ))
      // Settings reads the list the provider last loaded for this login, so the picker and this answer agree.
      // Connect has nothing stored yet and asks the provider directly, as setup does.
      const cached = yield* authorize(listModels(connection, value.key, installed && "cached"))
      const saved = installed !== undefined && ManualModels.read(value).includes(modelID)
      // That answer can be minutes old. Before anything is charged the account is asked once more, and when it
      // answers the provider reloads, so the picker shows what this reply is based on.
      const listed =
        installed && !saved && "unavailable" in cached
          ? yield* authorize(
              listModels(connection, value.key, "fresh").pipe(
                Effect.tap((fresh) => ("unavailable" in fresh ? Effect.void : changed(installed.credential))),
                Effect.tapError(() => changed(installed.credential)),
              ),
            )
          : cached
      const check = state.get().checkSetup
      const test = state.get().modelTests.get(input.integrationID)
      if (!check || !test) return yield* refuse("Connection setup is unavailable.")
      yield* authorize(check(input.integrationID, value))
      if (!("unavailable" in listed)) {
        // A readable list is the account's answer. It is reused as it is and nothing is sent.
        const offered =
          "models" in listed
            ? listed.models.some((model) => model.id === modelID || model.modelID === modelID)
            : listed.ids.has(modelID)
        if (!offered) return yield* refuse("This connection's model list does not include that model ID.")
        // A list of bare IDs can name one this app has no chat route for, which the picker never shows.
        if ("ids" in listed) yield* authorize(test(connection, value, modelID, true))
        return { status: "listed" as const }
      }
      if (saved) return { status: "saved" as const }
      if (manual.testing) return yield* refuse("A model test is already running. Wait for it to finish.")
      manual.testing = true
      manual.verified = undefined
      yield* authorize(test(connection, value, modelID)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            manual.testing = false
          }),
        ),
      )
      // A reply that outlived its login or its installation grants nothing.
      if (login.aborted || !Installation.active()) return yield* refuse(Installation.restore)
      if (!installed) {
        manual.verified = verification(connection, modelID)
        return { status: "verified" as const }
      }
      const current = yield* installedCredential(input.integrationID)
      if (!current || current.credential.id !== installed.credential.id) return yield* refuse(Installation.restore)
      yield* saveManual(current.credential, [...ManualModels.read(current.credential.value), modelID])
      return { status: "saved" as const }
    })

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      revision: state.revision,
      get: Effect.fn("Integration.get")(function* (id) {
        const entry = state.get().integrations.get(id)
        if (!Installation.permits("integration.connect", id)) return undefined
        if (!entry) return undefined
        const saved = yield* savedFor(id, entry)
        return project(
          state.get(),
          entry,
          resolveConnections(entry, saved.own, saved.shared),
          savedManual(saved.own),
        )
      }),
      list: Effect.fn("Integration.list")(function* () {
        const saved = Map.groupBy(yield* credentials.all(), (credential) => credential.integrationID)
        return sortedEntries()
          .filter((entry) => Installation.permits("integration.connect", entry.ref.id))
          .map((entry) =>
            project(
              state.get(),
              entry,
              resolveConnections(
                entry,
                saved.get(entry.ref.id) ?? [],
                sharedSignIns(entry).map((identity) => ({ identity, saved: saved.get(identity.integrationID) ?? [] })),
              ),
              savedManual(saved.get(entry.ref.id) ?? []),
            ),
          )
      }),
      connection: {
        active: Effect.fn("Integration.connection.active")(function* (id) {
          const entry = state.get().integrations.get(id)
          const saved = yield* savedFor(id, entry)
          return resolveConnections(entry, saved.own, saved.shared)[0]
        }),
        resolve: Effect.fn("Integration.connection.resolve")(function* (connection) {
          if (Installation.desktop && (connection.type !== "credential" || !Installation.active())) return undefined
          if (connection.type === "env") {
            const key = process.env[connection.name]
            return key ? Credential.Key.make({ type: "key", key }) : undefined
          }
          const credential = yield* credentials.get(connection.id)
          if (
            !credential ||
            (Installation.desktop && !Installation.matches(credential.integrationID, credential.id, credential.value))
          )
            return undefined
          if (credential.value.type !== "oauth") return credential.value
          const refresh = implementationFor(credential.integrationID, credential.value.methodID)?.refresh
          if (!refresh || !Credential.expiring(credential.value, yield* Clock.currentTimeMillis))
            return credential.value
          return yield* authorize(credentials.refresh(credential.id, { stale: Credential.expiring, refresh }))
        }),
        key: Effect.fn("Integration.connection.key")(function* (input) {
          const entered = yield* enteredKey(input)
          yield* createCredential(
            {
              integrationID: input.integrationID,
              ...(entered.userID === undefined ? { label: input.label } : {}),
              value: entered.value,
            },
            entered.userID,
            input.model,
          )
        }),
        external: Effect.fn("Integration.connection.external")(function* (input) {
          const method = state
            .get()
            .integrations.get(input.integrationID)
            ?.methods.find((method) => method.type === "external" && method.id === input.methodID)
          if (method?.type !== "external")
            return yield* new AuthorizationError({ cause: new Error(`External method not found: ${input.methodID}`) })
          const answer = input.answer ?? {}
          const invalid = answerError(method.form, answer, "External")
          if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
          yield* createCredential({
            integrationID: input.integrationID,
            label: input.label,
            value: Credential.External.make({
              type: "external",
              methodID: method.id,
              ...(Object.keys(answer).length > 0 ? { metadata: answer } : {}),
            }),
          })
        }),
        activate: Effect.fn("Integration.connection.activate")((credentialID) => credentials.activate(credentialID)),
        remove: Effect.fn("Integration.connection.remove")(function* (credentialID) {
          const credential = yield* credentials.get(credentialID)
          const value = credential?.value
          if (Installation.desktop) {
            if (!credential || !Installation.matches(credential.integrationID, credentialID, credential.value)) return
            yield* credentials.remove(credentialID)
            Installation.resetLogin()
            manual.verified = undefined
          }
          const revoke =
            credential && value?.type === "oauth"
              ? implementationFor(credential.integrationID, value.methodID)?.revoke
              : undefined
          if (credential && value?.type === "oauth" && revoke)
            yield* revoke(value).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("remote sign-out was not confirmed; removing the local credential", {
                  integrationID: credential.integrationID,
                  cause,
                }),
              ),
            )
          if (!Installation.desktop) yield* credentials.remove(credentialID)
        }),
        status: Effect.fn("Integration.connection.status")(function* (input) {
          const key = statusKey(input.integrationID, input.connection)
          if (Equal.equals(statuses.get(key), input.status)) return
          if (input.status) statuses.set(key, input.status)
          if (!input.status) statuses.delete(key)
          yield* bus.publish(Integration.Event.Updated, {})
        }),
      },
      testModel,
      removeModel: Effect.fn("Integration.removeModel")(function* (input) {
        const installed = yield* installedCredential(input.integrationID)
        const ids = ManualModels.read(installed?.credential.value)
        if (installed && ids.includes(input.modelID))
          yield* saveManual(
            installed.credential,
            ids.filter((id) => id !== input.modelID),
          )
      }),
      retainModels: Effect.fn("Integration.retainModels")(function* (input) {
        const installed = yield* installedCredential(input.integrationID)
        const ids = ManualModels.read(installed?.credential.value)
        if (installed && !ids.every(input.keep)) yield* saveManual(installed.credential, ids.filter(input.keep))
      }),
      oauth: {
        connect: connectOAuth,
        status: Effect.fn("Integration.oauth.status")(function* (input) {
          const attempt = (yield* SynchronizedRef.get(attempts)).get(input.attemptID)
          if (!attempt || attempt.integrationID !== input.integrationID) return yield* new AttemptNotFoundError(input)
          if (attempt.status === "failed") {
            return { status: attempt.status, message: attempt.message ?? "Authorization failed", time: attempt.time }
          }
          return { status: attempt.status, time: attempt.time }
        }),
        complete: Effect.fn("Integration.oauth.complete")(function* (input) {
          const attempt = yield* SynchronizedRef.modify(attempts, (current) => {
            const match = current.get(input.attemptID)
            if (!match || match.integrationID !== input.integrationID) return [undefined, current]
            if (match.status !== "pending" || match.completing) return [match, current]
            if (match.authorization.mode === "code" && input.code === undefined) return [match, current]
            return [match, new Map(current).set(input.attemptID, { ...match, completing: true })]
          })
          if (!attempt) return yield* new AttemptNotFoundError(input)
          if (attempt.status !== "pending") return
          // The attempt still settles through its callback; clients keep polling status for the result.
          if (attempt.authorization.mode === "auto" && attempt.authorization.submit && input.code !== undefined)
            return yield* authorize(attempt.authorization.submit(input.code))
          if (attempt.authorization.mode === "code" && input.code === undefined) {
            return yield* new CodeRequiredError({ attemptID: input.attemptID })
          }
          if (attempt.completing)
            return yield* Effect.die(new Error(`OAuth attempt already completing: ${input.attemptID}`))
          const callback =
            attempt.authorization.mode === "auto"
              ? attempt.authorization.callback
              : attempt.authorization.callback(input.code as string)
          const exit = yield* authorize(callback).pipe(Effect.exit)
          yield* settle(input.attemptID, exit)
          if (Exit.isFailure(exit)) return yield* exit
        }),
        cancel: Effect.fn("Integration.oauth.cancel")((input) =>
          cancel(
            attempts,
            input,
            Effect.logInfo("integration oauth attempt closed", {
              integrationID: input.integrationID,
              attemptID: input.attemptID,
              reason: "cancelled",
            }),
          ),
        ),
      },
      command: {
        connect: connectCommand,
        status: Effect.fn("Integration.command.status")(function* (input) {
          const attempt = (yield* SynchronizedRef.get(commandAttempts)).get(input.attemptID)
          if (!attempt || attempt.integrationID !== input.integrationID) return yield* new AttemptNotFoundError(input)
          if (attempt.status === "pending") {
            return {
              status: attempt.status,
              ...(attempt.message ? { message: attempt.message } : {}),
              time: attempt.time,
            }
          }
          if (attempt.status === "failed") {
            return { status: attempt.status, message: attempt.message ?? "Authentication failed", time: attempt.time }
          }
          return { status: attempt.status, time: attempt.time }
        }),
        cancel: Effect.fn("Integration.command.cancel")((input) => cancel(commandAttempts, input)),
      },
    })
  }),
)

const sameMethod = (a: Method, b: Method) => a.type === b.type && (!("id" in a) || !("id" in b) || a.id === b.id)

// Methods without a form reject answers when named; OAuth ignores answers it has no form for.
const answerError = (form: ReadonlyArray<Form.Field> | undefined, answer: Form.Answer, method?: string) => {
  if (form) return Form.validateFields(form) ?? Form.validateAnswer(form, answer)
  if (method && Object.keys(answer).length > 0) return `${method} method does not accept a form answer`
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Credential.node, Bus.node, AppProcess.node, httpClient, EffectFlock.node, SharedCache.node],
})
