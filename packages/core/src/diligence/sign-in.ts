export * as DiligenceSignIn from "./sign-in.js"
import { Hash } from "@opencode/util/hash"
import { Option, Schema } from "effect"
import type { Form } from "@opencode/schema/form"
import { DiligenceSap } from "./sap.js"

type Account = Readonly<Record<string, string>>
type Saved = { readonly providerID: string; readonly account?: Account }
type Token = { readonly token: string; readonly headers?: Readonly<Record<string, string>>; readonly expires: number }

const messages = "@opencode/ai/providers/anthropic-compatible"
const responses = "@opencode/ai/providers/openai-compatible/responses"
const chat = "@opencode/ai/providers/openai-compatible"

const text = (key: string, title: string, description: string, initial?: string) => ({
  type: "string" as const,
  key,
  title,
  description,
  required: true as const,
  ...(initial && { default: initial }),
})

const gitlabToken = Schema.decodeUnknownOption(
  Schema.Struct({ token: Schema.NonEmptyString, headers: Schema.Record(Schema.String, Schema.String) }),
)
const oauthToken = Schema.decodeUnknownOption(
  Schema.Struct({ access_token: Schema.NonEmptyString, expires_in: Schema.Number }),
)

// GitLab serves these over Chat Completions and newer ones over Responses, and pins some to a dated version.
const gitlabChat = /^gpt-5\.(?:1|2|4|5)$|^gpt-5(?:\.4)?-(?:mini|nano)$/
const gitlabDates: Readonly<Record<string, string>> = {
  "claude-opus-4-5": "20251101",
  "claude-sonnet-4-5": "20250929",
  "claude-haiku-4-5": "20251001",
  "gpt-5.1": "2025-11-13",
  "gpt-5.2": "2025-12-11",
  "gpt-5.4": "2026-03-05",
  "gpt-5.5": "2026-04-23",
  "gpt-5-mini": "2025-08-07",
}

const oauth = (reply: unknown): Option.Option<Token> =>
  Option.map(oauthToken(reply), (value) => ({
    token: value.access_token,
    expires: Date.now() + value.expires_in * 1000 - 5 * 60_000,
  }))

/**
 * Providers that take the saved key only at their own sign-in address and answer with a short-lived token for the chat
 * address. The sign-in address comes from this file and the account fixed at setup, never from a reply or a model list.
 */
