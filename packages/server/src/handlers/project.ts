import { Diligence } from "@opencode/core/diligence/scope"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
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
    const locations = yield* LocationServiceMap.Service
    return handlers
      .handle("project.list", (ctx) => Project.Service.use((project) => project.list(ctx.query)))
      .handle("project.update", (ctx) =>
        Effect.gen(function* () {
          const projects = yield* Project.Service
          const { projectID } = ctx.params
          const input = { ...ctx.payload, projectID }
          let liveAccessExpansion: boolean | undefined
          if (Diligence.desktop && input.selection) {
            const project = (yield* projects.list({ archived: true })).find((project) => project.id === projectID)
            if (project) {
              liveAccessExpansion = yield* Flag.enabled("live_access_expansion").pipe(
                Effect.provide(locations.get(Location.Ref.make({ directory: project.canonical }))),
                Effect.orElseSucceed(() => false),
              )
            }
          }
          return yield* projects.update(input, { liveAccessExpansion }).pipe(Effect.mapError(projectError))
        }),
      )
      .handle("project.workbookSheets", (ctx) =>
        Project.Service.use((project) =>
          project.workbookSheets(ctx.params.projectID, ctx.query.file).pipe(Effect.mapError(projectError)),
        ),
      )
  }),
)
