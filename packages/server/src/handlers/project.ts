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
  handlers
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
    ),
)
