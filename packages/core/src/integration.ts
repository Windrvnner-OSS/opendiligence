export * as Integration from "./integration.js"

import { App } from "./app.js"
import { Installation } from "./diligence/installation.js"
import { HttpClient } from "effect/http"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { EffectFlock } from "@opencode/util/effect-flock"
import { SharedCache } from "./shared-cache.js"
import { accountModels, accountModelsKey } from "./plugin/provider/account-model-discovery.js"
import { authenticate } from "./plugin/provider/cohere-north-auth.js"
import { chatTools, discover, northModelsKey, probe } from "./plugin/provider/cohere-north-discovery.js"
import { NorthTools } from "./diligence/north-tools.js"
import { ManualModels } from "./diligence/manual-models.js"
import { Renewal } from "./diligence/renewal.js"
import { KV } from "./kv.js"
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
import { Database } from "./database/database.js"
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
  /** An entered model ID. Without `ids` the check confirms it, with a test message where one is allowed. */
  model?: string,
  candidate?: Installation.Connection,
) => Effect.Effect<void, globalThis.Error>

// Checks a sign-in's account grants before setup locks, and an entered model ID against them, with no test message.
type GrantCheck = (credential: Credential.OAuth, model?: string) => Effect.Effect<void, globalThis.Error>

// The account a sign-in names, when OpenCode's provider code works out its address. Nothing for a typed address.
type AccountLookup = (
  provider: string,
  value: Credential.Value,
) => Effect.Effect<Installation.Account | undefined, globalThis.Error>

type Data = {
  checkSetup?: SetupCheck
  account?: AccountLookup
  checkGrant?: GrantCheck
  integrations: Map<ID, Entry>
  /** Integrations whose provider sends an identity's token instead of a credential of their own; see offered. */
  identities: Set<ID>
}

