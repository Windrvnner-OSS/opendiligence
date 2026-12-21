export function isArchiveFolder(name: string) {
  return /^(?:\d+(?:\.\d+)*[\s._–—-]+)?archives?$/i.test(name)
}

// A file named "Archive" is ordinary. Check only its parent directories.
export function inArchive(file: string) {
  return file.split(/[\\/]/).slice(0, -1).some(isArchiveFolder)
}
