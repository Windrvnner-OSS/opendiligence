#!/usr/bin/env node
// Native packages are assembled from local release inputs. No version inference,
// npm resolution, cross-platform execution, or runtime component installation.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    target: { type: "string" },
    dest: { type: "string" },
    desktop: { type: "string" },
    channel: { type: "string" },
    version: { type: "string" },
  },
});
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const platform = process.platform;
const target = (platform === "win32" ? "windows" : platform) + "-" + process.arch;
const localBin = process.env.OPENCODE_RUNE_CLI_BIN;
const version = process.env.OPENCODE_CLI_VERSION;
const engines = process.env.OPENDILIGENCE_ENGINES;
const exe = platform === "win32" ? ".exe" : "";

function required(file) {
  if (!lstatSync(file).isFile() || !lstatSync(file).size) throw new Error("Missing package file " + file);
}

function requiredMacFramework(bundle) {
  const name = "Chromium Embedded Framework";
  const framework = join(realpathSync(bundle), "Contents", "Frameworks", name + ".framework");
  if (realpathSync(framework) !== framework)
    throw new Error("Expected a real CEF framework directory: " + framework);
  // The framework executable and Libraries are links through Versions/Current.
  // Resolve them in the staged copy so links into the source bundle fail too.
  for (const entry of [name, "Libraries/libcef_sandbox.dylib"]) {
    const file = realpathSync(join(framework, entry));
    if (!file.startsWith(framework + sep))
      throw new Error("CEF framework file resolves outside its bundle: " + entry);
    required(file);
  }
}

function stageBinary(bytes, destDir, version) {
  mkdirSync(destDir, { recursive: true });
  const destBin = join(destDir, "opencode-cli" + exe);
  writeFileSync(destBin, bytes, { flag: "wx" });
  if (platform !== "win32") chmodSync(destBin, 0o755);
  writeFileSync(join(destDir, "opencode-cli.version"), version + "\n", "utf8");
  return destBin;
}

if (!args.dest || args.target !== target || !/^(darwin|windows|linux)-(arm64|x64)$/.test(target))
  throw new Error("Package the native target " + target + " with --target and --dest");
if (!localBin || !isAbsolute(localBin) || !version || version !== version.trim() || (args.version && args.version !== version))
  throw new Error("Set absolute OPENCODE_RUNE_CLI_BIN and matching OPENCODE_CLI_VERSION");
if (!args.desktop) throw new Error("Pass the matching native executable with --desktop");
required(args.desktop);
required(localBin);
const pin = execFileSync(args.desktop, ["--backend-sha256"], { encoding: "utf8", timeout: 30000 }).trim();
const bytes = readFileSync(localBin);
if (createHash("sha256").update(bytes).digest("hex") !== pin)
  throw new Error("OpenDiligence backend does not match the desktop SHA-256 pin");
const staged = stageBinary(bytes, args.dest, version);
const identity = execFileSync(staged, ["--version"], { encoding: "utf8", timeout: 30000 }).trim();
if (identity !== "OpenDiligence " + version + " " + platform + "-" + process.arch)
  throw new Error("Wrong OpenDiligence service, version or architecture");
if (!engines || !isAbsolute(engines)) throw new Error("Set OPENDILIGENCE_ENGINES to the local renderer bundles");

// Each engine directory holds the native recipe's unmodified bundle and its release version.
for (const [kind, name, installer] of [
  ["browser", "Browser", "crates/browser-pane/src/installer.rs"],
  ["office", "Office", "features/office/src/engine/installer.rs"],
]) {
  const dir = join(engines, kind);
  const release = readFileSync(join(dir, "version"), "utf8").trim();
  const revision = readFileSync(join(root, installer), "utf8").match(/const (?:OFFICE_)?ENGINE_REVISION: u32 = (\d+);/)?.[1];
  if (!revision || !/^\d+\.\d+\.\d+[.-]\d+$/.test(release) || release.split(/[.-]/).pop() !== revision)
    throw new Error("Mismatched " + kind + " renderer revision");
  const mac = platform === "darwin";
  const bundle = "OpenCode " + name + " Engine" + (mac ? ".app" : "");
  const bin = join(dir, bundle, mac ? "Contents/MacOS" : "", "opencode-" + kind + "-engine" + exe);
  required(bin);
  if (kind === "browser") {
    const runtime = {
      linux: ["opencode-browser-engine-helper", "libcef.so", "icudtl.dat", "resources.pak"],
      win32: ["opencode-browser-engine.dll", "chrome_elf.dll", "libcef.dll", "icudtl.dat", "resources.pak"],
    };
    for (const file of runtime[platform] ?? []) required(join(dir, bundle, file));
  } else {
    const expected = execFileSync(staged, ["--office-sha256"], { encoding: "utf8", timeout: 30000 }).trim();
    if (createHash("sha256").update(readFileSync(bin)).digest("hex") !== expected)
      throw new Error("Rebuild the service with OPENDILIGENCE_OFFICE_SHA256 set to the final Office engine digest");
    const reported = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 30000 });
    if (!reported.startsWith("opencode-office-engine " + release.replace("-", ".") + " "))
      throw new Error("Wrong Office engine build");
  }
  const dest = join(args.dest, "engines", kind);
  mkdirSync(dest, { recursive: true });
  const stagedBundle = join(dest, bundle);
  cpSync(join(dir, bundle), stagedBundle, { recursive: true, verbatimSymlinks: true });
  if (kind === "browser" && mac) requiredMacFramework(stagedBundle);
  writeFileSync(join(dest, "version"), release + "\n");
}

// Copy Calc in the same installer transaction as the service that pins its manifest.
const calc = join(args.dest, "engines", "calc");
cpSync(join(engines, "calc"), calc, { recursive: true, verbatimSymlinks: true });
const manifest = join(calc, "manifest.json");
required(manifest);
required(join(calc, "worker.py"));
const calcPin = execFileSync(staged, ["--calc-sha256"], { encoding: "utf8", timeout: 30000 }).trim();
if (createHash("sha256").update(readFileSync(manifest)).digest("hex") !== calcPin)
  throw new Error("Rebuild the service with the final Calc manifest digest");

// Use the same pinned BetterOffice metadata that the renderer reads.
const pack = readFileSync(join(root, "crates/office-protocol/src/cjk.rs"), "utf8");
const fonts = pack.match(/const VERSION: &str = "([^"]+)"/)?.[1];
const files = [...pack.matchAll(/\("([^"]+)", ([\d_]+), "([0-9a-f]{64})"\)/g)];
if (!fonts || !files.length) throw new Error("Missing Office font manifest");
const output = join(args.dest, "engines/fonts", fonts);
mkdirSync(output, { recursive: true });
for (const [, file, size, sha] of files) {
  const data = readFileSync(join(engines, "fonts", fonts, file));
  if (data.length !== Number(size.replaceAll("_", "")) || createHash("sha256").update(data).digest("hex") !== sha)
    throw new Error("Wrong Office font file " + file);
  writeFileSync(join(output, file), data);
}
console.error("Staged " + identity + " with local browser, Office, Calc and fonts");
