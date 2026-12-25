# North audit: what isn't in a GitHub issue

Audit of 25 December 2026. The code on `dev` at 4753c453 was compared with https://private.docs.cohere.com by reading. No real North account was used, and later changes to `dev` aren't covered. Line numbers are those of 4753c453.

Already in issues: #383, #384, #386-#389, #396, #406, #407, #415-#419. This file holds the rest.

P stands for https://private.docs.cohere.com/north. "Chat file" is `packages/core/src/plugin/provider/cohere-north-chat.ts`.

## The script

`python3 north_file_check.py` needs only Python 3.8+. It asks for the North address, an API token and a model name, and doesn't save or show the token. It asks five short questions, which count towards North usage, then deletes its made-up PDF and its hidden test conversations. A first upload may add My Files to the default agent, if an administrator turned that on.

- (a) Do uploaded files and our own tools work in one request? The design in #419 depends on it.
- (b) How many tokens does an uploaded file use, compared with pasted text?
- (c) Which fields does a citation have, and is there a page?
- (d) Does North accept `truncation_strategy` `NONE`? This doesn't show what North does when a chat is too long.

It was only run against the made-up server in `test_standin.py`, never against a real North. Typing in the address and token wasn't tested. Run the stand-in test with `NO_PROXY=127.0.0.1 python3 test_standin.py`; it leaves a `made.pdf` behind.

## Risks, not proven

- The test message for a typed model ID has `max_tokens: 1024` (`cohere-north-discovery.ts:142-147`). Reasoning is "enabled by default for models that support it" (P/reference/chat). If thinking counts towards the limit, which isn't documented, a good model could fail the test. Cohere's quickstart sends `thinking: {"type":"disabled"}`.
- An administrator setting adds My Files to the default agent on "a user's first My Files upload" (P/docs/admin/tools/configurations). Our temporary upload of scanned pages could trigger it. The setting's default isn't stated.
- The question about scanned pages sends no tool list, so North uses "agent tools" (P/reference/chat): all tools of the user's default agent are available for it.

## What North offers, and whether it works with our own tools

- **Streaming** (P/reference/chat-stream): yes, same request including `tools`. It would help #383. `stream-start` carries a `conversation_id` "if available", a handle for #384.
- **Finding a lost reply:** `/v2/conversations/{id}/messages` and `/background_tasks` can be read. Whether an API request keeps running after a lost connection isn't documented.
- **Responses API** (P/reference/open-responses-compatibility): our function tools yes. Its tool list has only the type `function`, so North's own tools would be lost.
- **Agents:** `/v1/chat` takes `agent.id`, but "If None, use agent tools", so our tool list replaces the agent's. No field found that names the default agent, so the hidden "Reply OK" lookup has no documented replacement.
- **MCP servers:** "North only supports HTTP-based MCP transports" (P/reference/mcp-development/overview). Our local file tools would need an address North can reach.
- **Libraries:** `/v1/chat` has no field for them.
- **OAuth with refresh tokens** (P/reference/auth-oauth-public-client): cleaner than reading the `authToken` cookie, but an administrator must first register the app in each North.
- **`DELETE /v1/conversations/{id}`:** could remove the hidden conversations that each request leaves behind.

## Matches the documentation

API base and Bearer login; `/v1/signin`; `/v1/users/me`; `/v2/models` fields, paging and vision flag; chat fields, `tool_choice` `REQUIRED` and `tools: []`; `visibility: hidden` instead of the deprecated `stateless`; stop reasons, usage fields, tool and elicitation states; retries only on 429 and 503 with the given delay; file upload, status, delete and Latin-only names; success codes.

## Not documented

- The `authToken` cookie, and `/login` as a fixed page.
- Answers with 502 or 504.
- A way to approve a waiting tool through the API.
- Whether the API refuses a second file of the same name. The comment at chat file:437 says it does; the documentation only describes a warning on the web page.
- That `file_ids` needs a request without a tool list, as the comments at chat file:214 and 421 say.
- How `truncation_strategy` `NONE` differs from `OFF`.
- The error code or wording for an answer blocked by guardrails, or for a chat that is too long.
