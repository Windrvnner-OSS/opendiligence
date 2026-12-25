export * as DiligenceAccount from "./account.js"

import type { Model } from "../model.js"
import { vertexEndpoint } from "../plugin/provider/google-vertex.js"
import type { Provider } from "../provider.js"
import { accountVariables, type Connection } from "./installation.js"
import { DiligenceSend } from "./send.js"
import { DiligenceSignIn } from "./sign-in.js"

export type CatalogItem = { readonly info: Provider.Info; readonly models: readonly Model.Info[] }
type Saved = Pick<Connection, "providerID" | "baseURL" | "account">

/**
 * The bundled catalog as one saved account sees it. OpenCode's address templates are filled in from what Connect saved,
 * never from this computer's environment. A model whose address needs something the account doesn't name is left out.
 */
export function fill(item: CatalogItem, saved: Saved): CatalogItem {
  const account = saved.account ?? {}
  const names: Record<string, string | undefined> = {
    AWS_REGION: account.region,
    AZURE_RESOURCE_NAME: account.resourceName,
    GOOGLE_VERTEX_PROJECT: account.project,
    GOOGLE_VERTEX_LOCATION: account.location,
    GOOGLE_VERTEX_ENDPOINT: account.location && vertexEndpoint(account.location),
    ...account,
  }
  const root = item.info.settings?.baseURL
  const address = (url: unknown) => {
    if (typeof url !== "string") return {}
    if (!url.includes("${") && DiligenceSignIn.has(saved.providerID)) return { baseURL: url }
    if (!url.includes("${")) return { baseURL: DiligenceSend.modelBase(saved, root, url) }
    return { baseURL: url.replace(/\$\{(\w+)\}/g, (variable, name: string) => names[name] ?? variable) }
  }
  // A catalog variable only fills an address. The rest, such as `region`, are settings OpenCode's packages read.
  const variables = accountVariables(root)
  const settings = Object.fromEntries(
    Object.entries(account).filter(([name]) => !variables.includes(name) && !DiligenceSignIn.has(saved.providerID)),
  )
  return {
    info: { ...item.info, settings: { ...item.info.settings, ...settings, ...address(root) } },
    models: item.models
      .map((model) =>
        model.settings?.baseURL
          ? { ...model, settings: { ...model.settings, ...address(model.settings.baseURL) } }
          : model,
      )
      .filter((model) => {
        const url = String(model.settings?.baseURL)
        const location = url.match(/\/locations\/([^/]+)/)?.[1]
        // Some Vertex models are only served from `global`. Someone who chose a region chose where deal content goes.
        return !url.includes("${") && (!location || location === account.location)
      }),
  }
}
