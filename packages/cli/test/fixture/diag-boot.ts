// TEMPORARY: Windows CI diagnostics. Never merged. Imported first, so it runs once the module graph has loaded.
import { diag } from "./diag"
diag(`child graph-loaded uptime=${Math.round(process.uptime() * 1000)}ms args=${process.argv.slice(2).join(" ")}`)
process.on("exit", (code) =>
  diag(`child exit code=${code} uptime=${Math.round(process.uptime() * 1000)}ms args=${process.argv.slice(2).join(" ")}`),
)
