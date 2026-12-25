import { expect, test } from "bun:test"
import { DiligenceSap } from "@opencode/core/diligence/sap"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Variant } from "@opencode/core/variant"

const stream = (text: string, size: number) => {
  const bytes = new TextEncoder().encode(text)
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size))
        controller.close()
      },
    }),
  )
}
const rows = (text: string) => text.split("\n\n").filter(Boolean)
const result = (delta: object) => ({ request_id: "r", final_result: { id: "1", choices: [{ index: 0, delta }] } })

test("a chat goes out in SAP's format with every value kept", () => {
  const template = DiligenceSap.request(
    JSON.stringify({
      model: "gpt-5.5",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 500,
      reasoning_effort: "high",
      tool_choice: "auto",
      tools: [{ type: "function", function: { name: "read" } }],
      messages: [
        { role: "user", content: "Fill {{?name}}, {% if %} and {# note #} in {a: {b: 1}}" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: '{"path":"{{x}}"}' } }],
          reasoning_details: [{ type: "reasoning.text", text: "why {{x}}", signature: "signed", index: 0 }],
        },
      ],
    }),
  )
  expect(JSON.parse(template)).toEqual({
    config: {
      stream: { enabled: true },
      modules: {
        prompt_templating: {
          model: {
            name: "gpt-5.5",
            params: {
              stream_options: { include_usage: true },
              max_completion_tokens: 500,
              reasoning_effort: "high",
              tool_choice: "auto",
            },
          },
          prompt: {
            tools: [{ type: "function", function: { name: "read" } }],
            template: [
              { role: "user", content: "Fill {\u200b{?name}}, {\u200b% if %} and {\u200b# note #} in {a: {b: 1}}" },
              {
                role: "assistant",
                content: "",
                tool_calls: [
                  { id: "1", type: "function", function: { name: "read", arguments: '{"path":"{\u200b{x}}"}' } },
                ],
                reasoning_content: [{ content: "why {{x}}", signature: "signed" }],
              },
            ],
          },
        },
      },
    },
  })
})

test("a reply comes back as Chat Completions however the network splits it", async () => {
  const text = [
    result({ content: "", reasoning_content: [{ content: "näher", signature: "signed" }] }),
    result({ content: "{\u200b{x}} é" }),
    result({ content: 'say "\\u200b"' }),
    result({ content: "", tool_calls: [{ index: 0, function: { arguments: '{"a":"{\\u200b{x}}"}' } }] }),
  ]
    .map((row) => `data: ${JSON.stringify(row)}\n\n`)
    .join("")
  for (const size of [1, 7, 10_000]) {
    const deltas = rows(await DiligenceSap.reply(stream(text + "data: [DONE]\n\n", size)).text())
    expect(deltas.pop()).toBe("data: [DONE]")
    expect(deltas.map((row) => JSON.parse(row.slice(6)).choices[0].delta)).toEqual([
      { content: "", reasoning_details: [{ type: "reasoning.text", text: "näher", signature: "signed", index: 0 }] },
      { content: "{{x}} é" },
      { content: 'say "\\u200b"' },
      { content: "", tool_calls: [{ index: 0, function: { arguments: '{"a":"{{x}}"}' } }] },
    ])
  }
})

test("an error inside a reply is passed on, one or several", async () => {
  const error = { request_id: "r", code: 500, message: "Model failed", location: "LLM Module" }
  for (const sent of [error, [error, error]])
    expect(await DiligenceSap.reply(stream(`data: ${JSON.stringify({ error: sent })}\n\n`, 9)).text()).toBe(
      `data: ${JSON.stringify({ error })}\n\n`,
    )
})

test("a thinking level goes out as the model parameters SAP's own client sends", () => {
  const levels = (id: string, support: Variant.Support) =>
    Variant.resolve(
      {
        ...Model.Info.default(Provider.ID.make("sap-ai-core"), Model.ID.make(id)),
        package: "@opencode/ai/providers/openai-compatible",
      },
      [support],
    ).map((level) => ({ ...level }))
  expect(levels("gpt-5.5", { type: "effort", values: ["high"] })).toEqual([
    { id: Model.VariantID.make("high"), body: { reasoning_effort: "high" } },
  ])
  expect(levels("anthropic--claude-4.6-opus", { type: "effort", values: ["high"] })).toEqual([
    {
      id: Model.VariantID.make("high"),
      body: {
        additionalModelRequestFields: {
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: "high" },
        },
      },
    },
  ])
})
