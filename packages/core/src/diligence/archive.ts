export function isArchiveFolder(name: string) {
  return /^(?:\d+(?:\.\d+)*[\s._–—-]+)?archives?$/i.test(name)
}

// A file named "Archive" is ordinary. Check only its parent directories.
export function inArchive(file: string) {
  return file.split(/[\\/]/).slice(0, -1).some(isArchiveFolder)
}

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
