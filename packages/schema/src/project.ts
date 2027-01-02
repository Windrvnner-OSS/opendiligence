export * as Project from "./project.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { AbsolutePath, NonNegativeInt, optional } from "./schema.js"
import { ProjectID } from "./project-id.js"

export const ID = ProjectID
export type ID = typeof ID.Type

export const Vcs = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9._-]*$/u)).annotate({
  identifier: "Project.Vcs",
})
export const Current = Schema.Struct({
  id: ID,
  directory: AbsolutePath,
  canonical: AbsolutePath,
}).annotate({ identifier: "Project.Current" })
export interface Current extends Schema.Schema.Type<typeof Current> {}
export const Icon = Schema.Struct({
  url: optional(Schema.String),
  override: optional(Schema.String),
  color: optional(Schema.String),
}).annotate({ identifier: "Project.Icon" })
export interface Icon extends Schema.Schema.Type<typeof Icon> {}
export const Commands = Schema.Struct({
  start: optional(
    Schema.String.annotate({ description: "Startup script to run when creating a new workspace (worktree)" }),
  ),
}).annotate({ identifier: "Project.Commands" })
export interface Commands extends Schema.Schema.Type<typeof Commands> {}
export const Time = Schema.Struct({
  created: NonNegativeInt,
  updated: NonNegativeInt,
  active: NonNegativeInt,
  archived: optional(NonNegativeInt),
}).annotate({ identifier: "Project.Time" })
export interface Time extends Schema.Schema.Type<typeof Time> {}

const item = Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[^/\\\0]+$/u))
const heading = Schema.NullOr(Schema.NonEmptyString)
// The heading text of each Q&A log column. Null means it isn't in the sheet.
export const Columns = Schema.Struct({
  number: heading,
  raised: heading,
  party: heading,
  category: heading,
  status: heading,
  priority: heading,
  question: heading,
  date: heading,
  answer: heading,
  reference: heading,
}).annotate({ identifier: "Project.Columns" })
export interface Columns extends Schema.Schema.Type<typeof Columns> {}
const Log = Schema.Struct({
  file: Schema.NonEmptyString,
  sheet: Schema.NonEmptyString,
  create: Schema.Boolean,
  columns: optional(Columns),
})
const selectionSources = {
  folders: Schema.Array(item),
  files: Schema.Array(item),
}
const SavedLog = Schema.Struct({ ...Log.fields, revision: Schema.String })
const Selection = Schema.Struct({
  ...selectionSources,
  experimental: optional(Schema.Struct({ qa: optional(Schema.Array(Log)), web: optional(Schema.Boolean) })),
})
// Keep the persisted selection format independent of its public projection.
export const StoredSelection = Schema.Struct({
  ...selectionSources,
  // The only log of a project that was saved before it could have several.
  qa: optional(SavedLog),
  logs: optional(Schema.Array(SavedLog)),
  web: optional(Schema.Boolean),
  revocations: optional(
    Schema.Struct({ generation: NonNegativeInt, paths: Schema.Record(Schema.String, NonNegativeInt) }),
  ),
  revision: Schema.String,
})
export const SavedSelection = Schema.Struct({
  ...selectionSources,
  experimental: optional(Schema.Struct({ qa: optional(Schema.Array(SavedLog)), web: optional(Schema.Boolean) })),
  revision: Schema.String,
}).annotate({
  identifier: "Project.SavedSelection",
})

export const Info = Schema.Struct({
  id: ID,
  canonical: AbsolutePath,
  vcs: optional(Vcs),
  name: optional(Schema.String),
  icon: optional(Icon),
  commands: optional(Commands),
  selection: optional(SavedSelection),
  time: Time,
  sandboxes: Schema.Array(Schema.String),
}).annotate({ identifier: "Project" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

/** Another address a deal was kept under. */
export const Previous = Schema.Struct({
  projectID: ID,
  canonical: AbsolutePath,
  name: optional(Schema.String),
}).annotate({ identifier: "Project.Previous" })
export interface Previous extends Schema.Schema.Type<typeof Previous> {}

export const Opened = Schema.Struct({
  directory: AbsolutePath.annotate({
    description: "The address to open. The deal can already be kept at another one.",
  }),
  status: Schema.Literals(["unchanged", "moved", "combined", "waiting", "ask"]).annotate({
    description:
      "moved and combined: the deals in previous are now in directory. waiting: they will be when a running chat ends and the folder is opened again. ask: this folder has the files of the deal in previous, whose address now has a different folder.",
  }),
  previous: Schema.Array(Previous),
}).annotate({ identifier: "Project.Opened" })
export interface Opened extends Schema.Schema.Type<typeof Opened> {}

export const UpdateInput = Schema.Struct({
  projectID: ID,
  selection: optional(Selection),
  canonical: optional(AbsolutePath),
  name: optional(Schema.String),
  icon: optional(Icon),
  commands: optional(Commands),
}).annotate({ identifier: "Project.UpdateInput" })
export interface UpdateInput extends Schema.Schema.Type<typeof UpdateInput> {}

export const UpdateResult = Schema.Struct({
  ...Info.fields,
  experimental: optional(
    Schema.Struct({
      notice: Schema.String.annotate({ description: "What the user must know about an update that was saved." }),
    }),
  ),
}).annotate({ identifier: "Project.UpdateResult" })
export interface UpdateResult extends Schema.Schema.Type<typeof UpdateResult> {}

const Updated = ephemeral({ type: "project.updated", schema: Info.fields })
const Preparation = ephemeral({
  type: "project.preparation",
  schema: {
    projectID: ID,
    sequence: NonNegativeInt,
    phase: Schema.Literals(["listing", "preparing", "finished", "closed"]),
    total: NonNegativeInt,
    processed: NonNegativeInt,
    searchable: NonNegativeInt,
    lastSuccessfulAt: optional(NonNegativeInt),
  },
})
export const Event = { Updated, Preparation, Definitions: inventory(Updated, Preparation) }
