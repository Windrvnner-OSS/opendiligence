import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"
import { verifyArtifact } from "../script/verify-artifact"

test("an artifact may name the canvas package but not contain it", async () => {
  await using tmp = await tmpdir()
  const named = path.join(tmp.path, "named")
  const bundled = path.join(tmp.path, "bundled")
  // pdfjs-serverless throws this message. A bundled canvas loads its platform package.
  await Bun.write(named, "throw Error(`@napi-rs/canvas is not available in this environment`)")
  await Bun.write(bundled, 'nativeBinding = require("@napi-rs/canvas-linux-x64-gnu")')
  await verifyArtifact(named)
  expect(await verifyArtifact(bundled).catch(String)).toContain("@napi-rs/canvas-")
})
