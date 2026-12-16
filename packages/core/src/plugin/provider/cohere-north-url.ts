/** Accept the instance or the API base. Keep deployment prefixes and reject pasted operations. */
export function normalizeNorthURL(input: unknown) {
  if (typeof input !== "string") return
  const value = input.trim()
  if (!/^https:\/\/[^/@]+(?:\/|$)/i.test(value) || /[\\?#\s\p{Cc}]/u.test(value)) return
  if (/\/(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c|%(?![a-f\d]{2})/i.test(value)) return
  const url = URL.parse(value)
  if (!url || /^api\.cohere\.(ai|com)\.*$/i.test(url.hostname)) return
  const prefix = url.pathname.replace(/\/+$/, "")
  const path = prefix.replace(/%([a-f\d]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
  if (/\/(?:v[12]|developer|api\/+api)(?:\/|$)/i.test(path)) return
  if (/\/(?:chat|models|responses|chat\/completions)(?:\/+api)?$/i.test(path)) return
  if (/\/api$/i.test(path) && !prefix.endsWith("/api")) return
  return url.origin + (prefix.endsWith("/api") ? prefix : prefix + "/api")
}
