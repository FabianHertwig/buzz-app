import { communityDestination } from "../features/communities/destination";
import { liveReplayLag } from "../features/relay/live";
import type { OutboxStorage, OutgoingEvent } from "../features/relay/outbox";
import { transportPartition } from "../features/relay/partition";
import { createRelaySession } from "../features/relay/session";
import {
  connectSignedTransport,
  type Signer,
} from "../features/relay/transport";

/** A single-process outbox: the host is the only writer, so it keeps its
 * pending events in memory and needs no cross-window lock. */
function memoryOutbox(): OutboxStorage {
  let rows: readonly OutgoingEvent[] = [];
  return {
    load: () => rows,
    save: (operations) => {
      rows = operations;
    },
  };
}

/** The relay's NIP-11 document, read over plain HTTP. */
export async function relayInfo(
  community: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
) {
  const response = await fetcher(communityDestination(community).url, {
    headers: { Accept: "application/nostr+json" },
    redirect: "error",
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error("Community discovery failed");
  const info: unknown = await response.json().catch(() => undefined);
  if (!info || typeof info !== "object" || Array.isArray(info))
    throw new Error("Not a Buzz community");
  return info as Record<string, unknown>;
}

/** Opens one agent's own relay session, signed and authenticated as the
 * agent, for a headless host's `connectionOf`. Its scope is the agent's own
 * partition, so reads check against the agent as viewer. */
export async function connectAgent(
  signer: Signer,
  community: string,
  signal?: AbortSignal,
) {
  const origin = communityDestination(community).url;
  const info = await relayInfo(origin, signal);
  const author =
    typeof info.self === "string" && /^[a-f0-9]{64}$/.test(info.self)
      ? info.self
      : undefined;
  if (!author) throw new Error("Relay did not advertise its identity");
  const transport = await connectSignedTransport(
    signer,
    origin,
    author,
    undefined,
    liveReplayLag(info),
  );
  const created = createRelaySession(transport, {
    outboxStorage: memoryOutbox(),
  });
  await created.restore();
  return {
    origin,
    viewer: transport.viewer ?? (await signer.getPublicKey()),
    scope: transportPartition(transport),
    session: created.session,
    dispose: () => created.dispose(),
  };
}
