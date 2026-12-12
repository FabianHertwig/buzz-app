// What one agent on buzz-agent-host reads of its owner's config (NIP-AR over
// NIP-AP channels): its own `agent-config` channel and the team channels it
// is in, followed live, and its name and picture from the owner's listing.
// The host only reads; the owner's app is the one writer.
import type { AgentConfigStore } from "../features/agents/agent-config";
import type { AgentBinding } from "../features/agents/community-config";
import { sessionFeed } from "../features/agents/community-config";
import {
  agentSubject,
  createConfigChannels,
} from "../features/agents/config-channels";
import { createConfigSync } from "../features/agents/config-sync";
import { discoverTeams, type SyncedTeam } from "../features/agents/team-config";
import type { RelaySession } from "../features/relay/session";

/** How often discovery runs again, beside each reconnect. */
export const REDISCOVER_MS = 5 * 60_000;
/** How long a burst of live changes waits before one discovery. */
export const SETTLE_MS = 1000;
/** Passes in a row the session may cancel before discovery waits for the
 * next reconnect or rediscovery, and the wait between them. */
const CANCELLED_PASSES = 3;
const CANCELLED_WAIT_MS = 500;

export type ConfigReaderInput = Readonly<{
  session: RelaySession;
  agent: string;
  owner: string;
  community: string;
  store: AgentConfigStore;
  /** The teams this agent is in, as each discovery finds them. */
  teams(found: readonly SyncedTeam[]): void;
  /** The agent's binding changed. */
  changed(): void;
  /** The name the owner's listing gives the agent, on each read. */
  named(name: string): void;
  /** Publishes the agent's `kind:0`, signed with its `auth` tag. */
  publishProfile(
    content: Record<string, unknown>,
    after: number,
  ): Promise<unknown>;
}>;

/** Starts reading; returns the agent's binding and a stop. Without NIP-AR
 * reads on this session, the agent keeps its local config. */
