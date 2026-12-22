// @ts-ignore Bun embeds static file imports when compiling the CLI.
import file from "./template.xlsx" with { type: "file" }

export default file
