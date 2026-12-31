import { define } from "@opencode/plugin/effect/plugin"
import { Money } from "@opencode/schema/money"
import { Effect } from "effect"
import { Model } from "../model.js"
import { ModelsDev } from "../models-dev.js"

export const ModelPricingPlugin = define({
  id: "opendiligence.model-pricing",
  effect: Effect.fn(function* (ctx) {
    const modelsDev = yield* ModelsDev.Service
    const data = yield* modelsDev.get()
    let catalog: ReturnType<typeof catalogModels> | undefined
    yield* ctx.model.transform((models) => {
      for (const model of models.list()) {
        // An explicit zero and a missing rate normalized to zero are indistinguishable here.
        if (model.cost.length || !Model.isChat(model) || subscription(model.providerID)) continue
        const source = models.provider.get(model.providerID)?.sourceConnection
        if (source?.type === "credential" && source.method === "oauth") continue
        catalog ??= catalogModels(data)
        // North displays the deployment name with the provider instance appended.
        const id = model.modelID ?? model.id
        const cost = estimateCost(
          catalog,
          ...(model.providerID === "cohere-north" ? [id, model.name.replace(/ \([^()]*\)$/, "")] : [id]),
        )
        if (cost && !Model.isFree({ ...model, cost })) model.cost = cost
      }
    })
  }),
})

function subscription(provider: string) {
  return provider === "github-copilot" || provider === "opencode-go" || /-plan(?:-|$)/.test(provider)
}

function catalogModels(data: readonly ModelsDev.Snapshot[]) {
  const entries = data.flatMap((provider) =>
    provider.models.flatMap((model) => {
      if (!Model.isChat(model) || !model.cost.length || subscription(model.providerID)) return []
      return modelNameVariants(model.id, model.name).map((name) => ({
        model,
        name,
      }))
    }),
  )
  return Map.groupBy(entries, (entry) => entry.name.numbers)
}

function estimateCost(catalog: ReturnType<typeof catalogModels>, ...names: string[]) {
  const matches = modelNameVariants(...names).flatMap((query) =>
    (catalog.get(query.numbers) ?? []).map(({ model, name }) => ({
      model,
      score: nameScore(query.text, name.text),
    })),
  )
  const best = Math.max(0, ...matches.map((match) => match.score))
  if (best < 0.95) return
  const winners = [...new Set(matches.filter((match) => match.score === best).map((match) => match.model))]
  const direct = winners.filter(manufacturer)
  const rates = (direct.length ? direct : winners).filter((m) => m.cost.some((c) => c.input || c.output))
  if (rates.length === 1) return structuredClone([...rates[0].cost])
  if (rates.length) return medianCost(rates)
}

// The bundled catalog has no manufacturer field. Identify first-party listings by model family.
const makers: Record<string, string> = {
  claude: "anthropic",
  gpt: "openai",
  o: "openai",
  gemini: "google",
  gemma: "google",
  grok: "xai",
  llama: "meta",
  kimi: "moonshotai",
  glm: "zai",
  qwen: "alibaba",
  command: "cohere",
  north: "cohere",
  deepseek: "deepseek",
  minimax: "minimax",
  mimo: "xiaomi",
  muse: "meta",
  mistral: "mistral",
  ministral: "mistral",
  magistral: "mistral",
  voxtral: "mistral",
  sonar: "perplexity",
  step: "stepfun",
  mercury: "inception",
  solar: "upstage",
  codestral: "mistral",
  devstral: "mistral",
}

function manufacturer(model: Model.Info) {
  const leaf = model.id.split("/").at(-1)!.toLowerCase()
  const family = leaf.match(/^[a-z]+/)?.[0] ?? ""
  return model.providerID === makers[family]
}

function medianCost(models: Model.Info[]) {
  const sizes = new Set(models.flatMap((m) => m.cost.map((c) => c.tier?.size ?? 0)))
  return [...sizes]
    .sort((a, b) => a - b)
    .map((size) => {
      // At each threshold include the rate still in force for providers with no change there.
      const rates = models.map((model) =>
        model.cost.reduce((rate, next) =>
          next.tier && next.tier.size <= size && next.tier.size > (rate.tier?.size ?? 0) ? next : rate,
        ),
      )
      const median = (values: number[]) => {
        values.sort((a, b) => a - b)
        const mid = (values.length - 1) / 2
        return Money.USDPerMillionTokens.make((values[Math.floor(mid)] + values[Math.ceil(mid)]) / 2)
      }
      return {
        tier: size ? { type: "context" as const, size } : undefined,
        input: median(rates.map((r) => r.input)),
        output: median(rates.map((r) => r.output)),
        cache: {
          read: median(rates.map((r) => r.cache.read)),
          write: median(rates.map((r) => r.cache.write)),
        },
      }
    })
}

function modelNameVariants(...values: string[]) {
  return values.flatMap((value) => {
    const leaf = value.split("/").at(-1) ?? value
    // Bedrock adds a routing prefix and revision to the dated Anthropic model ID.
    const anthropic = leaf.replace(/^(?:[a-z]+\.)?anthropic\.(claude-.+?)(?:-v\d+:\d+)?$/i, "$1")
    const withoutQuantization = leaf.replace(
      /(?:[-_. ](?:[2-8]bit|int\d+|fp\d+|bf\d+|mxfp\d+|q[2-8]_k_[msl]|gptq|awq|gguf))+$/i,
      "",
    )
    return [...new Set([leaf, anthropic, withoutQuantization])].map(normalizeModelName).filter((name) => name.text)
  })
}

function normalizeModelName(value: string) {
  const tokens = value
    .replace(/([a-z])([0-9])/gi, "$1 $2")
    .replace(/([0-9])([a-z])/gi, "$1 $2")
    .toLowerCase()
    .replaceAll("+", " plus ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
  // Keep numeric order before sorting the words: 4.5 and 5.4 are different versions.
  return {
    numbers: tokens.filter((token) => /\d/.test(token)).join(" "),
    text: tokens.sort().join(" "),
  }
}

// Accept exact normalized names, or a one-character typo in one non-numeric
// token. Requiring the same token count and exact numeric tokens avoids
// treating a neighboring model version or parameter size as the same model.
function nameScore(left: string, right: string) {
  if (left === right) return 1
  const a = left.split(" ")
  const b = right.split(" ")
  if (a.length !== b.length) return 0
  let changed = false
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue
    if (changed || /\d/.test(a[i]) || /\d/.test(b[i]) || Math.min(a[i].length, b[i].length) < 4) return 0
    if (!oneEditApart(a[i], b[i])) return 0
    changed = true
  }
  return changed ? 0.96 : 0
}

function oneEditApart(left: string, right: string) {
  if (Math.abs(left.length - right.length) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      i++
      j++
      continue
    }
    if (++edits > 1) return false
    if (left.length > right.length) i++
    else if (left.length < right.length) j++
    else {
      i++
      j++
    }
  }
  if (i < left.length || j < right.length) edits++
  return edits === 1
}
