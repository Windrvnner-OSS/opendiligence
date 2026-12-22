// Presses the login page's single sign-on control when exactly one is clear. Resolves to true once
// pressed, and to false when the choice is the user's: nothing or several matched, the form still
// needs an answer, or they already started. Run again on the same page, it only looks briefly.
new Promise((resolve) => {
  const key = Symbol.for("opendiligence.north.sso")
  const again = key in window
  const user = (window[key] ??= { started: false })
  if (!again)
    for (const type of ["pointerdown", "keydown"])
      addEventListener(type, (event) => event.isTrusted && (user.started = true), { capture: true, passive: true })

  const sso = "(?:sso|saml|single sign[- ]?on|identity provider)"
  // "Sign in with your company SSO", but not "Sign in with email instead of SSO".
  const words = "(?:(?!(?:or|and|of|than|not|no|instead|without)\\b)[\\w&.'’-]+ ){0,3}"
  const action = new RegExp(`^(?:(?:sign|log)[- ]?in|continue|proceed) (?:with|using|via|through) ${words}${sso}$`, "i")
  // Short enough to also name a help page, so links don't count.
  const label = new RegExp(`^(?:(?:use|company|corporate|enterprise|work|saml) )?${sso}(?: (?:sign|log)[- ]?in)?$`, "i")

  const name = (el) =>
    ((el.matches("input") ? el.value : el.innerText.trim()) || el.getAttribute("aria-label") || "")
      .replace(/\(sso\)/i, "")
      .replace(/\s+/g, " ")
      .replace(/[^\p{L}\p{N}]+$/u, "")
      .trim()
  const usable = (el) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getClientRects().length > 0 &&
    !el.matches(":disabled, [aria-disabled=true]") &&
    !el.closest("[inert]")
  const find = () => {
    const matches = [
      ...document.querySelectorAll("button, a[href], [role=button], input[type=submit], input[type=button]"),
    ].filter((el) => usable(el) && (action.test(name(el)) || (!el.matches("a:not([role=button])") && label.test(name(el)))))
    // A button inside a link is one control. The press reaches both from the inner one.
    const controls = matches.filter((el) => !matches.some((other) => other !== el && el.contains(other)))
    return controls.length === 1 ? controls[0] : undefined
  }
  const unanswered = (el) =>
    el.type === "submit" && !el.formNoValidate && el.form && !el.form.noValidate && el.form.matches(":invalid")

  const end = Date.now() + (again ? 1000 : 10000)
  const look = (previous) => {
    if (user.started) return resolve(false)
    const control = find()
    // Seen twice, so a page that is still being built doesn't get pressed on its first match.
    if (control && control === previous) {
      if (unanswered(control)) return resolve(false)
      control.click()
      return resolve(true)
    }
    if (Date.now() >= end) return resolve(false)
    setTimeout(() => look(control), 300)
  }
  look()
})
