import { afterEach, expect, test } from "bun:test"
import { Installation } from "@opencode/core/diligence/installation"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { webPicture } from "../src/handlers/web"

const asked: string[] = []
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    asked.push(new URL(request.url).pathname)
    const headers = { "content-type": "text/html", "set-cookie": "visitor=1" }
    if (request.url.endsWith("/moved"))
      return new Response(null, { status: 302, headers: { ...headers, location: "http://10.0.0.5/picture" } })
    return new Response("the picture", { headers })
  },
})
const picture = async (path: string) =>
  HttpServerResponse.toWeb(await Effect.runPromise(webPicture(new URL(path, site.url).href)))

afterEach(() => Installation.useProxy(async () => false))

test("leaves a web picture to the desktop when no proxy applies", async () => {
  expect((await picture("/picture")).status).toBe(204)
  expect(asked).toEqual([])
})

test("reads a web picture through the proxy, and leaves a redirect to the desktop", async () => {
  Installation.useProxy(async (url) => url.startsWith(site.url.href))
  const response = await picture("/picture")
  expect(await response.text()).toBe("the picture")
  // Not a page on the service's own address, and nothing of the site's besides the bytes.
  expect(response.headers.get("content-type")).toBe("application/octet-stream")
  expect(response.headers.get("set-cookie")).toBeNull()
  const moved = await picture("/moved")
  expect([moved.status, moved.headers.get("location")]).toEqual([302, "http://10.0.0.5/picture"])
  expect(asked).toEqual(["/picture", "/moved"])
})
