import { SessionRestart } from "@opencode/core/session/execution/restart"
import { Context, Effect } from "effect"
import { withoutParentSpan } from "./request-tracing"

export const installRestartContinuity = Effect.fnUntraced(function* (context: Context.Context<SessionRestart.Service>) {
  const restart = Context.get(context, SessionRestart.Service)
  // An earlier Stop owns this state. Finish it before requests can submit new
  // work. Ordinary crash recovery can dispatch model calls and stays forked.
  yield* restart.finishReviewStops.pipe(Effect.provideContext(context), withoutParentSpan)
  yield* restart.resumeSuspendedSessions.pipe(Effect.provideContext(context), withoutParentSpan, Effect.forkScoped)
})
