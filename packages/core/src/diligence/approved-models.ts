export * as ApprovedModels from "./approved-models.js"
import type { Model } from "../model.js"
import type { Snapshot } from "../models-dev.js"

/**
 * The bundled catalog, brought up to date from a refreshed one that can't change where requests go or what they carry.
 * Providers stay as bundled. A model is taken only at a package and address its provider already uses in the bundled
 * catalog, with settings, headers and body fields it already uses there, or ones that only set its effort or speed.
 * A bundled model that moved stays as it was.
 */
export const approve = (bundled: readonly Snapshot[], refreshed: readonly Snapshot[]): readonly Snapshot[] =>
  bundled.map((own) => {
    const latest = refreshed.find((provider) => provider.info.id === own.info.id)
    if (!latest) return own
    const known = [...own.models, ...(own.speeds ?? [])]
    const routes = new Set(known.map((model) => route(own, model)))
    const fields = new Set([...EFFORT_AND_SPEED, ...known.flatMap(requestFields)])
    const merge = (before: readonly Model.Info[], after: readonly Model.Info[]) => {
      const previous = new Map(before.map((model) => [model.id, model]))
      const accepted = after.flatMap((model) => {
        const address = route(latest, model)
        const same = previous.get(model.id)
        const next = route(own, model) === address ? model : explicit(latest, model)
        return route(own, next) === address &&
          (same ? address === route(own, same) : routes.has(address)) &&
          requestFields(next).every((field) => fields.has(field))
          ? [next]
          : []
      })
      const updated = new Map(accepted.map((model) => [model.id, model]))
      return [
        ...before.map((model) => updated.get(model.id) ?? model),
        ...accepted.filter((model) => !previous.has(model.id)),
      ]
    }
    return {
      ...own,
      models: merge(own.models, latest.models),
      ...(own.speeds || latest.speeds
        ? { speeds: merge(own.speeds ?? own.models, latest.speeds ?? latest.models) }
        : {}),
      ...(latest.subscriptions ? { subscriptions: latest.subscriptions } : {}),
    }
  })

// How hard or how fast a model works. These change neither where a request goes nor what it carries.
const EFFORT_AND_SPEED = [
  "settings.reasoningEffort",
  "settings.effort",
  "settings.speed",
  "settings.serviceTier",
  "body.speed",
  "body.service_tier",
]

const route = (provider: Snapshot, model: Model.Info) =>
  JSON.stringify([model.package ?? provider.info.package, model.settings?.baseURL ?? provider.info.settings?.baseURL])

// Each list says once what most of a provider's models share, so the refreshed one can leave out something else.
const explicit = (provider: Snapshot, model: Model.Info): Model.Info => {
  const baseURL = model.settings?.baseURL ?? provider.info.settings?.baseURL
  return {
    ...model,
    package: model.package ?? provider.info.package,
    settings: baseURL === undefined ? model.settings : { ...model.settings, baseURL },
  }
}

// A new field could turn on something the provider runs itself, such as a web search. `route` checks the address.
const requestFields = (model: Model.Info) =>
  [model, ...(model.variants ?? [])].flatMap((part) =>
    (["settings", "headers", "body"] as const).flatMap((kind) =>
      Object.keys(part[kind] ?? {})
        .map((name) => `${kind}.${name}`)
        .filter((name) => name !== "settings.baseURL" || part !== model),
    ),
  )
