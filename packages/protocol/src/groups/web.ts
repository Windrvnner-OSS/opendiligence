import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { InvalidRequestError } from "../errors.js"

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const WebPictureEndpoint = HttpApiEndpoint.get("web.picture", "/api/experimental/web/picture", {
  query: { url: Schema.String },
  success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
  error: InvalidRequestError,
}).annotateMerge(
  OpenApi.annotations({
    identifier: "experimental.web.picture",
    summary: "Read web picture through the proxy",
    description:
      "Request a web picture once through this computer's proxy and return the site's status, redirect address and bytes, or 204 when no proxy applies to it. The caller decides which addresses may be read. Experimental: may change without compatibility guarantees.",
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  }),
)
