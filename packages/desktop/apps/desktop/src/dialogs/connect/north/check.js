// What is wrong with a page of the deployment: its HTTP status if that is an error, -1 for a login page
// on which nothing looks like North after ten seconds, or else 0.
(login) => new Promise((resolve) => {
  const status = performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0
  if (status >= 400) return resolve(status)
  const end = Date.now() + 10000
  const look = () => {
    const words = `${document.title} ${document.body?.innerText ?? ""}`
    if (!login || /\b(?:north|cohere|sso|saml|single sign[- ]?on)\b/i.test(words) || document.querySelector("input[type=password]"))
      return resolve(0)
    if (Date.now() >= end) return resolve(-1)
    setTimeout(look, 500)
  }
  look()
})
