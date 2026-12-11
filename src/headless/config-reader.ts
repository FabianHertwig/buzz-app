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
  if (!read || !relayAuthor) return { binding: () => binding, stop: () => {} };
  const abort = new AbortController();
  const { signal } = abort;
  const feed = sessionFeed(session, read, relayAuthor);
  const channels = createConfigChannels(session, owner, feed);
  const sync = createConfigSync(store, feed, owner, community, {
    discovery: () => void discover(),
  });
  let running: Promise<void> | undefined;
  let again = false;
  const discover = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await Promise.all([
          bindOwn(),
          bindTeams(),
          mirrorProfile().catch(warn("The agent's listing")),
        ]);
      } while (again && !signal.aborted);
    })().finally(() => {
      running = undefined;
    });
    return running;
  };
  const warn = (what: string) => (error: unknown) => {
    if (!signal.aborted) console.warn(`${what} was not read`, error);
  };
  const bindOwn = () =>
    channels
      .find("agent-config", agentSubject(agent), signal)
      .then(async (channel) => {
        const next: AgentBinding =
          channel && !channel.archived
            ? Object.fromEntries(
                (
                  [
                    ["settings", "buzz.agent.settings"],
                    ["instructions", "buzz.agent.instructions"],
                  ] as const
                ).map(([side, type]) => [
                  side,
                  {
                    mode: "synced",
                    subject: {
                      owner,
                      community,
                      subject: agent,
                      channel: channel.id,
                      type,
                    },
                  },
                ]),
              )
            : {};
        if (channel && !channel.archived)
          await sync.bind([
            { family: "agent-config", subject: agent, channel: channel.id },
          ]);
        if (signal.aborted || JSON.stringify(next) === JSON.stringify(binding))
          return;
        binding = next;
        input.changed();
      })
      .catch(warn("The agent's config channel"));
  const bindTeams = () =>
    discoverTeams({ channels, sync, read, owner, signal })
      .then((found) => {
        if (!signal.aborted)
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
    if (listing?.pubkey !== owner || listing.kind !== 30177) return;
    const wanted = profileOf(listing.content);
    if (!wanted.name) return;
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
  const stopReconnected = feed.connected(() => void discover());
  const timer = setInterval(() => void discover(), REDISCOVER_MS);
  void discover().catch(warn("The agent's config"));
  return {
    binding: () => binding,
    stop() {
      abort.abort();
      clearInterval(timer);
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
