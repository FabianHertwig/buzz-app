import { useMemo, useSyncExternalStore } from "react";
import { knownAgentPubkeys } from "../agents/known";
import { useChannelList } from "../relay/react";
import type { RelaySession } from "../relay/session";
import type { Recipient } from "../direct-messages/usePeople";

const LIMIT = 6;

/** The agents and people the viewer talked with most recently, from the
 * channels they share: DMs, chats and channels, newest activity first. No
 * store of its own: it reads the channel list and the profiles. */
export function useRecentContacts(
  session: RelaySession,
  exclude: readonly string[],
): { agents: readonly Recipient[]; people: readonly Recipient[] } {
  const list = useChannelList(session.channels);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
  );
  const library = useSyncExternalStore(
    session.agentChoices.subscribe,
    session.agentChoices.snapshot,
  );
  const excluded = exclude.join(",");
  return useMemo(() => {
    const skip = new Set([session.viewer, ...excluded.split(",")]);
    const known = knownAgentPubkeys(profiles, library);
    const agents: Recipient[] = [];
    const people: Recipient[] = [];
    const seen = new Set<string>();
    const channels = list.channels
      .filter(
        (channel) =>
          !channel.archived &&
          !channel.huddle &&
          channel.channelType !== "system" &&
          channel.lastActivityAt !== undefined,
      )
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    for (const channel of channels) {
      if (agents.length >= LIMIT && people.length >= LIMIT) break;
      // A DM's other members, or a small chat's whole roster: a big channel's
      // members aren't people the viewer talked with.
      const members =
        channel.channelType === "dm"
          ? (channel.participants ?? [])
          : (channel.members?.length ?? Infinity) <= 12
            ? (channel.members ?? [])
            : [];
      for (const pubkey of members) {
        if (skip.has(pubkey) || seen.has(pubkey)) continue;
        seen.add(pubkey);
        const profile = profiles.get(pubkey);
        if (!profile) continue;
        const agent = known.has(pubkey) || !!profile.isAgent;
        const into = agent ? agents : people;
        if (into.length >= LIMIT) continue;
        into.push({
          ...profile,
          pubkey,
          ...(agent ? { isAgent: true as const } : {}),
        });
      }
    }
    return { agents, people };
  }, [list, profiles, library, excluded, session.viewer]);
}
