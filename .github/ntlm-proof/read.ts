import { SystemProxy } from "../../packages/cli/src/system-proxy"
console.log(process.argv[2], JSON.stringify(await SystemProxy.read()))
