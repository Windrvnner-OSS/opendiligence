export * as ServerProcess from "./process"

import { NodeHttpServer } from "@effect/platform-node"
import { BrowserTunnelGateway } from "@opencode/core/experimental/browser-tunnel"
import { Installation } from "@opencode/core/diligence/installation"
import { ProxyLogin } from "@opencode/core/diligence/proxy-login"
import { Integration } from "@opencode/core/integration"
import { Bus } from "@opencode/core/bus"
import { Automation } from "@opencode/core/automation"
import { SessionSearchBuild } from "@opencode/core/session/search-build"
import { InstallationEvent } from "@opencode/schema/installation-event"
import { hasPtyConnectTicketURL } from "@opencode/protocol/groups/pty"
import { hasPersistentPtyConnectTicketURL } from "@opencode/protocol/groups/persistent-pty"
import { hasBrowserTunnelUpgrade } from "@opencode/protocol/groups/experimental/browser-tunnel"
import { hasMcpClientTicketURL } from "@opencode/protocol/groups/mcp"
import { hasMachineFileTicketURL, isMachineLinkUpgrade } from "@opencode/protocol/groups/machine"
import { isPairingConnectURL } from "@opencode/protocol/groups/server"
import { Global } from "@opencode/util/global"
import { Cause, Context, Effect, Exit, Latch, Layer, Option, Ref, Scope } from "effect"
import { HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse, UrlParams } from "effect/http"
import { NetAddress } from "effect/net"
import { createServer } from "node:http"
import { ServerAuth } from "./auth"
import { isAllowedCorsOrigin } from "./cors"
import { machinesEnabled } from "./handlers/machine"
import { authorizedRequest, unauthorizedResponse } from "./middleware/authorization"
import { REDACTED_URL_PARAMS, withoutParentSpan } from "./request-tracing"
import { RemoteAccess } from "./remote-access"
import { RequestSite } from "./request-site"
import { installRestartContinuity } from "./restart-continuity"
import { createRoutes } from "./routes"
import { ServerInfo } from "./server-info"
import { Status } from "./service-status"
import type { ServerOptions } from "./options"

export interface Lifecycle<E = never, R = never> {
  readonly onListen: (
    address: NetAddress.SocketAddress,
    shutdown: Effect.Effect<void>,
  ) => Effect.Effect<Effect.Effect<void>, E, R>
}

type App = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  HttpServerRequest.HttpServerRequest | Scope.Scope
>

export type Transform = (app: App) => App

const errorResponseLogger = HttpMiddleware.make((app) =>
  HttpMiddleware.logger(
    Effect.tap(app, (response) =>
      response.status < 400 ? HttpMiddleware.withLoggerDisabled(Effect.void) : Effect.void,
    ),
  ),
)

