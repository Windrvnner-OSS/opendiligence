import { describe, expect, test } from "bun:test"
import { DiligenceSignIn } from "@opencode/core/diligence/sign-in"
import { getModelMapping } from "gitlab-ai-provider"
import catalog from "../../src/models-dev/snapshot.txt" with { type: "text" }

const saved = (host: string) => ({ providerID: "gitlab", account: { GITLAB_HOST: host } })
const question = () =>
  new Request("https://cloud.gitlab.com/ai/v1/proxy/openai/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer saved-key" },
    body: "deal text",
  })
// Answers the sign-in with token-1, token-2 and so on.
function host(chat: (token: string) => Response, signIn?: () => Response) {
  const sent: Request[] = []
  const signedIn = () => sent.filter((request) => request.url.endsWith("/direct_access"))
  const fetch = Object.assign(
    async (input: Request | URL | string, init?: RequestInit) => {
      const request = new Request(input as Request, init)
      sent.push(request)
      if (!request.url.endsWith("/direct_access")) return chat(request.headers.get("authorization")!)
      return signIn?.() ?? Response.json({ token: `token-${signedIn().length}`, headers: {} })
    },
    { preconnect: () => {} },
  )
  return { sent, signedIn, fetch }
}

test("GitLab's catalog models go out under the names and formats its own client uses", () => {
  const listed = Object.keys(JSON.parse(catalog.split("\n")[0]).gitlab.models)
  expect(listed.length).toBeGreaterThan(0)
  for (const id of listed) {
    const expected = getModelMapping(id)!
    const route = DiligenceSignIn.hosted("gitlab", id)!
    expect(route.modelID, id).toBe(expected.model)
    expect(route.package.split("/").slice(3).join("/"), id).toBe(
      expected.provider === "anthropic"
        ? "anthropic-compatible"
        : expected.openaiApiType === "responses"
          ? "openai-compatible/responses"
          : "openai-compatible",
    )
  }
})

describe("sign-in", () => {
  test("signs in again once when the host no longer takes a kept token", async () => {
    const accepted = new Set(["Bearer token-1"])
    const at = host((token) => new Response(null, { status: accepted.has(token) ? 200 : 401 }))
    expect((await DiligenceSignIn.send(saved("a.example"), "saved-key", question(), at.fetch)).status).toBe(200)
    expect((await DiligenceSignIn.send(saved("a.example"), "saved-key", question(), at.fetch)).status).toBe(200)
    expect(at.signedIn()).toHaveLength(1)
    accepted.clear()
    accepted.add("Bearer token-2")
    expect((await DiligenceSignIn.send(saved("a.example"), "saved-key", question(), at.fetch)).status).toBe(200)
    expect(at.signedIn()).toHaveLength(2)
    accepted.clear()
    expect((await DiligenceSignIn.send(saved("a.example"), "saved-key", question(), at.fetch)).status).toBe(401)
    expect(at.signedIn()).toHaveLength(3)
  })

  test("a refused sign-in sends no question and repeats nothing from the reply", async () => {
    for (const [status, shown] of [
      [400, 401],
      [403, 403],
    ]) {
      const at = host(
        () => new Response(),
        () => new Response("echoed saved-key", { status }),
      )
      const reply = await DiligenceSignIn.send(saved("b.example"), "saved-key", question(), at.fetch)
      expect(reply.status).toBe(shown)
      expect(await reply.text()).not.toContain("saved-key")
      expect(at.sent).toHaveLength(1)
      expect(await at.sent[0].text()).not.toContain("deal text")
    }
  })

  test("a key, account or token never reaches another one's chat or error", async () => {
    const at = host((token) => new Response("echo " + token, { status: 500 }))
    const first = await DiligenceSignIn.send(saved("c.example"), "saved-key", question(), at.fetch)
    expect(await first.text()).toBe("echo Bearer [redacted]")
    await DiligenceSignIn.send(saved("c.example"), "other-key", question(), at.fetch)
    await DiligenceSignIn.send(saved("d.example"), "saved-key", question(), at.fetch)
    expect(at.signedIn()).toHaveLength(3)
  })
})
