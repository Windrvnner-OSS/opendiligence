import type { Diligence } from "@opencode/core/diligence/scope"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"

// The app runs these steps itself, with its own record of the save between them. See save in tool/plugin/qa.ts and
// run in qa/restore.ts. These run the same steps back to back.

export async function installWorkbook(scope: Diligence.Scope, pins: readonly WorkbookFiles.Pin[], staged: Buffer) {
  const target = pins[0]!
  const prepared = await WorkbookFiles.prepare(scope, pins, staged)
  try {
    if (!target.create)
      await WorkbookFiles.archive(scope, target, prepared, await WorkbookFiles.verifyPin(scope, target))
    const lock = await WorkbookFiles.settle(scope, pins, prepared)
    await WorkbookFiles.commit(scope, pins, prepared).finally(() => lock?.close())
    return target.create ? undefined : prepared
  } catch (error) {
    await WorkbookFiles.unstage(target.absolute, prepared)
    await WorkbookFiles.forget(scope, prepared)
    throw error
  }
}

export async function restoreWorkbook(
  scope: Diligence.Scope,
  saved: Omit<WorkbookFiles.Prepared, "file" | "before">,
  data: string,
) {
  const staged = await WorkbookFiles.stageRestore(scope, saved, data)
  if (staged.status !== "staged") return staged.status
  return WorkbookFiles.finishRestore(scope, staged).finally(() => WorkbookFiles.releaseRestore(staged))
}
