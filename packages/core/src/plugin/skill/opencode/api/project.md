# project

## GET /api/project

List known projects. Archived projects are excluded unless archived=true.

Parameters:
- `archived?: "true" | "false"` Set to true to include archived projects.

Returns: `Project[]`

## PATCH /api/project/{projectID}

Update the project canonical directory, display metadata, and workspace commands.

Body:
- `selection?: { folders: string[]; files: string[]; experimental?: { qa?: { file, sheet, create, columns }[]; web?: boolean } }`
- `canonical?: string`
- `name?: string`
- `icon?: Project.Icon`
- `commands?: Project.Commands`

Returns: `Project.UpdateResult`

## Types

- `Project`: `{ id: string; canonical: string; vcs?: string; name?: string; icon?: Project.Icon; commands?: Project.Commands; selection?: Project.SavedSelection; time: Project.Time; sandboxes: string[] }`
- `Project.Commands`: `{ start?: string }`
- `Project.Icon`: `{ url?: string; override?: string; color?: string }`
- `Project.SavedSelection`: `{ folders: string[]; files: string[]; experimental?: { qa, web }; revision: string }`
- `Project.Time`: `{ created: number; updated: number; active: number; archived?: number }`
- `Project.UpdateResult`: `{ id: string; canonical: string; vcs?: string; name?: string; icon?: Project.Icon; commands?: Project.Commands; selection?: Project.SavedSelection; time: Project.Time; sandboxes: string[]; experimental?: { notice } }`
