/** Both North routes are relative to the deployment root. Never guess which part of a pasted route to remove. */
export function normalizeNorthURL(input: unknown) {
  if (typeof input !== "string") return
  const value = input.trim()
  if (!/^https:\/\/[^/]/i.test(value) || /[\\?#\s]|\/(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c/i.test(value)) return
  const url = URL.parse(value)
  if (!url || url.username || url.password || /^api\.cohere\.(ai|com)\.?$/i.test(url.hostname)) return
  const prefix = url.pathname.replace(/\/+$/, "")
  const path = prefix.replace(/%([a-f\d]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
  if (/\/(?:v[12](?:\/.*)?|chat|models|responses|chat\/completions)$/i.test(path)) return
  return url.origin + prefix
}
