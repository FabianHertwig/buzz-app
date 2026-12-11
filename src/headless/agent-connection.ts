import { communityDestination } from "../features/communities/destination";
import { liveReplayLag } from "../features/relay/live";
import type { RelayData, RelaySnapshot } from "../features/relay/service";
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
  const viewer = transport.viewer ?? (await signer.getPublicKey());
  const scope = transportPartition(transport);
  // The session reconnects its socket by itself, so it stays ready until the
  // host disconnects it.
  let snapshot: RelaySnapshot = {
    status: "ready",
    generation: 1,
    origin,
    viewer,
    scope,
    session: created.session,
  };
  const changes = new Set<() => void>();
  const relay: RelayData = {
    snapshot: () => snapshot,
    subscribe: (listener) => {
      changes.add(listener);
      return () => changes.delete(listener);
    },
    retry: () => {},
    tryAgain: () => {},
    disconnect: () => {
      snapshot = { ...snapshot, status: "disconnected" };
      for (const listener of changes) listener();
    },
    clearCache: () => created.clearCache(),
  };
  return {
    origin,
    scope,
    session: created.session,
    relay,
    dispose: () => {
      relay.disconnect();
      created.dispose();
    },
  };
}
