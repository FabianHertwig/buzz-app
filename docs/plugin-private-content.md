# Private plugin configuration

A saved-search plugin can sync a personal filter. A calendar plugin can sync a
private display preset. Channel membership can change, so a private channel
alone cannot keep earlier revisions confidential.

On desktop, open a dedicated collection with a stable name and type through
`ctx.artifactStorage.open`. Check `collection.privateContentV1` before syncing.
Older hosts and the browser broker omit it. Keep changes local when the codec
or writer is absent, or when encryption fails. Never publish plaintext as a
fallback.

## Write a snapshot

Use a random opaque artifact UUID and a stable, non-sensitive type such as
`example.saved_filter-v1`. Both UUIDs must be lowercase, hyphenated and
non-nil. Type names have at least two dot-separated components and at most
128 ASCII bytes total. Each component matches `[a-z][a-z0-9_-]*`. Reserve
`buzz.*` for published Buzz contracts.

After checking access, prepare the exact [NIP-AR](https://github.com/block/buzz/blob/main/docs/nips/NIP-AR.md)
event for the existing configuration writer. Use the collection's declared
type. Pass `null` for the first revision or the current accepted event ID
(64 lowercase hex characters) for an update.

```ts
const codec = collection.privateContentV1
if (!codec || !session.configArtifactWriter) return
const { partition } = collection.scope
const content = await codec.seal(
  { partition, channelId, id, type, prev, content: JSON.stringify(settings) },
  signal,
)
const tags = [
  ["ar", "1"], ["d", id], ["h", channelId], ["type", type],
  ["title", "Private configuration"], ["op", prev === null ? "create" : "update"],
]
if (prev !== null) tags.push(["prev", prev])
const template = { kind: 45010, created_at: Math.floor(Date.now() / 1000), tags, content }
```

The codec returns a string and does no signing, publication or storage. Check
the current session, partition, channel permissions and relay limits before
signing and publishing. Save the signed event for retries. A conflict needs a
fresh head, reconciliation and a new seal. Never substitute a new `prev`.

## Read a snapshot

Use a complete signed event. Check current access, expected channel and ID,
and select the accepted head through relay sync. Then call
`await codec.read({ partition, event }, signal)` and validate the returned
string against your schema. An authentic historical revision can still open.
A failure means unavailable data. Preserve the last good copy.

The native host verifies the viewer's signature and exact tag set in any order,
then authenticates NIP-44 v2 ciphertext addressed to that same identity.
The encrypted envelope binds a versioned purpose, viewer, normalized community
origin, plugin ID, collection name, type, channel, artifact and previous revision.
Keep these stable across devices. Use `collection.scope.partition` verbatim.
Plugin releases and projection versions may change. Input is limited to 48 KiB
of UTF-8, the full envelope to 65,535 bytes and encoded ciphertext to 87,472
bytes. Abort, collection close, plugin disposal or a viewer or community switch
invalidates pending results. Reopen after a switch.

All tags, signer, timestamps and padded size are public to readers. Never put
private data in identifiers, titles, previews, other tags or logs. This API
protects content on the relay. It cannot protect against a compromised account,
local plaintext saved by a plugin or [trusted plugin code](plugins.md#trust)
running in the main window. Use the host's credential service for credentials.
