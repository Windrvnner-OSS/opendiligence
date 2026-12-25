import { Installation } from "@opencode/core/diligence/installation"
import { InvalidRequestError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { ContentHeaders } from "../content-headers"

/** `web.picture` in the `server.experimental` group. The desktop checks each address and asks again after a redirect. */
export const webPicture = (url: string) =>
  Effect.tryPromise({
    try: async (cancelled) => {
      if (!(await Installation.proxied(url))) return HttpServerResponse.empty()
      const signal = AbortSignal.any([cancelled, AbortSignal.timeout(15_000)])
      const response = await fetch(url, { redirect: "manual", signal })
      const location = response.headers.get("location")
      const headers = {
        ...ContentHeaders.download({ mime: "application/octet-stream" }),
        ...(location && { location }),
      }
      return HttpServerResponse.fromWeb(new Response(response.body, { status: response.status, headers }))
    },
    catch: (error) => new InvalidRequestError({ message: String(error), kind: "web" }),
  })
