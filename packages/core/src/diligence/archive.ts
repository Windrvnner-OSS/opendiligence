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
// documents. They come and go whenever someone opens a file, so they are never listed
// as search results.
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

export const historicalSource =
  "Historical source in an Archive folder. Check the current version before relying on it."

export function leftOut(folders: readonly string[]) {
  return folders.length ? ["Archive folders excluded: " + folders.join(", ") + "."] : []
}
