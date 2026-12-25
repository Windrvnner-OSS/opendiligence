export function isArchiveFolder(name: string) {
  return /^(?:\d+(?:\.\d+)*[\s._–—-]+)?archives?$/i.test(name)
}

// The outermost Archive folder of a file. A file named "Archive" is ordinary. Check only its parent directories.
function archiveOf(file: string) {
  const parts = file.split(/[\\/]/)
  const index = parts.slice(0, -1).findIndex(isArchiveFolder)
  return index < 0 ? undefined : parts.slice(0, index + 1).join("/")
}

export const inArchive = (file: string) => archiveOf(file) !== undefined

// Lock and temporary files that office apps, the Q&A save and file managers leave beside
// documents. They come and go whenever someone opens a file, so they are never deal changes
// or search results.
export function isScratchFile(file: string) {
  const name = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1)
  return (
    /^(?:~\$|\._)/.test(name) ||
    /^\.~lock\..*#$/.test(name) ||
    /^(?:~.*|\.qa-.*)\.tmp$/i.test(name) ||
    /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(name)
  )
}

/** Paths a deal never reports or searches: archived copies and scratch files. */
export const ignored = (file: string) => inArchive(file) || isScratchFile(file)

/** The same as `ignored`, and counts the documents that it leaves out of each Archive folder. */
export function skipping() {
  const folders = new Map<string, number>()
  const exclude = (file: string) => {
    if (isScratchFile(file)) return true
    const folder = archiveOf(file)
    if (folder === undefined) return false
    folders.set(folder, (folders.get(folder) ?? 0) + 1)
    return true
  }
  return { exclude, folders }
}

/** Tells the model what was left out. A folder without a number couldn't be read whole. */
export function leftOut(folders: ReadonlyMap<string, number | undefined>) {
  if (!folders.size) return []
  const names = [...folders].toSorted(([a], [b]) => (a < b ? -1 : 1))
  return [
    `Files left out because they are in Archive folders: ${names.map(([folder, count]) => `${folder} (${count ?? "couldn't be counted"})`).join(", ")}.`,
  ]
}
