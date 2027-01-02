import { ReadAhead } from "@opencode/core/diligence/read-ahead"
import { SavedText } from "@opencode/core/diligence/saved-text"
import { SameDeal } from "@opencode/core/diligence/same-deal"
import { Diligence } from "@opencode/core/diligence/scope"
import { Project } from "@opencode/core/project"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { InvalidRequestError, ProjectNotFoundError, ServiceUnavailableError } from "@opencode/protocol/errors"

function projectError(error: Project.NotFoundError | Project.WorkbookError) {
  if (error._tag === "Project.NotFoundError")
    return new ProjectNotFoundError({ projectID: error.projectID, message: `Project not found: ${error.projectID}` })
  return error.unavailable
    ? new ServiceUnavailableError({ message: error.message, service: "workbook" })
    : new InvalidRequestError({ message: error.message, field: "workbook" })
}

export const ProjectHandler = HttpApiBuilder.group(Api, "server.project", (handlers) =>
  Effect.gen(function* () {
    const deals = yield* SameDeal.make
    const texts = yield* SavedText.Service
    return handlers
      .handle("project.list", (ctx) => Project.Service.use((project) => project.list(ctx.query)))
      .handle("project.update", (ctx) =>
        Project.Service.use((project) =>
          project.update({ ...ctx.payload, projectID: ctx.params.projectID }).pipe(Effect.mapError(projectError)),
        ),
      )
      .handle("project.workbookSheets", (ctx) =>
        Project.Service.use((project) =>
          project.workbookSheets(ctx.params.projectID, ctx.query.file).pipe(Effect.mapError(projectError)),
        ),
      )
      .handle("project.open", ({ payload }) =>
        Effect.gen(function* () {
          if (!Diligence.desktop) return { directory: payload.directory, status: "unchanged" as const, previous: [] }
          const opened = yield* deals.open(payload.directory, payload.answer)
          // Text is kept by address, so the text of a deal that moved here is of no more use.
          if (opened.status === "moved" || opened.status === "combined")
            yield* Effect.forEach(opened.previous, (deal) => texts.remove(deal.projectID), { discard: true }).pipe(
              // The deal opens all the same.
              Effect.catchCause((cause) => Effect.logWarning("Saved document text could not be deleted", cause)),
            )
          return opened
        }),
      )
      .handle("project.refreshFiles", ({ params }) => Effect.sync(() => ({ accepted: ReadAhead.refresh(params.projectID) })))
      .handle("project.removeText", ({ params }) =>
        // The defect response says why, such as that storage is in use.
        Diligence.desktop ? texts.remove(params.projectID).pipe(Effect.orDie) : Effect.void,
      )
  }),
)
