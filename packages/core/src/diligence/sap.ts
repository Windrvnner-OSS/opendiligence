export * as DiligenceSap from "./sap.js"
import { Option, Schema } from "effect"
import { makeParser } from "effect/encoding/Sse"

// SAP AI Core's orchestration service wraps the Chat Completions format in its own request and reply.
const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        model: Schema.String,
        messages: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
        tools: Schema.optional(Schema.Unknown),
        response_format: Schema.optional(Schema.Unknown),
        max_tokens: Schema.optional(Schema.Unknown),
        stream: Schema.optional(Schema.Unknown),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
)
const Block = Schema.Struct({ content: Schema.optional(Schema.String), signature: Schema.optional(Schema.String) })
const decodeDetails = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String), signature: Schema.optional(Schema.String) })),
)
const open = Schema.Record(Schema.String, Schema.Unknown)
const decodeEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      final_result: Schema.StructWithRest(
        Schema.Struct({
          choices: Schema.Array(
            Schema.StructWithRest(
              Schema.Struct({
                delta: Schema.optional(
                  Schema.StructWithRest(Schema.Struct({ reasoning_content: Schema.optional(Schema.Array(Block)) }), [
                    open,
                  ]),
                ),
              }),
              [open],
            ),
          ),
        }),
        [open],
      ),
    }),
  ),
)
const decodeErrors = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.NonEmptyArray(Schema.Unknown) })),
)

// SAP runs message text as a template, so `{{`, `{%` and `{#` in a document would fail or be replaced. Like SAP's
// community client, split them with a zero-width space. JSON itself never puts these characters side by side.
const escape = (json: string) => json.replace(/\{(?=[{%#])/g, "{\u200b")
// The model can repeat the split form, also spelled out inside a tool call's own JSON.
const unescape = (json: string) => json.replace(/\u200b|(?<=\{)\\{1,2}u200b/gi, "")

export function request(body: string) {
  const { model, messages, tools, response_format, max_tokens, stream: _, ...params } = decodeRequest(body)
  return JSON.stringify({
    config: {
      stream: { enabled: true },
      modules: {
        prompt_templating: {
          model: { name: model, params: { ...params, ...(max_tokens ? { max_completion_tokens: max_tokens } : {}) } },
          prompt: {
            template: messages.map(({ reasoning_details, ...message }) => ({
              ...JSON.parse(escape(JSON.stringify(message))),
              // Signed thinking goes back exactly as it came.
              ...Option.match(decodeDetails(reasoning_details), {
                onNone: () => ({}),
                onSome: (details) => ({
                  reasoning_content: details.map((detail) => ({ content: detail.text, signature: detail.signature })),
                }),
              }),
            })),
            tools,
            response_format,
          },
        },
      },
    },
  })
}

export function reply(response: Response) {
  if (!response.body) return response
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let write: (data: string) => void = () => {}
  const parser = makeParser((event) => {
    if (event._tag === "Event") write(chunk(event.data))
  })
  return new Response(
    response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) {
          write = (data) => controller.enqueue(encoder.encode(`data: ${data}\n\n`))
          parser.feed(decoder.decode(bytes, { stream: true }))
        },
      }),
    ),
    { status: response.status, headers: response.headers },
  )
}

function chunk(data: string) {
  const errors = Option.getOrUndefined(decodeErrors(data))
  if (errors) return JSON.stringify({ error: errors.error[0] })
  const event = Option.getOrUndefined(decodeEvent(data))
  // Errors and [DONE] are already in the format the chat reads.
  if (!event) return data
  return JSON.stringify({
    ...event.final_result,
    choices: event.final_result.choices.map((choice) => {
      if (!choice.delta) return choice
      const { reasoning_content, ...delta } = choice.delta
      return {
        ...choice,
        delta: {
          ...JSON.parse(unescape(JSON.stringify(delta))),
          ...(reasoning_content && {
            reasoning_details: reasoning_content.map((block, index) => ({
              type: "reasoning.text",
              text: block.content,
              signature: block.signature,
              index,
            })),
          }),
        },
      }
    }),
  })
}
