// The app's own proxy code, as the user who runs this. Bundled, so that another account can run it.
import { SystemProxy } from "../../packages/cli/src/system-proxy"
const send = SystemProxy.wrap(fetch, async () => ({ bypass: [], https: process.argv[2] }))
for (const text of ["first message", "second message"])
  await send(new Request("https://api.example.test/v1", { method: "POST", body: text }), {
    tls: { rejectUnauthorized: false },
  } as RequestInit).then(
    async (response) => console.log("app:", response.status, await response.text()),
    (error) => console.log("app:", error.name, error.message),
  )
process.exit(0)
