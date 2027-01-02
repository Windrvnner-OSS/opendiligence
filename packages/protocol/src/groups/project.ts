import { Project } from "@opencode/schema/project"
import { AbsolutePath, optional, PositiveInt } from "@opencode/schema/schema"
import { Schema, SchemaGetter, Struct } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { InvalidRequestError, ProjectNotFoundError, ServiceUnavailableError } from "../errors.js"

const root = "/api/project"
const UpdatePayload = Schema.Struct(Struct.omit(Project.UpdateInput.fields, ["projectID"]))
const BooleanFromString = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === "true"),
    encode: SchemaGetter.transform((value): "true" | "false" => (value ? "true" : "false")),
  }),
)

export const ProjectGroup = HttpApiGroup.make("server.project")
  .add(
    HttpApiEndpoint.get("project.list", root, {
      query: Schema.Struct({
        archived: BooleanFromString.pipe(Schema.optional).annotateKey({
          description: "Set to true to include archived projects.",
        }),
      }),
      success: Schema.Array(Project.Info),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "project.list",
        summary: "List projects",
        description: "List known projects. Archived projects are excluded unless archived=true.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("project.update", `${root}/:projectID`, {
      params: { projectID: Project.ID },
      payload: UpdatePayload,
      success: Project.UpdateResult,
      error: [ProjectNotFoundError, InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "project.update",
        summary: "Update project",
        description: "Update the project canonical directory, display metadata, and workspace commands.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("project.workbookSheets", "/api/experimental/project/:projectID/workbook/sheets", {
      params: { projectID: Project.ID },
      query: Schema.Struct({ file: Schema.NonEmptyString }),
      success: Schema.Struct({
        sheets: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            usable: Schema.Boolean,
            reason: optional(Schema.String),
            header: optional(PositiveInt),
            second: optional(PositiveInt),
            rows: Schema.Array(
              Schema.Struct({
                row: PositiveInt,
                cells: Schema.Array(Schema.String),
                columns: Project.Columns.mapFields(Struct.map(Schema.optionalKey)),
              }),
            ),
          }),
        ),
      }),
      error: [ProjectNotFoundError, InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.project.workbookSheets",
        summary: "List workbook sheets",
        description:
          "List sheets in a selected project workbook, the headings recognized in each row and what stops a sheet from being used as the Q&A log. Experimental: may change without compatibility guarantees.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("project.open", "/api/experimental/project/open", {
      payload: Schema.Struct({
        directory: AbsolutePath,
        answer: Schema.Struct({ previousID: Project.ID, same: Schema.Boolean }).pipe(Schema.optional).annotateKey({
          description: "The user's answer to an earlier ask for this directory. A no is remembered.",
        }),
      }),
      success: Project.Opened,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.project.open",
        summary: "Open a deal by any of its folder's addresses",
        description:
          "Find the deal kept in a folder and return the address to open. The same folder reached by another address opens the deal where it is kept. When that address is gone, or both have chats, the deal's chats, file selection, tracked changes and Q&A setup are joined here first. Call it before resolving the directory as a location. Experimental: may change without compatibility guarantees.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("project.refreshFiles", "/api/experimental/project/:projectID/refresh-files", {
      params: { projectID: Project.ID },
      success: Schema.Struct({ accepted: Schema.Boolean }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.project.refreshFiles",
        summary: "Refresh a deal's selected files",
        description: "Request preparation for an open local deal. An active pass satisfies the request. Experimental: may change without compatibility guarantees.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("project.removeText", "/api/experimental/project/:projectID/text", {
      params: { projectID: Project.ID },
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.project.removeText",
        summary: "Delete a deal's saved text",
        description:
          "Delete the text that was read from a deal's documents and kept on this computer for searches. The documents, chats and settings stay, and a later search reads the documents again. Experimental: may change without compatibility guarantees.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "project",
      description: "Project routes.",
    }),
  )
