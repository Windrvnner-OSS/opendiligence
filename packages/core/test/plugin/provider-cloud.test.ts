import { expect, test } from "bun:test"
import { chmod } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"

// The profile and environment are read when Core loads, so each connection runs in its own process.
test.each([
  "bedrock-key",
  "bedrock-profile",
  "azure-key",
  "azure-cli",
  "vertex-key",
  "vertex-adc",
  "databricks",
  "copilot",
])(
  "%s connects and sends only to its own account",
  async (scenario) => {
    await using dir = await tmpdir()
    const file = path.join(dir.path, "installation.json")
    const windows = process.platform === "win32"
    const az = path.join(dir.path, windows ? "az.cmd" : "az")
    await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
    // Azure offers its sign-in when `az` is installed. The scenario answers the command itself.
    await Bun.write(az, windows ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n")
    await chmod(az, 0o755)
    await Bun.write(
      path.join(dir.path, "credentials"),
      ["deals", "personal"]
        .map((name) => `[${name}]\naws_access_key_id = AKIAFIXTURE\naws_secret_access_key = fixture\n`)
        .join("\n"),
    )
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--preload",
        "./test/diligence/preload.ts",
        "--timeout",
        "25000",
        "./test/diligence/cloud.ts",
      ],
      {
        env: {
          PATH: dir.path + path.delimiter + process.env.PATH,
          HOME: dir.path,
          // Keeps the settings below, which the tests' preload would otherwise clear.
          OPENCODE_TEST_HOME: dir.path,
          XDG_CONFIG_HOME: path.join(dir.path, ".config"),
          XDG_DATA_HOME: path.join(dir.path, ".local", "share"),
          XDG_CACHE_HOME: path.join(dir.path, ".cache"),
          XDG_STATE_HOME: path.join(dir.path, ".local", "state"),
          USERPROFILE: dir.path,
          APPDATA: dir.path,
          TMPDIR: process.env.TMPDIR,
          TEMP: process.env.TEMP,
          SystemRoot: process.env.SystemRoot,
          SCENARIO: scenario,
          OPENCODE_CLIENT: "desktop",
          OPENDILIGENCE_INSTALLATION: file,
          AWS_CONFIG_FILE: path.join(dir.path, "config"),
          AWS_SHARED_CREDENTIALS_FILE: path.join(dir.path, "credentials"),
          CLOUDSDK_CONFIG: path.join(dir.path, "gcloud"),
          METADATA_SERVER_DETECTION: "none",
          // This computer's own settings must not change where a saved connection sends.
          AWS_REGION: "ap-south-1",
          AWS_BEARER_TOKEN_BEDROCK: "ambient",
          AZURE_RESOURCE_NAME: "ambient",
          AZURE_API_KEY: "ambient",
          DATABRICKS_HOST: "ambient.example",
          GOOGLE_VERTEX_PROJECT: "ambient",
          GOOGLE_VERTEX_LOCATION: "us",
          COPILOT_GITHUB_TOKEN: "ambient",
        },
        stderr: "pipe",
      },
    )
    const output = await new Response(child.stderr).text()
    expect(await child.exited, output).toBe(0)
  },
  30000,
)
