import { Project } from "@opencode/schema/project"
import { optional, PositiveInt } from "@opencode/schema/schema"
import { Schema, SchemaGetter, Struct } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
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
      success: Project.Info,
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
                cells: Schema.Array(Schema.Struct({ text: Schema.String })),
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
  .annotateMerge(
    OpenApi.annotations({
      title: "project",
      description: "Project routes.",
    }),
  )