export function readConfig(input: ConfigReaderInput) {
  const { session, agent, owner, community, store } = input;
  const read = session.snapshotRead;
  const relayAuthor = session.relayAuthor;
  let binding: AgentBinding = {};
  if (!read || !relayAuthor)
    return {
      ready: Promise.resolve(),
      binding: () => binding,
      stop: () => {},
    };
  const abort = new AbortController();
  const { signal } = abort;
  const feed = sessionFeed(session, read, relayAuthor);
  const channels = createConfigChannels(session, owner, feed);
  const sync = createConfigSync(store, feed, owner, community, {
    discovery: () => void discover(),
    // A team's members changed: find them again.
    roster: () => settle(),
  });
  let settling: ReturnType<typeof setTimeout> | undefined;
  const settle = () => {
    clearTimeout(settling);
    settling = setTimeout(() => void discover(), SETTLE_MS);
  };
  let running: Promise<void> | undefined;
  let again = false;
  /** A read in this pass was cancelled by the session. */
  let cancelled = false;
  const discover = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      let retries = 0;
      do {
        again = false;
        cancelled = false;
        await Promise.all([
          bindOwn(),
          bindTeams(),
          mirrorProfile().catch(warn("The agent's listing")),
        ]);
        // The session cancels reads it starts over, as its first discovery
        // does: read again shortly, a few times.
        if (!cancelled || signal.aborted) retries = 0;
        else if (retries++ < CANCELLED_PASSES) {
          await pause(CANCELLED_WAIT_MS);
          again = true;
        } else console.warn("The agent's config reads keep being cancelled");
      } while (again && !signal.aborted);
    })().finally(() => {
      running = undefined;
    });
    return running;
  };
  const warn = (what: string) => (error: unknown) => {
    if (signal.aborted) return null;
    if (error instanceof DOMException && error.name === "AbortError")
      cancelled = true;
    else console.warn(`${what} was not read`, error);
    return null;
  };
  const pause = (ms: number) =>
    new Promise<void>((done) => {
      const timer = setTimeout(finish, ms);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        done();
      }
      signal.addEventListener("abort", finish, { once: true });
    });
  /** Each side's subject in `channel`. */
  const sides = (channel: string) =>
    (
      [
        ["settings", "buzz.agent.settings"],
        ["instructions", "buzz.agent.instructions"],
      ] as const
    ).map(([side, type]) => ({
      side,
      subject: { owner, community, subject: agent, channel, type },
    }));
  const setBinding = (next: AgentBinding) => {
    if (signal.aborted || JSON.stringify(next) === JSON.stringify(binding))
      return;
    binding = next;
    input.changed();
  };
  /** The agent-config channel sync follows, as `community-config.ts`
   * attaches one: an archived or replaced one is let go, and the bound
   * channel is saved, so a restart starts from its confirmed copy. */
  let own: string | undefined;
  const bindOwn = async () => {
    const channel = await channels
      .find("agent-config", agentSubject(agent), signal)
      .catch(warn("The agent's config channel"));
    // A failed lookup keeps what is bound; only an answer changes it.
    if (channel === null || signal.aborted) return;
    if (own && (own !== channel?.id || channel?.archived)) sync.unbind(own);
    own = undefined;
    if (!channel) return setBinding({});
    if (channel.archived) {
      for (const { subject } of sides(channel.id)) {
        store.rebind(subject);
        store.markBound(subject);
      }
      return setBinding({});
    }
    await sync.bind([
      { family: "agent-config", subject: agent, channel: channel.id },
    ]);
    if (signal.aborted) return;
    own = channel.id;
    for (const { subject } of sides(channel.id)) store.markBound(subject);
    setBinding(
      Object.fromEntries(
        sides(channel.id).map(({ side, subject }) => [
          side,
          { mode: "synced", subject },
        ]),
      ),
    );
  };
  /** The owner's teams as last found, so an unreadable one keeps its id. */
  let known: readonly SyncedTeam[] = [];
  const bindTeams = () =>
    discoverTeams({ channels, sync, read, owner, signal }, known)
      .then((found) => {
        if (signal.aborted) return;
        const kept = new Set(
          found.filter((team) => !team.archived).map((team) => team.channel),
        );
        for (const team of known)
          if (!kept.has(team.channel)) sync.unbind(team.channel);
        known = found;
        input.teams(found.filter((team) => team.members.includes(agent)));
      })
      .catch(warn("The agent's teams"));
  /** The owner's listing (`kind:30177`, `d` the agent) names the agent; its
   * own profile follows it, keeping the rest of that profile. */
  const mirrorProfile = async () => {
    const [listing] = await read(
      [
        {
          kinds: [30177],
          authors: [owner],
          "#d": [agent],
          limit: 1,
          consistency: "strong",
        },
      ],
      { signal },
    );
    if (
      listing?.pubkey !== owner ||
      listing.kind !== 30177 ||
      !listing.tags.some(([name, value]) => name === "d" && value === agent)
    )
      return;
    const wanted = profileOf(listing.content);
    if (!wanted.name || signal.aborted) return;
    input.named(wanted.name);
    const [current] = await read(
      [{ kinds: [0], authors: [agent], limit: 1, consistency: "strong" }],
      { signal },
    );
    const content = current?.pubkey === agent ? current.content : "{}";
    const had = profileOf(content);
    if (had.name === wanted.name && had.picture === wanted.picture) return;
    const { picture: _, ...rest } = parsed(content);
    await input.publishProfile(
      {
        ...rest,
        name: wanted.name,
        ...(wanted.picture && { picture: wanted.picture }),
      },
      current?.created_at ?? 0,
    );
  };
  // The agent added to or removed from a channel, which may be a team no
  // discovery bound yet: a just-granted one is heard only as a hint.
  const stopMembership = session.subscribeMembership(() => settle());
  // The owner's listing renaming it.
  const stopLive = session.subscribeLive(({ events }) => {
    if (
      events.some(
        (event) =>
          event.kind === 30177 &&
          event.pubkey === owner &&
          event.tags.some(([name, value]) => name === "d" && value === agent),
      )
    )
      settle();
  });
  const stopReconnected = feed.connected(() => void discover());
  const timer = setInterval(() => void discover(), REDISCOVER_MS);
  return {
    /** The first discovery, so an agent starts on its synced config. */
    ready: discover().catch(warn("The agent's config")),
    binding: () => binding,
    stop() {
      abort.abort();
      clearInterval(timer);
      clearTimeout(settling);
      stopLive();
      stopMembership();
      stopReconnected();
      sync.dispose();
    },
  };
}

const parsed = (content: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(content);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

/** The name and picture a profile or listing gives. */
export function profileOf(content: string) {
  const { name, picture } = parsed(content);
  return {
    name: typeof name === "string" ? name.trim() : undefined,
    picture: typeof picture === "string" && picture ? picture : undefined,
  };
}