export type Editor = {
  checkSetup: (check: SetupCheck) => void
  checkGrant: (check: GrantCheck) => void
  account: (lookup: AccountLookup) => void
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
  /**
   * Waits for the desktop to replace a North token the deployment rejected, and returns the token to use now.
   * `background` only asks for the renewal. Returns nothing when this login can't renew itself or the sign-in failed.
   */
  readonly renew: (input: {
    readonly credentialID: Credential.ID
    readonly rejected: string
    readonly background?: boolean
  }) => Effect.Effect<string | undefined>
  readonly northTools: (web: boolean) => Effect.Effect<Effect.Success<ReturnType<typeof chatTools>>>
  readonly northIntegrations: Effect.Effect<boolean>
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
      /** Experimental: an exact model ID to confirm for the login and keep with it. */
      readonly model?: string
    }) => Effect.Effect<void, AuthorizationError>
    /** Experimental: confirms an exact model ID for the active login and keeps it with the login. */
    readonly addModel: (input: {
      readonly integrationID: ID
      readonly model: string
    }) => Effect.Effect<void, AuthorizationError>
    /** Experimental: forgets a model ID the user entered, leaving any listed model in place. */
    readonly removeModel: (input: { readonly integrationID: ID; readonly model: string }) => Effect.Effect<void>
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
  readonly oauth: {
    /** Starts a stateful OAuth attempt. */
    readonly connect: (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly answer?: Form.Answer
      readonly label?: string
      /** Experimental: an exact model ID to confirm for the sign-in and keep with it. */
      readonly model?: string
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
  model?: string
  scope: Scope.Closeable
  time: AttemptTime
}
type TerminalAttempt = {
  status: "complete" | "failed" | "expired"
  integrationID: ID
  message?: string
  entry?: ManualModels.Entry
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
    const app = yield* App.Service
    const http = yield* HttpClient.HttpClient
    const cache = yield* SharedCache.Service
    const kv = yield* KV.Service
    const database = yield* Database.Service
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
      initial: () => ({ integrations: new Map<ID, Entry>(), identities: new Set<ID>() }),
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
          checkGrant: (check) => {
            editor.checkGrant = check
          },
          checkSetup: (check) => {
            editor.checkSetup = check
          },
          account: (lookup) => {
            editor.account = lookup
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

    // The installation locks its AI provider. The sign-in to an MCP server that the user added (the ID that mcp/index.ts
    // gives it, or identity.ts for a company sign-in) is not part of that.
    const locked = (id: ID) => Installation.desktop && !/^(mcp_[0-9a-f]{16}$|identity:)/.test(id)

    const createCredential = Effect.fnUntraced(function* (
      input: Parameters<Credential.Interface["create"]>[0],
      northUserID?: string,
      model?: string,
      login = locked(input.integrationID) ? Installation.loginSignal() : undefined,
    ) {
      if (locked(input.integrationID)) {
        if (login?.aborted) return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
        const account = yield* authorize(
          state.get().account?.(input.integrationID, input.value) ?? Effect.succeed(undefined),
        )
        const connection = yield* authorize(
          Effect.try({
            try: () => Installation.prepare(input.integrationID, input.value, northUserID, account),
            catch: (cause) => cause,
          }),
        )
        const id = connection.credentialID
        // A signed-out installation still pins its provider, endpoint and credential ID.
        // Verify a rotated key there before committing it, even if the old key is gone.
        const publish = yield* verify(input.integrationID, input.value, connection, model)
        const value =
          input.value.type === "key"
            ? Credential.Key.make({
                type: "key",
                key: input.value.key,
                metadata: {
                  baseURL: connection.baseURL,
                  ...(connection.northPortal && { northPortal: connection.northPortal }),
                  ...connection.account,
                  ...(input.value.metadata?.authentication === "browser" && { authentication: "browser" }),
                },
              })
            : input.value.type === "external"
              ? Credential.External.make({ ...input.value, metadata: connection.account })
              : input.value
        // Keep the installation pin and its credential together. A later login or sign-out
        // can win while authentication and discovery are in flight.
        return yield* authorize(
          Effect.gen(function* () {
            if (login?.aborted) return yield* Effect.fail(new Error(Installation.restore))
            const prior = Installation.current()?.connection
            const previous = yield* credentials.get(id)
            const active = previous && (yield* credentials.list(input.integrationID)).at(-1)
            yield* Effect.tryPromise({ try: () => Installation.lock(connection), catch: (cause) => cause })
            if (!previous) {
              if (model !== undefined) yield* ManualModels.add(kv, model)
              yield* publish
              return yield* credentials.create({
                id,
                integrationID: input.integrationID,
                value,
                label: input.integrationID,
              })
            }
            yield* database.db
              .transaction(() =>
                Effect.gen(function* () {
                  yield* credentials.update(id, { value })
                  if (model !== undefined) yield* ManualModels.add(kv, model)
                }),
              )
              .pipe(
                // On storage failure restore only the previous locked identity. Never reopen setup.
                Effect.onError(() => (prior ? Effect.promise(() => Installation.lock(prior)) : Effect.void)),
              )
            // `prepare` accepts only the same North account, so a browser renewal lets running requests finish.
            if (!Installation.renewable(previous.value) || !Installation.renewable(value))
              Installation.resetLogin(
                connection.method === "key" && connection.providerID !== "cohere-north"
                  ? new Error("The API key was replaced while this request was running. Retry in this chat.")
                  : undefined,
              )
            yield* publish
            if (active?.id !== id) yield* credentials.activate(id)
            else
              yield* bus.publish(
                Credential.Event.Switched,
                { integrationID: input.integrationID, credentialID: id },
                { global: true },
              )
            Renewal.settle(true)
            return new Credential.Info({ ...previous, value })
          }).pipe(
            Effect.uninterruptible,
            flock.withLock("diligence-installation"),
            Effect.mapError((error) =>
              error instanceof Installation.KeyReplacementError ? error : new Error(Installation.restore),
            ),
          ),
        )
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

    // Connect and Settings always check the proposed login. Only discovery goes through
    // the shared cache, so a background refresh can never trigger a verification message.
    const verify = Effect.fnUntraced(function* (
      integrationID: ID,
      value: Credential.Value,
      saved: Installation.Connection,
      model?: string,
    ) {
      const login = Installation.loginSignal()
      const { checkSetup, checkGrant } = state.get()
      let publish = Effect.void
      let test: Effect.Effect<void, AuthorizationError> = Effect.void
      const current = Installation.current()?.connection
      const stored = current?.northAccount ? (yield* credentials.get(current.credentialID))?.value : undefined
      const replacing =
        value.type === "key" &&
        current &&
        (current.northAccount
          ? stored?.type !== "key" || stored.key !== value.key
          : !Installation.matches(integrationID, current.credentialID, value))
      let ids: ReadonlySet<string> | undefined
      if (value.type === "key" && !saved.account) {
        const north = integrationID === "cohere-north"
        const read = <A>(key: string, request: Effect.Effect<A, globalThis.Error, HttpClient.HttpClient>) => {
          const load = request.pipe(Effect.provideService(HttpClient.HttpClient, http))
          // Only publish a candidate login's list once activation has invalidated prior requests.
          if (!current || replacing || !model)
            return load.pipe(
              Effect.map((list) => {
                publish = cache.get({ key, force: true, load: Effect.succeed(list) }).pipe(Effect.asVoid)
                return list
              }),
            )
          return cache.get({ key, force: true, keep: () => false, load })
        }
        const result = north
          ? yield* read(
              northModelsKey(saved.baseURL, saved.credentialID, value.key),
              discover(saved.baseURL, value.key),
            ).pipe(Effect.result)
          : yield* read(
              accountModelsKey(integrationID, saved.credentialID, value.key),
              accountModels(integrationID, value.key, saved, app),
            ).pipe(Effect.result)
        if (login.aborted) return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
        const answer = result._tag === "Success" ? result.success : result.failure
        if (answer instanceof Error) {
          if (!checkSetup || ManualModels.unauthenticated(answer))
            return yield* new AuthorizationError({ cause: answer })
          if (!model && ((!north && replacing) || !(yield* ManualModels.list(kv)).length))
            return yield* new AuthorizationError({ cause: ManualModels.offer(answer, "test") })
        } else if (answer instanceof Set) ids = answer
        else if (!model && !answer.length && !(yield* ManualModels.list(kv)).length)
          return yield* new AuthorizationError({
            cause: ManualModels.offer(new Error("No North models available for this login."), "test"),
          })
        if (north && model && (!Array.isArray(answer) || !answer.some((m) => (m.modelID ?? m.id) === model)))
          test = authorize(
            probe(saved.baseURL, value.key, model).pipe(Effect.provideService(HttpClient.HttpClient, http)),
          )
      }
      if (current && !replacing && !model) return publish
      const chatgpt = value.type === "oauth" && integrationID === "openai"
      if (!checkSetup || (chatgpt && !checkGrant))
        return yield* new AuthorizationError({ cause: new Error("Connection setup is unavailable.") })
      if (chatgpt && checkGrant) yield* authorize(checkGrant(value, model))
      // A provider-listed saved ID can be the only available model outside the bundled
      // catalog. Never probe a saved ID automatically during replacement.
      const listed = replacing && ids && !model ? (yield* ManualModels.list(kv)).find((id) => ids.has(id)) : undefined
      yield* authorize(checkSetup(integrationID, value, ids, model ?? listed, saved))
      yield* test
      return publish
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
      if (entry ? locked(entry.ref.id) : Installation.desktop) {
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

    const project = (
      data: Data,
      entry: Entry,
      connections: IntegrationConnection.Info[],
      northIntegrations = false,
    ): Info => {
      // A shared sign-in's credentials are listed with the identity's name, so none listed means nobody signed in.
      const required = sharedSignIns(entry).find(
        (identity) =>
          identity.required !== undefined &&
          !connections.some(
            (connection) => connection.type === "credential" && connection.experimental?.identity === identity.name,
          ),
      )?.required
      const info = Info.make({
        id: entry.ref.id,
        name: entry.ref.name,
        ...(entry.ref.metadata === undefined ? {} : { metadata: entry.ref.metadata }),
        methods: offered(data, entry),
        connections: connections.map((connection) => {
          const status = statuses.get(statusKey(entry.ref.id, connection))
          return status ? { ...connection, status } : connection
        }),
        ...(required ? { experimental: { status: required } } : {}),
      })
      return locked(entry.ref.id) ? Installation.project(info, !!data.checkSetup, northIntegrations) : info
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

    // Whether an entered model ID can recover a failed sign-in.
    const recovery = (cause: Cause.Cause<unknown>) => {
      const error = Cause.squash(cause)
      return ManualModels.entry(error instanceof AuthorizationError ? error.cause : error)
    }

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
              entry: recovery(exit.cause),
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
            entry: recovery(persistence.cause),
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
          const created = yield* createCredential(
            {
              integrationID: shared ?? attempt.integrationID,
              label: attempt.label ?? implementation?.label?.(exit.value),
              value: exit.value,
            },
            undefined,
            attempt.model,
          )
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
      readonly model?: string
    }) {
      if (
        locked(input.integrationID) &&
        (!Installation.active() ||
          !Installation.permits("integration.connect", input.integrationID) ||
          Installation.current()?.connection?.method === "key" ||
          !Installation.oauthMethod(input.integrationID, input.methodID))
      )
        return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
      const method = state.get().integrations.get(input.integrationID)?.implementations.get(input.methodID)
      if (!method) {
        return yield* Effect.die(new Error(`OAuth method not found: ${input.integrationID}/${input.methodID}`))
      }
      const answer = input.answer ?? {}
      const invalid = answerError(method.method.form, answer)
      if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
      const model = input.model === undefined ? undefined : ManualModels.normalize(input.model)
      const granted = Installation.desktop && !!state.get().checkSetup && !!state.get().checkGrant
      if (input.model !== undefined && (!granted || model === undefined))
        return yield* new AuthorizationError({ cause: new Error(manualOnly(granted)) })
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
          model,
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

    const currentLogin = Effect.fnUntraced(function* (id: ID) {
      if (!state.get().checkSetup || Installation.active()?.connection?.providerID !== id) return
      const connection = yield* service.connection.active(id)
      if (connection?.type === "credential") return connection
    })

    const service: Interface = Service.of({
      transform: state.transform,
      reload: state.reload,
      revision: state.revision,
      get: Effect.fn("Integration.get")(function* (id) {
        const entry = state.get().integrations.get(id)
        if (locked(id) && !Installation.permits("integration.connect", id)) return undefined
        if (!entry) return undefined
        const saved = yield* savedFor(id, entry)
        return project(
          state.get(),
          entry,
          resolveConnections(entry, saved.own, saved.shared),
          yield* service.northIntegrations,
        )
      }),
      list: Effect.fn("Integration.list")(function* () {
        const saved = Map.groupBy(yield* credentials.all(), (credential) => credential.integrationID)
        const northIntegrations = yield* service.northIntegrations
        return sortedEntries()
          .filter((entry) => !locked(entry.ref.id) || Installation.permits("integration.connect", entry.ref.id))
          .map((entry) =>
            project(
              state.get(),
              entry,
              resolveConnections(
                entry,
                saved.get(entry.ref.id) ?? [],
                sharedSignIns(entry).map((identity) => ({ identity, saved: saved.get(identity.integrationID) ?? [] })),
              ),
              northIntegrations,
            ),
          )
      }),
      northIntegrations: NorthTools.additional(kv),
      northTools: Effect.fn("Integration.northTools")(function* (web) {
        const connection = yield* service.connection.active(ID.make("cohere-north"))
        if (connection?.type !== "credential") return { northTools: [], northDiscoveryFailed: true }
        const credential = yield* service.connection.resolve(connection).pipe(Effect.orElseSucceed(() => undefined))
        const base = Installation.northEndpoint(credential?.metadata?.baseURL)
        if (!base || credential?.type !== "key") return { northTools: [], northDiscoveryFailed: true }
        return yield* chatTools(base, connection.id, credential.key, kv, cache, http, web)
      }),
      renew: Effect.fn("Integration.renew")(function* (input) {
        const read = Effect.gen(function* () {
          const saved = yield* credentials.get(input.credentialID)
          if (saved?.value.type !== "key" || !Installation.renewable(saved.value)) return
          if (Installation.matches(saved.integrationID, saved.id, saved.value)) return saved.value.key
        })
        const key = yield* read
        // Another request already renewed the token this one was sent with.
        if (!key || key !== input.rejected) return key
        const renewal = Renewal.begin(key, input.background === true)
        if (renewal.started) {
          const announce = bus.publish(Integration.Event.Updated, {}, { global: true })
          // A renewal that ends without a new token leaves no other event, and the desktop would keep its sign-in
          // open. Detached, because the message or this Location can end before the renewal does.
          yield* Effect.promise(() => renewal.done).pipe(
            Effect.flatMap((renewed) => (renewed ? Effect.void : announce)),
            Effect.forkDetach({ startImmediately: true }),
          )
          yield* announce
        }
        if (input.background || !(yield* Effect.promise(() => renewal.done))) return
        return yield* read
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
            (locked(credential.integrationID) &&
              !Installation.matches(credential.integrationID, credential.id, credential.value))
          )
            return undefined
          if (credential.value.type !== "oauth") return credential.value
          const refresh = implementationFor(credential.integrationID, credential.value.methodID)?.refresh
          if (!refresh || !Credential.expiring(credential.value, yield* Clock.currentTimeMillis))
            return credential.value
          return yield* authorize(credentials.refresh(credential.id, { stale: Credential.expiring, refresh }))
        }),
        key: Effect.fn("Integration.connection.key")(function* (input) {
          const method = state
            .get()
            .integrations.get(input.integrationID)
            ?.methods.find((method) => method.type === "key")
          if (!method) return yield* Effect.die(new Error(`Key method not found: ${input.integrationID}`))
          const north = Installation.desktop && input.integrationID === "cohere-north"
          const entered = Installation.desktop && !!state.get().checkSetup
          const requested = input.model ?? Installation.askedModel(input.answer)
          const model = requested === undefined ? undefined : ManualModels.normalize(requested)
          if (requested !== undefined && (!entered || model === undefined))
            return yield* new AuthorizationError({ cause: new Error(manualOnly(entered)) })
          const defaultURL =
            Installation.desktop && !Installation.current()?.connection && Installation.defaultEndpoint(method)
          const answer: Form.Answer = north
            ? { authentication: "token", ...input.answer }
            : { ...(defaultURL && { baseURL: defaultURL }), ...input.answer }
          const form = Installation.methods(input.integrationID, [method])[0]
          if (form?.type !== "key") return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
          const invalid = answerError(form.form, answer, "Key")
          if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
          if (north) {
            const login = Installation.loginSignal()
            const addresses = yield* authorize(
              Effect.try({
                try: () => Installation.northBase(answer.baseURL, answer.apiURL, answer.authentication),
                catch: (cause) => cause,
              }),
            )
            // Connect's secret field is transient. Pass only the authenticated token
            // into the ordinary credential creation path, never the original answer.
            const { token, userID } = yield* authorize(
              authenticate(
                addresses.baseURL,
                input.key,
                typeof answer.email === "string" ? answer.email : undefined,
              ).pipe(Effect.provideService(HttpClient.HttpClient, http)),
            )
            yield* createCredential(
              {
                integrationID: input.integrationID,
                value: Credential.Key.make({
                  type: "key",
                  key: token,
                  metadata: { ...addresses, authentication: answer.authentication },
                }),
              },
              userID,
              model,
              login,
            )
            return
          }
          yield* createCredential(
            {
              integrationID: input.integrationID,
              label: input.label,
              value: Credential.Key.make({
                type: "key",
                key: input.key,
                ...(Object.keys(answer).length > 0 ? { metadata: answer } : {}),
              }),
            },
            undefined,
            model,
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
          const form = Installation.methods(input.integrationID, [method])[0]
          if (form?.type !== "external")
            return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
          const invalid = answerError(form.form, answer, "External")
          if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
          const requested = Installation.askedModel(answer)
          const model = requested === undefined ? undefined : ManualModels.normalize(requested)
          if (Installation.desktop && model === undefined)
            return yield* new AuthorizationError({ cause: new Error(manualOnly(true)) })
          yield* createCredential(
            {
              integrationID: input.integrationID,
              label: input.label,
              value: Credential.External.make({
                type: "external",
                methodID: method.id,
                ...(Object.keys(answer).length > 0 ? { metadata: answer } : {}),
              }),
            },
            undefined,
            model,
          )
        }),
        addModel: Effect.fn("Integration.connection.addModel")(function* (input) {
          const model = ManualModels.normalize(input.model)
          const saved = Installation.current()?.connection
          const login = Installation.loginSignal()
          const connection = yield* currentLogin(input.integrationID)
          if (!saved || !connection || !model)
            return yield* new AuthorizationError({ cause: new Error(manualOnly(!!connection)) })
          const value = yield* service.connection.resolve(connection)
          if (!value) return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
          yield* verify(input.integrationID, value, saved, model).pipe(
            Effect.tapError(() => bus.publish(Integration.Event.Updated, {}, { global: true })),
          )
          // A check can outlive its login. Keep the ID only for the login it checked.
          if (login.aborted || !(yield* currentLogin(input.integrationID)))
            return yield* new AuthorizationError({ cause: new Error(Installation.restore) })
          yield* ManualModels.add(kv, model)
          yield* bus.publish(Integration.Event.Updated, {}, { global: true })
        }),
        removeModel: Effect.fn("Integration.connection.removeModel")(function* (input) {
          if (!(yield* currentLogin(input.integrationID))) return
          const ids = yield* ManualModels.list(kv)
          if (!ids.includes(input.model)) return
          yield* ManualModels.save(
            kv,
            ids.filter((id) => id !== input.model),
          )
          yield* bus.publish(Integration.Event.Updated, {}, { global: true })
        }),
        activate: Effect.fn("Integration.connection.activate")((credentialID) => credentials.activate(credentialID)),
        remove: Effect.fn("Integration.connection.remove")(function* (credentialID) {
          const credential = yield* credentials.get(credentialID)
          const value = credential?.value
          const pinned = credential ? locked(credential.integrationID) : Installation.desktop
          if (pinned) {
            if (!credential) return
            yield* Effect.gen(function* () {
              if (!Installation.matches(credential.integrationID, credentialID, credential.value)) return
              yield* credentials.remove(credentialID)
              Installation.resetLogin()
              Renewal.settle(false)
            }).pipe(Effect.uninterruptible, flock.withLock("diligence-installation"), Effect.orDie)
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
          if (!pinned) yield* credentials.remove(credentialID)
        }),
        status: Effect.fn("Integration.connection.status")(function* (input) {
          const key = statusKey(input.integrationID, input.connection)
          if (Equal.equals(statuses.get(key), input.status)) return
          if (input.status) statuses.set(key, input.status)
          if (!input.status) statuses.delete(key)
          yield* bus.publish(Integration.Event.Updated, {})
        }),
      },
      oauth: {
        connect: connectOAuth,
        status: Effect.fn("Integration.oauth.status")(function* (input) {
          const attempt = (yield* SynchronizedRef.get(attempts)).get(input.attemptID)
          if (!attempt || attempt.integrationID !== input.integrationID) return yield* new AttemptNotFoundError(input)
          if (attempt.status === "failed") {
            return {
              status: attempt.status,
              message: attempt.message ?? "Authorization failed",
              time: attempt.time,
              ...(attempt.entry ? { experimental: { entry: attempt.entry } } : {}),
            }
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
        cancel: Effect.fn("Integration.oauth.cancel")((input) => {
          // Core starts North's renewal itself, and the desktop closes it like any other sign-in.
          if (input.integrationID === "cohere-north" && Renewal.cancel(input.attemptID)) return Effect.void
          return cancel(
            attempts,
            input,
            Effect.logInfo("integration oauth attempt closed", {
              integrationID: input.integrationID,
              attemptID: input.attemptID,
              reason: "cancelled",
            }),
          )
        }),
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
    return service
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
  deps: [
    App.node,
    Credential.node,
    Database.node,
    Bus.node,
    AppProcess.node,
    httpClient,
    EffectFlock.node,
    SharedCache.node,
    KV.node,
  ],
})

const manualOnly = (allowed: boolean) =>
  allowed ? "Enter a model ID." : "Model IDs can be entered only for the installed connection."
