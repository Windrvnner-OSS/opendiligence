import { ReadAhead } from "@opencode/core/diligence/read-ahead"
import { Bus } from "@opencode/core/bus"
import { SavedText } from "@opencode/core/diligence/saved-text"
import { SameDeal } from "@opencode/core/diligence/same-deal"
import { Diligence } from "@opencode/core/diligence/scope"
import { Project } from "@opencode/core/project"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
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
    const bus = yield* Bus.Service
    const locations = yield* LocationServiceMap.Service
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
          if (opened.status !== "ask" && opened.status !== "waiting") {
            const project = yield* Project.Service.use((service) => service.resolve(opened.directory, { persist: false }))
            ReadAhead.reopen(project.id)
          }
          return opened
        }),
      )
      .handle("project.refreshFiles", ({ params }) =>
        Effect.gen(function* () {
          if (ReadAhead.refresh(params.projectID)) return { accepted: true }
          const projects = yield* Project.Service.use((service) => service.list())
          const project = projects.find((item) => item.id === params.projectID)
          if (!project || !Diligence.desktop) return { accepted: false }
          const acquired = yield* Location.Service.pipe(
            Effect.provide(locations.get(Location.Ref.make({ directory: project.canonical }))),
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
          return { accepted: acquired && ReadAhead.request(params.projectID) }
        }),
      )
      .handle("project.removeText", ({ params }) =>
        // The defect response says why, such as that storage is in use.
        Diligence.desktop
          ? ReadAhead.deactivate(params.projectID).pipe(
              Effect.provideService(Bus.Service, bus),
              Effect.andThen(texts.remove(params.projectID)),
              Effect.orDie,
            )
          : Effect.void,
      )
  }),
)
