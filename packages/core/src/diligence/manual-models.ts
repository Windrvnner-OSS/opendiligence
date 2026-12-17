export * as ManualModels from "./manual-models.js"

import { Option, Schema, Struct } from "effect"
import { Credential } from "@opencode/schema/credential"

// One Test model result at a time per installation, for the login and ID it was sent for. Like the installation it
// belongs to the process, not to a Location. A newer test or a sign-out discards it, and Connect consumes it.
export const pending = { testing: false, verified: undefined as string | undefined }

// Providers whose rows are IDs added by hand, standing in for an account list that cannot be read. They were
// approved for the chats that pick them, so automatic work such as a title's small model leaves them alone.
export const standing = new Set<string>()

const decode = Schema.decodeUnknownOption(Schema.Array(Schema.NonEmptyString))

/**
 * The exact model IDs a user added by hand to this login, in the order they were added. They live in the credential's
 * metadata, so they leave with the login and never reach another installation or account.
 */
export const read = (value: Credential.Value | undefined): readonly string[] =>
  Option.getOrElse(decode(value?.metadata?.manualModels), () => [])

/** The same key with `ids` as its saved model IDs. The key's identity does not depend on its metadata. */
export function write(value: Credential.Key, ids: readonly string[]) {
  const metadata = Struct.omit(value.metadata ?? {}, ["manualModels"])
  const next = ids.length ? { ...metadata, manualModels: Array.from(new Set(ids)) } : metadata
  return Credential.Key.make({
    type: "key",
    key: value.key,
    ...(Object.keys(next).length ? { metadata: next } : {}),
  })
}