export const start = Effect.fn("ServerProcess.start")(function* <E, R>(
  options: ServerOptions,
  lifecycle?: Lifecycle<E, R>,
  transform?: Transform,
  remoteURLs?: () => ReadonlyArray<string>,
) {
  if (
    Installation.desktop &&
    (!(yield* Effect.promise(Installation.verified)) || options.hostname !== "127.0.0.1" || options.simulation)
  )
    return yield* Effect.fail(new Error(Installation.restore))
  const password = options.password
  if (!password) return yield* Effect.fail(new Error("Missing server password"))
  const hostname = options.hostname ?? "127.0.0.1"
  const port = Option.fromNullishOr(options.port)
  const shutdown = yield* Latch.make()
  const status = yield* Status.make()
  const bound = yield* listen({ hostname, port })
  const localURLs = () => {
    const address = bound.server.address()
    if (address === null || typeof address === "string") return []
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address
    return ServerInfo.connectionURLs(`http://${host}:${address.port}`, hostname)
  }
  const urls = () => [...localURLs(), ...(remoteURLs?.() ?? [])]
  const application = yield* Ref.make(Option.none<App>())
  // Off until the routes are up, which is when the flag can be read.
  const machinesFlag = yield* Ref.make(Effect.succeed(false))
  const app = dispatch(
    password,
    status,
    application,
    machinesFlag,
    options.app?.version ?? "unknown",
    urls,
    Global.Path.tmp,
  )
  // Request fibers may continue inbound trace context, but must not inherit the server startup parent.
  yield* bound.http
    .serve(
      (transform ? transform(app) : app).pipe(
        RequestSite.middleware(options),
        HttpMiddleware.compression(),
        HttpMiddleware.cors({ allowedOrigins: (origin) => isAllowedCorsOrigin(origin, options), maxAge: 86_400 }),
      ),
      errorResponseLogger,
    )
    .pipe(
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.provideService(UrlParams.CurrentRedactedNames, REDACTED_URL_PARAMS),
      withoutParentSpan,
    )
  if (lifecycle)
    yield* lifecycle.onListen(bound.http.address, shutdown.open.pipe(Effect.asVoid)).pipe(
      Effect.flatMap((cleanup) =>
        Effect.addFinalizer(() => Scope.close(bound.scope, Exit.void).pipe(Effect.andThen(cleanup))),
      ),
      Effect.uninterruptible,
    )

  const parentScope = yield* Scope.Scope
  const applicationScope = yield* Scope.fork(parentScope)
  yield* Effect.addFinalizer(() =>
    status.beginStopping.pipe(
      Effect.andThen(Ref.set(application, Option.none())),
      Effect.andThen(Effect.sync(() => bound.server.closeAllConnections())),
    ),
  )

  // Built without the startup span: route handlers and background fibers capture this context, and would
  // otherwise nest every request and session turn for the life of the process under one trace.
  const boot = Effect.gen(function* () {
    const context = yield* Layer.buildWithScope(
      createRoutes(
        {
          ...options,
          password,
        },
        urls,
      ).pipe(Layer.provideMerge(NodeHttpServer.layerHttpServices)),
      applicationScope,
    )
    if (lifecycle) {
      yield* installRestartContinuity(context).pipe(Effect.provideService(Scope.Scope, applicationScope))
    }
    // Automations run from any server process (`service`, `opencode serve`, or `--standalone`); the table holds all their state.
    yield* Effect.forkIn(Context.get(context, Automation.Service).run, applicationScope)
    // Likewise the one-time session search build, once a location has sqlite_fts on.
    yield* Effect.forkIn(Context.get(context, SessionSearchBuild.Service).run, applicationScope)
    const boundAddress = bound.server.address()
    if (boundAddress && typeof boundAddress !== "string") {
      const gateway = Context.get(context, BrowserTunnelGateway.Service)
      yield* gateway.addReservedLocalPort(boundAddress.port)
      yield* Scope.addFinalizer(applicationScope, gateway.removeReservedLocalPort(boundAddress.port))
    }
    yield* Ref.set(machinesFlag, yield* machinesEnabled.pipe(Effect.provide(context)))
    yield* Ref.set(application, Option.some(Context.get(context, HttpRouter.HttpRouter).asHttpEffect()))
    yield* status.ready
    const bus = Context.get(context, Bus.Service)
    // The desktop reads the installation again on this event, and with it a proxy that asks for a sign-in.
    const run = Effect.runForkWith(context)
    if (Installation.desktop) ProxyLogin.listen(() => run(bus.publish(Integration.Event.Updated, {}, { global: true })))
    return {
      address: bound.http.address,
      shutdown: shutdown.await,
      /** Why managed policy turns off remote access, if it does. */
      remoteAccessDenied: yield* RemoteAccess.make.pipe(Effect.provide(context)),
      updateAvailable: (version: string) =>
        bus.publish(InstallationEvent.UpdateAvailable, { version }).pipe(Effect.asVoid),
      updated: (version: string) => bus.publish(InstallationEvent.Updated, { version }).pipe(Effect.asVoid),
    }
  }).pipe(
    withoutParentSpan,
    Effect.catchCause((cause) => {
      if (!lifecycle || Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
      return status.fail.pipe(
        Effect.andThen(
          Scope.close(applicationScope, Exit.failCause(cause)).pipe(
            Effect.catchCause((cleanupCause) =>
              Effect.logError("failed to clean up background service boot", { cause: cleanupCause }),
            ),
          ),
        ),
        Effect.andThen(Effect.logError("background service boot failed", { cause })),
        Effect.andThen(Effect.never),
      )
    }),
  )
  if (!lifecycle) return yield* boot
  return yield* Effect.raceFirst(boot, shutdown.await.pipe(Effect.andThen(Effect.interrupt)))
})

function listen(options: { readonly hostname: string; readonly port: Option.Option<number> }) {
  if (Option.isSome(options.port)) return bind(options.hostname, options.port.value)
  const next = (port: number): ReturnType<typeof bind> =>
    bind(options.hostname, port).pipe(
      Effect.catch((error) => (port < 65_535 && addressInUse(error) ? next(port + 1) : Effect.fail(error))),
    )
  return next(4096)
}

function bind(hostname: string, port: number) {
  return Effect.gen(function* () {
    const parentScope = yield* Scope.Scope
    const serverScope = yield* Scope.fork(parentScope)
    const server = createServer()
    return yield* Effect.gen(function* () {
      const http = yield* NodeHttpServer.make(() => server, { port, host: hostname })
      yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()))
      return { http, server, scope: serverScope }
    }).pipe(
      Effect.provideService(Scope.Scope, serverScope),
      Effect.onError((cause) => Scope.close(serverScope, Exit.failCause(cause))),
    )
  })
}

