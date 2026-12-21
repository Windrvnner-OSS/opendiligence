// Guardrail: two defaults that sent data to third parties stay off (issue #51).
//   - The backend's Bun runtime uploads crash reports to bun.report unless the environment the desktop gives
//     it (shell_env::service_env) sets DO_NOT_TRACK=1.
//   - Chromium upgrades DNS to DNS-over-HTTPS at the system resolver's provider (for example dns.google)
//     unless the browser engine turns automatic DNS-over-HTTPS off before it creates any request context.
// These are text checks on the lines that make each fix, compared with whitespace removed. Rewording a fix
// fails here until this check is updated to match. The installed-app owner tests check the behaviour itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const gh = !!process.env.GITHUB_ACTIONS;

const rules = [
  {
    file: "apps/desktop/src/workspace/servers/sidecar/shell_env.rs",
    within: "fn service_env(",
    must: [/\("DO_NOT_TRACK"\.to_owned\(\),"1"\.to_owned\(\),?\)/],
    why: "the backend environment must set DO_NOT_TRACK=1, or Bun uploads crash reports to bun.report",
  },
  {
    file: "apps/browser-engine/src/engine.rs",
    within: "impl EngineManager {",
    then: "pub fn new(",
    must: [/^crate::context::disable_dns_over_https\(\);/],
    why: "EngineManager::new must call crate::context::disable_dns_over_https() first, or Chromium may send DNS to dns.google",
  },
  {
    file: "apps/browser-engine/src/context/prefs.rs",
    within: "pub fn disable_dns_over_https(",
    must: [/"dns_over_https\.mode"/, /set_string\(Some\(&CefString::from\("off"\)\)\)/, /\.set_preference\(/],
    why: 'disable_dns_over_https must set the global pref "dns_over_https.mode" to "off"',
  },
];

let errors = 0;
for (const rule of rules) {
  // Without comments, so a commented-out fix counts as missing.
  const src = readFileSync(join(root, rule.file), "utf8").replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*/g, "$1");
  const body = fnBody(src, rule);
  const missing = body === undefined ? ["the function"] : rule.must.filter((re) => !re.test(body)).map(String);
  if (missing.length === 0) continue;
  errors++;
  const msg = `${rule.why} (missing ${missing.join(", ")})`;
  console.error(`  ERROR  ${rule.file}  ${msg}`);
  if (gh) console.log(`::error file=packages/desktop/${rule.file}::${msg}`);
}
console.log(`egress defaults: errors: ${errors}`);
if (errors > 0) process.exit(1);

// The body of the function named by `within` (and `then`, the next signature after it), whitespace removed.
function fnBody(src, rule) {
  let at = src.indexOf(rule.within);
  if (at >= 0 && rule.then) at = src.indexOf(rule.then, at);
  if (at < 0) return undefined;
  // The body opens at the first `{` after the closing `)` of the parameter list.
  let depth = 0;
  let i = src.indexOf("(", at);
  for (; i < src.length; i++) {
    if (src[i] === "(") depth++;
    if (src[i] === ")" && --depth === 0) break;
  }
  const open = src.indexOf("{", i);
  if (open < 0) return undefined;
  depth = 0;
  for (let end = open; end < src.length; end++) {
    if (src[end] === "{") depth++;
    if (src[end] === "}" && --depth === 0) return src.slice(open + 1, end).replace(/\s+/g, "");
  }
  return undefined;
}
