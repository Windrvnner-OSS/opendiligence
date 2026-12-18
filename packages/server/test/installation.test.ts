import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { localRoute } from "../src/process"

const setup = [
  "GET info",
  "GET event",
  "GET integration",
  "GET model",
  "GET provider",
  "GET agent",
  "GET experimental/flag",
  "GET integration/openai",
  "POST integration/openai/connect/oauth",
  "POST integration/openai/connect/oauth/attempt-1/complete",
  "POST integration/cohere-north/connect/key",
]
const locked = [
  "GET project",
  "POST project",
  "PATCH project/project_1",
  "GET session",
  "POST session",
  "GET session/ses_1",
  "PATCH session/ses_1",
  "DELETE session/ses_1",
  "GET session/active",
  "GET session/ses_1/message",
  "GET session/ses_1/message/msg_1",
  "GET session/ses_1/form",
  "DELETE session/ses_1/form/form_1",
  "GET session/ses_1/permission",
  "POST session/ses_1/view",
  "POST session/ses_1/agent",
  "POST session/ses_1/model",
  "DELETE session/ses_1/inbox/item_1",
  "POST experimental/location/scratch",
  "GET agent/analyze",
  "GET provider/openai",
  "POST session/ses_1/prompt",
  "POST session/ses_1/interrupt",
  "POST session/ses_1/fork",
  "POST session/ses_1/compact",
  "POST session/ses_1/permission/id/reply",
  "POST session/ses_1/form/id/reply",
  "GET session/ses_1/inbox",
  "GET permission/request",
  "GET permission/saved",
  "GET form",
  "GET location",
  "GET config",
  "GET fs/list",
  "GET fs/find",
  "GET fs/read/dir/report.pdf",
  "GET experimental/fs/watch",
  "GET experimental/job",
  "GET experimental/session/ses_1/context/usage",
  "POST experimental/integration/opencode/model",
  "POST experimental/integration/opencode/model/remove",
  "DELETE credential/cred_1",
  "POST session/ses_1/revert/stage",
  "POST session/ses_1/revert/commit",
  "DELETE session/ses_1/revert",
  "POST experimental/session/ses_1/wait",
]
const denied = [
  "GET session/ses_1/revert/stage",
  "POST session/ses_1/revert",
  "DELETE session/ses_1/revert/commit",
  "GET experimental/session/ses_1/wait",
  "POST experimental/session/ses_1/wait/more",
  "POST session/ses_1/shell",
  "POST session/ses_1/generate",
  "POST session/ses_1/background",
  "POST credential/cred_1/activate",
  "GET credential",
  "GET plugin",
  "POST plugin/check",
  "GET plugin/gui",
  "POST plugin/update",
  "GET experimental/artifacts/id",
  "GET experimental/blob/id/content",
  "GET experimental/browser/tunnel",
  "POST experimental/client-mcp/token",
  "POST experimental/fs/write",
  "POST experimental/generate/transcription",
  "POST experimental/job/id/cancel",
  "GET experimental/machine/file/read",
  "POST experimental/machine/file/ticket",
  "POST experimental/mcp/id/connect",
  "GET experimental/persistent-pty/id/snapshot",
  "POST experimental/persistent-pty/id/connect-token",
  "GET experimental/secret",
  "POST experimental/session/ses_1/terminal",
  "GET experimental/voice/models",
  "POST experimental/voice/session",
  "GET vcs",
  "POST vcs/branch",
  "DELETE worktree",
  "POST rpc/experimental.browser/attach",
  "GET rpc/experimental.browser/state",
  "GET integration-gateway/other",
  "GET pty",
  "GET mcp",
  "GET experimental/browser",
  "POST rpc/browser",
  "GET experimental/machine",
  "GET experimental/automation",
  "POST pairing/connect",
  "POST integration/custom/connect/key",
  "POST session/ses_1/command",
  "GET command",
  "GET skill",
  "GET reference",
  "POST session/ses_1/move",
  "GET experimental/session/ses_1/asset",
  "GET experimental/media/id",
  "POST location/reload",
  "PATCH experimental/config",
]

for (const [routes, duringSetup, afterLock] of [
  [setup, true, true],
  [locked, false, true],
  [denied, false, false],
] as const) {
  test.each(routes)("installed service %s", (route) => {
    const [method, endpoint] = route.split(" ")
    expect(localRoute(method, "/api/" + endpoint, false)).toBe(duringSetup)
    expect(localRoute(method, "/api/" + endpoint, true)).toBe(afterLock)
  })
}

// Installation binding is one-shot. Keep it out of other server tests in this process.
test("installed service checks the receipt at startup and at dispatch and rejects browser origins", async () => {
  await using dir = await tmpdir()
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/installed.ts")], {
    cwd: dir.path,
    env: {
      ...process.env,
      HOME: dir.path,
      XDG_DATA_HOME: dir.path,
      XDG_CONFIG_HOME: dir.path,
      XDG_STATE_HOME: dir.path,
      XDG_CACHE_HOME: dir.path,
    },
    stdout: "ignore",
    stderr: "pipe",
  })
  const errors = await new Response(child.stderr).text()
  expect(await child.exited, errors).toBe(0)
}, 30_000)