const providers = {
  gitlab: {
    fields: [
      text(
        "GITLAB_HOST",
        "GitLab instance",
        "Where you created the token, such as gitlab.com. The key goes only there. Chats go to GitLab's AI gateway at cloud.gitlab.com.",
        "gitlab.com",
      ),
    ],
    host: (account: Account) => account.GITLAB_HOST,
    signIn: (account: Account, key: string) =>
      new Request(`https://${account.GITLAB_HOST}/api/v4/ai/third_party_agents/direct_access`, {
        method: "POST",
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        body: JSON.stringify({ feature_flags: { duo_agent_platform_agentic_chat: true, duo_agent_platform: true } }),
      }),
    // GitLab doesn't say how long a token lasts. Its own client keeps one for 25 minutes.
    token: (reply: unknown): Option.Option<Token> =>
      Option.map(gitlabToken(reply), (value) => ({ ...value, expires: Date.now() + 25 * 60_000 })),
    chat: (request: Request, body: string) => {
      // OpenCode's GitLab plugin always asks for the long context window.
      if (request.url.endsWith("/messages")) request.headers.append("anthropic-beta", "context-1m-2025-08-07")
      return { url: request.url, body }
    },
    hosted: (id: string) => {
      const name = id.replace(/^duo-chat-/, "").replace(/^(gpt-\d+)-(\d+)/, "$1.$2")
      const model = name.startsWith("gpt-") ? name : "claude-" + name
      const date = Object.hasOwn(gitlabDates, model) ? "-" + gitlabDates[model] : ""
      const root = "https://cloud.gitlab.com/ai/v1/proxy/"
      if (model.startsWith("claude-"))
        return { package: messages, baseURL: root + "anthropic/v1", modelID: model + date }
      return { package: gitlabChat.test(model) ? chat : responses, baseURL: root + "openai/v1", modelID: model + date }
    },
  },
  watsonx: {
    fields: [
      {
        ...text("WATSONX_REGION", "Region", "The region of your watsonx.ai project. Chats go only there.", "us-south"),
        options: ["us-south", "eu-de", "eu-gb", "jp-tok", "au-syd", "ca-tor"].map((value) => ({ value, label: value })),
        custom: true,
      },
      text("WATSONX_PROJECT_ID", "Project ID", "The ID of the watsonx.ai project your chats run in."),
    ],
    host: () => "iam.cloud.ibm.com",
    signIn: (_: Account, key: string) =>
      new Request("https://iam.cloud.ibm.com/identity/token", {
        method: "POST",
        body: new URLSearchParams({ grant_type: "urn:ibm:params:oauth:grant-type:apikey", apikey: key }),
      }),
    token: oauth,
    // The Chat Completions format under IBM's own path and names. https://cloud.ibm.com/apidocs/watsonx-ai
    chat: (request: Request, body: string, account: Account) => {
      const { model, stream: _, stream_options: __, parallel_tool_calls: ___, tool_choice, ...rest } = JSON.parse(body)
      return {
        url: request.url.replace(/\/chat\/completions$/, "/chat_stream?version=2026-04-20"),
        body: JSON.stringify({
          ...rest,
          ...(typeof tool_choice === "string" ? { tool_choice_option: tool_choice } : { tool_choice }),
          model_id: model,
          project_id: account.WATSONX_PROJECT_ID,
        }),
      }
    },
    hosted: (_: string) => ({ package: chat, baseURL: "https://${WATSONX_REGION}.ml.cloud.ibm.com/ml/v1/text" }),
  },
  "sap-ai-core": {
    fields: [
      text("AICORE_API_HOST", "API address", "The AI_API_URL in your SAP AI Core service key. Chats go only there."),
      text("AICORE_AUTH_HOST", "Sign-in address", "The url in your service key. The client secret goes only there."),
      text("AICORE_CLIENT_ID", "Client ID", "The clientid in your service key. Its clientsecret is the API key."),
      text("AICORE_DEPLOYMENT_ID", "Deployment ID", "The ID of your running orchestration deployment."),
      text("AICORE_RESOURCE_GROUP", "Resource group", "The resource group of that deployment.", "default"),
    ],
    host: (account: Account) => account.AICORE_AUTH_HOST,
    signIn: (account: Account, key: string) =>
      new Request(`https://${account.AICORE_AUTH_HOST}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: account.AICORE_CLIENT_ID,
          client_secret: key,
        }),
      }),
    token: oauth,
    chat: (request: Request, body: string, account: Account) => {
      request.headers.set("ai-resource-group", account.AICORE_RESOURCE_GROUP)
      return { url: request.url.replace(/\/chat\/completions$/, "/v2/completion"), body: DiligenceSap.request(body) }
    },
    reply: DiligenceSap.reply,
    hosted: (_: string) => ({
      package: chat,
      baseURL: "https://${AICORE_API_HOST}/v2/inference/deployments/${AICORE_DEPLOYMENT_ID}",
    }),
  },
}

const find = (id: string) => (Object.hasOwn(providers, id) ? providers[id as keyof typeof providers] : undefined)

export const has = (providerID: string) => find(providerID) !== undefined

/** What setup asks for besides the key. */
export const fields = (providerID: string): Form.Fields | undefined =>
  find(providerID)?.fields as unknown as Form.Fields | undefined

export const host = (saved: Saved) => find(saved.providerID)?.host(saved.account ?? {})

/** The entrypoint, address and model ID for a catalog entry that names only an AI SDK package. */
export const hosted = (
  providerID: string,
  modelID: string,
): { package: string; baseURL: string; modelID?: string } | undefined => find(providerID)?.hosted(modelID)

// In memory only, by a digest of the account and its key.
const tokens = new Map<string, Token>()
const logins = ["authorization", "x-api-key", "x-goog-api-key", "api-key"]

/** Sends a request that passed the send check, with the short-lived token in place of the saved key where one is needed. */
export async function send(
  saved: Saved,
  key: string,
  request: Request,
  fetch: typeof globalThis.fetch,
  init: { readonly signal?: AbortSignal } = {},
) {
  const provider = find(saved.providerID)
  const account = saved.account
  if (!provider || !account) return fetch(request, { redirect: "error", ...init })
  const signal = init.signal ?? request.signal
  const id = Hash.sha256(JSON.stringify([saved.providerID, Object.entries(account).toSorted(), key]))
  const target = provider.chat(request, await request.text(), account)
  const attempt = async (): Promise<Response> => {
    const known = tokens.get(id)
    const kept = known && known.expires > Date.now() ? known : undefined
    const reply = kept ? undefined : await fetch(provider.signIn(account, key), { redirect: "error", signal })
    if (reply && !reply.ok) return refused(reply)
    const token = kept ?? Option.getOrUndefined(provider.token(await reply?.json().catch(() => undefined)))
    if (!token)
      return Response.json(
        { error: { message: `${provider.host(account)} sent no sign-in token. Nothing else was sent.` } },
        { status: 400 },
      )
    tokens.set(id, token)
    const headers = new Headers(request.headers)
    logins.forEach((name) => headers.delete(name))
    Object.entries(token.headers ?? {})
      .filter(([name]) => !logins.includes(name.toLowerCase()))
      .forEach(([name, value]) => headers.set(name, value))
    headers.set("authorization", "Bearer " + token.token)
    const response = await fetch(new Request(target.url, { method: "POST", headers, body: target.body }), {
      redirect: "error",
      signal,
    })
    if (response.ok) return "reply" in provider ? provider.reply(response) : response
    if (response.status === 401) {
      tokens.delete(id)
      // The host refused the token before it read the question, so asking again can't run it twice.
      if (kept) {
        await response.body?.cancel().catch(() => undefined)
        return attempt()
      }
    }
    const message = await response.text().catch(() => "")
    return new Response(message.replaceAll(token.token, "[redacted]"), response)
  }
  return attempt()
}

/** A failed sign-in. The reply can echo the key, so only the status is kept. IBM answers 400 to an unknown key. */
async function refused(reply: Response) {
  await reply.body?.cancel().catch(() => undefined)
  const status = reply.status === 400 ? 401 : reply.status
  const host = new URL(reply.url || "https://sign-in").host
  const advice = status === 403 ? " Your account or the key's scopes may not include this provider's AI features." : ""
  return Response.json(
    { error: { message: `The sign-in at ${host} failed (HTTP ${status}).${advice} The chat was not sent.` } },
    { status },
  )
}
