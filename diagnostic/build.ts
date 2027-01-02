const result = await Bun.build({
  entrypoints: ["./diagnostic/versions.ts", "./packages/cli/src/windows-versions-worker.ts"],
  format: "esm",
  target: "bun",
  splitting: true,
  minify: true,
  bytecode: true,
  compile: { target: "bun-windows-x64", outfile: process.env.DIAGNOSTIC_EXE! },
})
if (!result.success) throw new Error(result.logs.join("\n"))
console.log("diagnostic compiled")