function addressInUse(error: unknown) {
  if (typeof error !== "object" || error === null || !("cause" in error)) return false
  const cause = error.cause
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EADDRINUSE"
}

function dispatch(
  password: string,
  status: Status.Interface,
  application: Ref.Ref<Option.Option<App>>,
  machinesFlag: Ref.Ref<Effect.Effect<boolean>>,
  version: string,
  urls: () => ReadonlyArray<string>,
  tmp: string,
): App {
  const auth = ServerAuth.Config.of({ password: Option.some(password), username: "opencode" })
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const url = rawRequestURL(request.url)
    if (Installation.desktop) {
      const installation = yield* Effect.promise(Installation.verified)
      if (
        !installation ||
        !url ||
        request.headers.origin !== undefined ||
        !localRoute(request.method, url.pathname, installation.state === "locked")
      )
        return HttpServerResponse.empty({ status: 403 })
    }
    const state = yield* status.current
    const app = yield* Ref.get(application)
    const machines = yield* Ref.get(machinesFlag)
    const ready = state.type === "ready" && Option.isSome(app)
    if (request.method === "GET" && url?.pathname === "/api/info" && !ready) {
      if (!(yield* authorizedRequest(request, auth))) return unauthorizedResponse(request)
      return yield* infoResponse(status, version, urls, tmp)
    }
    const ticket =
      url !== undefined &&
      ((request.method === "GET" &&
        (hasPtyConnectTicketURL(url) || hasPersistentPtyConnectTicketURL(url) || hasMcpClientTicketURL(url))) ||
        ((request.method === "GET" || request.method === "HEAD") && hasMachineFileTicketURL(url)))
    if (
      !(url !== undefined && isPairingConnectURL(url)) &&
      (!ready ||
        (!ticket &&
          !hasBrowserTunnelUpgrade(request) &&
          // With machines off the link's path is an unknown route, and gets this 401 like one.
          !(isMachineLinkUpgrade(request) && (yield* machines)))) &&
      !(yield* authorizedRequest(request, auth))
    )
      return unauthorizedResponse(request)
    if (ready) return yield* app.value
    return unavailable(state)
  })
}

