import { relayCapabilities } from "../features/relay/capabilities";
import { communityDestination } from "../features/communities/destination";
import type { PresenceActivity } from "../features/presence/activity";
import {
  liveReplayLag,
  type LiveCallbacks,
  type LiveSubscription,
} from "../features/relay/live";
import type { FollowOwn } from "./config-reader";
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

/** How long `dispose` leaves the offline presence to reach the relay: the
 * relay admits one presence per 5 seconds (`presenceSent` in live.ts), so an
 * online sent just before has to clear that wait first. */
const OFFLINE_GRACE_MS = 7000;

/** A running agent's presence: online, renewed each minute by the session,
 * until `offline`. */
function alwaysOnline() {
  let status: "online" | "offline" = "online";
  const listeners = new Set<() => void>();
  const activity: PresenceActivity = {
    status: () => status,
    visible: () => true,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: () => {},
  };
  return {
    activity,
    offline: () => {
      status = "offline";
      for (const listener of listeners) listener();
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
  const signed = await connectSignedTransport(
    signer,
    origin,
    author,
    undefined,
    liveReplayLag(info),
  );
  // The relay itself keeps the NIP-IA archive (NIP-11 `self`), which the
  // host watches for its own agent.
  // The session owns the live subscription; the host keeps a handle to it
  // for its own live-only REQs.
  let live: LiveSubscription | undefined;
  const transport = {
    ...signed,
    ...(signed.subscribe && {
      subscribe: (callbacks: LiveCallbacks) =>
        (live = signed.subscribe?.(callbacks) as LiveSubscription),
    }),
    ...relayCapabilities(info),
    archiveAuthority: author,
  };
  const presence = alwaysOnline();
  const created = createRelaySession(transport, {
    outboxStorage: memoryOutbox(),
    presenceActivity: presence.activity,
  });
  await created.restore();
  const viewer = transport.viewer;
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
    followOwn: ((filters, sink) =>
      live?.followOwn?.(filters, sink) ?? (() => {})) as FollowOwn,
    /** Says the agent is offline, then closes its connection. */
    dispose: async () => {
      presence.offline();
      await new Promise((done) => setTimeout(done, OFFLINE_GRACE_MS));
      relay.disconnect();
      created.dispose();
    },
  };
}
