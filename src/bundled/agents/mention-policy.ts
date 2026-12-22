import { knownAgentPubkeys } from "../../features/agents/known";
import type { Agent, Agents } from "../../features/agents/types";
import type {
  MinimizationPolicy,
  OutgoingTitlePolicy,
} from "../../features/conversation/contracts";
import type { RelaySession } from "../../features/relay/session";
import { soloHasPeople } from "../../features/solo/people";

const id = "shared-channel-mentions";

export function outgoingMentionPolicy(
  agents: Pick<Agents, "find">,
  currentSession: () => RelaySession,
): OutgoingTitlePolicy {
  return {
    id,
    async requestTitle({ scope, viewer, channelId, recipients, signal }) {
      const session = currentSession();
      if (session.scope !== scope || session.viewer !== viewer) return false;

      // The host owns the deadline. After each shared directory read, check
      // the session, settings and roster again before using the result.
      const tried = new Set<string>();
      while (!signal.aborted && currentSession() === session) {
        const optedIn = recipients.some((key) => {
          const agent = agents.find(key);
          return (
            agent?.owner === viewer && agent.sharedChannels?.minimizeMentions
          );
        });
        if (!optedIn) return false;
        const members = session.channels
          .list()
          .channels.find((item) => item.id === channelId)?.members;
        if (!members?.length) return false;

        const profiles = session.profiles.snapshot();
        const known = knownAgentPubkeys(
          profiles,
          session.agentChoices.snapshot(),
        );
        if (soloHasPeople(members, viewer, profiles, known)) return true;

        const unnamed = session.profiles.unnamed?.();
        const missing: string[] = [];
        for (const key of members) {
          if (
            key === viewer ||
            known.has(key) ||
            profiles.has(key) ||
            unnamed?.has(key) ||
            tried.has(key)
          )
            continue;
          tried.add(key);
          missing.push(key);
          if (missing.length === 32) break;
        }
        if (!missing.length) return false;
        await session.profiles.ensure(missing);
      }
      return false;
    },
  };
}

export function mentionPolicy(
  agents: Pick<Agents, "subscribe" | "find" | "snapshot">,
): MinimizationPolicy {
  // Timers, activity and other agent updates don't affect the timeline.
  const preferences = (list: readonly Agent[]) =>
    new Map(
      list.map(({ pubkey, owner, sharedChannels }) => [
        pubkey,
        {
          owner,
          minimize: !!sharedChannels?.minimizeMentions,
          expand: !!sharedChannels?.keepExpandedForOwner,
        },
      ]),
    );
  return {
    id,
    subscribe(listener) {
      let previous = preferences(agents.snapshot().agents);
      return agents.subscribe(() => {
        const next = agents.snapshot().agents;
        if (
          previous.size === next.length &&
          next.every(({ pubkey, owner, sharedChannels }) => {
            const old = previous.get(pubkey);
            return (
              old?.owner === owner &&
              old.minimize === !!sharedChannels?.minimizeMentions &&
              old.expand === !!sharedChannels?.keepExpandedForOwner
            );
          })
        )
          return;
        previous = preferences(next);
        listener();
      });
    },
    keepExpanded: ({ layout, message, viewer }) =>
      layout === "timeline" &&
      !!message.threadTitle &&
      !!viewer &&
      message.authorId === viewer &&
      message.mentions.some((key) => {
        const agent = agents.find(key);
        return (
          agent?.owner === viewer &&
          !!agent.sharedChannels?.minimizeMentions &&
          agent.sharedChannels.keepExpandedForOwner
        );
      }),
  };
}
