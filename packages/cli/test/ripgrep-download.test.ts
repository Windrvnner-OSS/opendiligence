import { expect, test } from "bun:test"
import { download } from "../script/ripgrep"

test.each([
  { name: "retries a temporary server error", statuses: [503, 200], requests: 2, result: "data" },
  { name: "retries a rate limit", statuses: [429, 200], requests: 2, result: "data" },
  { name: "gives up when the error stays", statuses: [503], requests: 3, result: "503" },
  { name: "doesn't retry a missing file", statuses: [404], requests: 1, result: "404" },
])("$name", async ({ statuses, requests, result }) => {
  const seen: number[] = []
  await using server = Bun.serve({
    port: 0,
    fetch() {
      const status = statuses[Math.min(seen.length, statuses.length - 1)]
      seen.push(status)
      return new Response("data", { status })
    },
  })
  const answer = await download(server.url.href, [0, 0]).then(
    (bytes) => new TextDecoder().decode(bytes),
    (error: Error) => error.message,
  )
  expect(answer).toEndWith(result)
  expect(seen).toHaveLength(requests)
})
