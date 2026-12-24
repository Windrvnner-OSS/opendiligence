import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BedrockAuth } from "../src/protocols/utils/bedrock-auth.js"
import { GoogleADC } from "../src/protocols/utils/google-adc.js"
import { withProcessEnv } from "./lib/env.js"

// The Google and AWS libraries bring their own HTTP. An app that replaces `fetch`, for example to follow the computer's
// proxy settings, must get their requests too.
const later = new Date(Date.now() + 3_600_000).toISOString()
const answers: Record<string, () => Response> = {
  "oauth2.googleapis.com": () => Response.json({ access_token: "user-token", expires_in: 3600 }),
  "iamcredentials.googleapis.com": () => Response.json({ accessToken: "service-token", expireTime: later }),
  "sts.us-east-1.amazonaws.com": () =>
    new Response(
      `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>role-key</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>${later}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      { headers: { "content-type": "text/xml" } },
    ),
  "portal.sso.us-east-1.amazonaws.com": () =>
    Response.json({
      roleCredentials: {
        accessKeyId: "sso-key",
        secretAccessKey: "s",
        sessionToken: "t",
        expiration: Date.parse(later),
      },
    }),
}
const hosts: string[] = []
const state = { directory: "" }

beforeEach(async () => {
  hosts.length = 0
  state.directory = await mkdtemp(join(tmpdir(), "sign-in-"))
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Request | URL | string) => {
        const host = new URL(input instanceof Request ? input.url : input).host
        hosts.push(host)
        return answers[host]()
      },
      { preconnect: () => {} },
    ),
  )
})

afterEach(async () => {
  spyOn(globalThis, "fetch").mockRestore()
  await rm(state.directory, { recursive: true, force: true })
})

const user = { type: "authorized_user", client_id: "id", client_secret: "secret", refresh_token: "refresh" }

test.each([
  ["a Google login", user, "user-token", ["oauth2.googleapis.com"]],
  [
    "a Google login that acts as a service account",
    {
      type: "impersonated_service_account",
      source_credentials: user,
      service_account_impersonation_url:
        "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/fixture:generateAccessToken",
    },
    "service-token",
    ["oauth2.googleapis.com", "iamcredentials.googleapis.com"],
  ],
])("sends the requests of %s through fetch", async (_, credentials, token, expected) => {
  const file = join(state.directory, "credentials.json")
  await Bun.write(file, JSON.stringify(credentials))
  const result = await Effect.runPromise(
    Effect.tryPromise(async () => (await GoogleADC.loadClient("fixture")).getAccessToken()).pipe(
      withProcessEnv({ GOOGLE_APPLICATION_CREDENTIALS: file }),
    ),
  )
  expect(result.token).toBe(token)
  expect(hosts).toEqual(expected)
})

test.each([
  ["role", "role-key", "sts.us-east-1.amazonaws.com"],
  ["sso", "sso-key", "portal.sso.us-east-1.amazonaws.com"],
])("sends the requests of an AWS %s profile through fetch", async (profile, key, host) => {
  const start = "https://fixture.awsapps.com/start"
  await Bun.write(
    join(state.directory, ".aws", "config"),
    `[profile base]
aws_access_key_id = base-key
aws_secret_access_key = s
[profile role]
role_arn = arn:aws:iam::000000000000:role/fixture
source_profile = base
region = us-east-1
[profile sso]
sso_start_url = ${start}
sso_region = us-east-1
sso_account_id = 000000000000
sso_role_name = fixture
`,
  )
  await Bun.write(
    join(state.directory, ".aws", "sso", "cache", createHash("sha1").update(start).digest("hex") + ".json"),
    JSON.stringify({ accessToken: "sso-token", expiresAt: later }),
  )
  const result = await Effect.runPromise(
    BedrockAuth.defaultChain({ region: "us-east-1", profile }).pipe(
      withProcessEnv({
        HOME: state.directory,
        AWS_CONFIG_FILE: join(state.directory, ".aws", "config"),
        AWS_SHARED_CREDENTIALS_FILE: join(state.directory, ".aws", "credentials"),
        AWS_ACCESS_KEY_ID: undefined,
        AWS_SECRET_ACCESS_KEY: undefined,
      }),
    ),
  )
  expect(result.accessKeyId).toBe(key)
  expect(hosts).toEqual([host])
})
