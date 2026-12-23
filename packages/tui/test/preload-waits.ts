import { afterEach } from "bun:test"
import { endWaits } from "./fixture/turn"

// Kept out of preload.ts, which packages/cli-rs/parity also loads in plain scripts, where afterEach throws.
afterEach(endWaits)
