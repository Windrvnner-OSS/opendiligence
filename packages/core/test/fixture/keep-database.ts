import { Database } from "bun:sqlite"
import fs from "node:fs/promises"

/**
 * Makes the app fail to delete a database it has open, until the returned function is called. Windows refuses to delete
 * a file that is open, so a second connection is enough there. Elsewhere a folder takes the place of one of its files.
 */
export async function keepDatabase(file: string) {
  if (process.platform === "win32") {
    const db = new Database(file)
    db.query("SELECT count(*) FROM sqlite_master").get()
    return async () => db.close()
  }
  await fs.rm(file + "-shm", { force: true })
  await fs.mkdir(file + "-shm")
  return () => fs.rmdir(file + "-shm")
}
