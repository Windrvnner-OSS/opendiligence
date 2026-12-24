import fs from "node:fs"
import path from "node:path"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { installWorkbook, restoreWorkbook } from "./qa-file-steps"
const [dir, data, text, restore] = process.argv.slice(2)
fs.mkdirSync(data!, { recursive: true })
const scope = { projectId: "Sample", revision: "1", root: path.dirname(dir!), folders: [path.basename(dir!)], files: [], qa: { file: path.basename(dir!) + "/Working.xlsx" } } as never
const file = path.basename(dir!) + "/Working.xlsx"
try {
  const saved = await installWorkbook(scope, [(await WorkbookFiles.read(scope, file)).pin], Buffer.from(text!), data!)
  console.log("SAVED", fs.readFileSync(path.join(scope.root, file), "utf8"), fs.readdirSync(dir!).join(","))
  if (restore) console.log("RESTORE", await restoreWorkbook(scope, saved!, data!), fs.readFileSync(path.join(scope.root, file), "utf8"))
} catch (error) { console.log("FAILED", String(error)); process.exit(1) }