// The shipped service exposes only Rune's local operations. In particular,
// do not forward browser, pairing, terminal or plugin routes, or any RPC method not named here,
// even to a client that holds a valid service password.
export function localRoute(method: string, path: string, locked: boolean) {
  const get = method === "GET"
  if (get && /^\/api\/(info|event|integration|model|provider|agent|experimental\/flag)$/.test(path)) return true
  // Integration.get and the installation policy decide which catalog entry is available.
  // Match only the native key, browser and cloud account sign-ins, never one that runs a command.
  const integration =
    /^\/api\/integration\/([\w-][\w.-]*)(?:\/connect\/(key|oauth|external)(?:\/([\w-]+)(\/complete)?)?)?$/.exec(path)
  if (integration) {
    const [, , kind, attempt, complete] = integration
    if (!kind) return get
    if (!attempt) return method === "POST"
    return kind === "oauth" && (complete ? method === "POST" : get || method === "DELETE")
  }
  if (!locked) return false
  if (method === "POST" && path === "/api/experimental/project/open") return true
  if (method === "PATCH" && path === "/api/experimental/config") return true
  if (method === "DELETE" && /^\/api\/experimental\/project\/[\w-]+\/text$/.test(path)) return true
  if (get && /^\/api\/experimental\/project\/[\w-]+\/workbook\/sheets$/.test(path)) return true
  if ((method === "POST" || method === "DELETE") && path === "/api/experimental/fs/watch") return true
  if (get && /^\/api\/experimental\/media\/[a-f0-9]{64}$/.test(path)) return true
  // Only subagent jobs use the child session ID as their job ID.
  if (method === "POST" && /^\/api\/experimental\/job\/ses_[\w-]+\/cancel$/.test(path)) return true
  if (get && /^\/api\/experimental\/session\/ses_[\w-]+\/citation$/.test(path)) return true
  if (method === "POST" && /^\/api\/experimental\/session\/ses_[\w-]+\/workbook\/restore$/.test(path)) return true
  // Rune waits for the active turn before a rewind or Stop take-back.
  if (method === "POST" && /^\/api\/experimental\/session\/[\w-]+\/wait$/.test(path)) return true
  if (method === "POST" && /^\/api\/session\/[\w-]+\/revert\/(stage|commit)$/.test(path)) return true
  if (method === "DELETE" && /^\/api\/session\/[\w-]+\/revert$/.test(path)) return true
  if (method === "POST" && /^\/api\/experimental\/integration\/[\w-][\w.-]*\/model(\/remove)?$/.test(path)) return true
  // `/automation` and `/goal`, the only commands installed plugins register, and the one RPC method `/goal` needs.
  if (get && path === "/api/command") return true
  if (method === "POST" && /^\/api\/session\/[\w-]+\/command$/.test(path)) return true
  if (method === "POST" && path === "/api/rpc/opencode.goal/get") return true
  // `/btw`: a side question to the chat's own model, with its scope check and provider lock.
  if (method === "POST" && /^\/api\/session\/[\w-]+\/generate$/.test(path)) return true
  if (method === "DELETE" && /^\/api\/(credential|permission\/saved)\/[\w-]+$/.test(path)) return true
  // The user adds MCP servers in their settings file; these turn one on or off until the next start.
  if (method === "POST" && /^\/api\/experimental\/mcp\/[^/]+\/(connect|disconnect)$/.test(path)) return true
  // Automations are created and edited in a chat; their page lists and controls them.
  if (get && path === "/api/experimental/automation") return true
  if ((get || method === "DELETE") && /^\/api\/experimental\/automation\/aut_\w+$/.test(path)) return true
  if (method === "POST" && /^\/api\/experimental\/automation\/aut_\w+\/(pause|resume|run)$/.test(path)) return true
  if (
    get &&
    /^\/api\/(location|config|skill|mcp(\/resource)?|form|agent\/[\w-]+|provider\/[\w-][\w.-]*|permission\/(request|saved)|fs\/(list|find|read\/.+)|experimental\/(job|session\/[\w-]+\/context\/(usage|raw)))$/.test(
      path,
    )
  )
    return true
  return /^\/api\/(experimental\/location\/scratch|project(\/[\w-]+)?|session(\/[\w-]+(\/(agent|model|fork|prompt|interrupt|compact|context|view|inbox|message|form|permission)(\/[\w-]+(\/reply)?)?)?)?)$/.test(
    path,
  )
}

// Pre-router URL parsing must not normalize `..` or `//host`, nor allow `;` / `#` in the path portion before `?`,
// where FindMyWay splits query parameters differently from WHATWG URL.
function rawRequestURL(raw: string) {
  if (!raw.startsWith("/") || raw.startsWith("//")) return undefined
  const query = raw.indexOf("?")
  const pathname = query === -1 ? raw : raw.slice(0, query)
  if (/[;#\\]/.test(pathname) || pathname.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment)))
    return undefined
  return URL.parse(raw, "http://localhost") ?? undefined
}

const infoResponse = Effect.fnUntraced(function* (
  status: Status.Interface,
  version: string,
  urls: () => ReadonlyArray<string>,
  tmp: string,
) {
  const state = yield* status.current
  return HttpServerResponse.jsonUnsafe(
    { version, pid: process.pid, urls: urls(), paths: { tmp } },
    {
      status: state.type === "ready" ? 200 : state.type === "failed" ? 500 : 503,
      headers: state.type === "starting" || state.type === "stopping" ? { "retry-after": "1" } : undefined,
    },
  )
})

function unavailable(status: Status.State) {
  if (status.type === "failed")
    return HttpServerResponse.jsonUnsafe(
      {
        code: "service_failed",
        message: "The background service could not start.",
        action: "Run `opencode service restart` after checking the service logs.",
      },
      { status: 503 },
    )
  return HttpServerResponse.jsonUnsafe(
    { code: status.type === "stopping" ? "service_stopping" : "service_starting" },
    { status: 503, headers: { "retry-after": "1" } },
  )
}
