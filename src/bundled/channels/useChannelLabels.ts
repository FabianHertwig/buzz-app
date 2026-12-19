import { dmTeamLabel, teamDmName } from "../../features/channels/agent-dm";
import { knownAgentPubkeys } from "../../features/agents/known";
import type { AgentLibrary } from "../../features/agents/library";
import { soloAgentsOnly } from "../../features/solo/people";
import { useIdentityNames } from "../../features/identity-names/react";
import type { IdentityNameView } from "../../features/identity-names/service";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { ProfileQueries } from "../../features/relay/profile-directory";
import { selectProfiles } from "../../features/relay/profile-selection";
import { useProfileGeneration } from "../../features/relay/react";
import {
  dmNamedParticipants,
  sortParticipantNames,
} from "../../features/identity-names/participant-order";

/** What a channel list shows. Not access: an archived or hidden channel is
 * still joined. */
const listed = (channel: ChannelSummary) =>
  !channel.archived && (!channel.hidden || channel.channelType === "dm");

/** Share bounded profiles, not per-row fetches; pickers may widen the name scope.
 * `channels` are the rows a channel list shows; `joined` is every row given,
 * the archived and hidden ones too, for resolving a tab's conversation. */
type DmTeam = Readonly<{
  id: string;
  name: string;
  members: readonly string[];
}>;

/** With these, a DM of only the viewer and agents is marked `agentDm` and
 * named by the team its agents make up. */
export type AgentDmLabels = Readonly<{
  viewer: string;
  library?: AgentLibrary | undefined;
  teams: readonly DmTeam[];
}>;

export function useChannelLabels(
  roster: readonly ChannelSummary[],
  queries: ProfileQueries,
  names?: IdentityNameView,
  nameCandidates?: readonly string[],
  agentDms?: AgentDmLabels,
) {
  const resolveName = useIdentityNames(names);
  const channels = useMemo(() => roster.filter(listed), [roster]);
  const key = useMemo(
    () =>
      [...new Set(channels.flatMap((channel) => channel.participants ?? []))]
        .sort()
        .slice(0, 1024)
        .join(":"),
    [channels],
  );
  const ids = useMemo(() => (key ? key.split(":") : []), [key]);
  // This inventory includes offscreen rows and must not pin the whole base.
  // The directory already protects a bounded set of DM partners.
  const selection = useMemo(
    () => selectProfiles(queries, ids, { retain: false }),
    [queries, ids],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  // Enrich once per participant or channel-list change and after a purge.
  // Don't refill offscreen labels on each eviction: another view may need
  // that cache room. Background enrichment also skips known absences.
  const membership = useMemo(
    () =>
      roster
        .map((channel) => channel.id)
        .sort()
        .join(":"),
    [roster],
  );
  const generation = useProfileGeneration(queries);
  useEffect(() => {
    if (!membership) return;
    void generation;
    const loaded = queries.snapshot();
    const missing = ids.filter((id) => !loaded.has(id));
    if (missing.length)
      void queries.ensure(missing, "background").catch(() => {});
  }, [queries, ids, membership, generation]);
  const labelled = useRef(
    new WeakMap<
      ChannelSummary,
      {
        name: string;
        channel: ChannelSummary;
        profiles: typeof profiles;
        resolveName: typeof resolveName;
        nameCandidates: typeof nameCandidates;
        agentDms: typeof agentDms;
      }
    >(),
  );
  const agentKeys = useMemo(
    () =>
      agentDms ? knownAgentPubkeys(profiles, agentDms.library) : undefined,
    [agentDms, profiles],
  );
  const joined = useMemo(
    () =>
      roster.map((channel) => {
        if (channel.channelType !== "dm" || !channel.participants)
          return channel;
        // Roster changes keep unchanged channels; their names need no lookup.
        const previous = labelled.current.get(channel);
        if (
          previous?.profiles === profiles &&
          previous.resolveName === resolveName &&
          previous.nameCandidates === nameCandidates &&
          previous.agentDms === agentDms
        )
          return previous.channel;
        const nameOf = (id: string) =>
          resolveName(
            id,
            profiles.get(id)?.name ?? id.slice(0, 10),
            nameCandidates ?? channel.participants,
          );
        // The same agent-only test a Solo chat uses: a member whose profile
        // hasn't loaded counts as a person until it is known.
        const agents =
          !!agentDms &&
          !!agentKeys &&
          soloAgentsOnly(channel.participants, agentDms.viewer, agentKeys);
        const team =
          agents && agentDms
            ? dmTeamLabel(channel.participants, agentDms.viewer, agentDms.teams)
            : undefined;
        const name = team
          ? teamDmName(team, nameOf)
          : channel.participants.length
            ? sortParticipantNames(
                dmNamedParticipants(channel.participants, profiles).map((id) =>
                  resolveName(
                    id,
                    profiles.get(id)?.name ?? id.slice(0, 10),
                    nameCandidates ?? channel.participants,
                  ),
                ),
              ).join(", ")
            : "Notes to self";
        const result =
          previous?.name === name && !!previous.channel.agentDm === agents
            ? previous.channel
            : {
                ...channel,
                name,
                ...(agents ? { agentDm: true as const } : {}),
              };
        labelled.current.set(channel, {
          name,
          channel: result,
          profiles,
          resolveName,
          nameCandidates,
          agentDms,
        });
        return result;
      }),
    [roster, profiles, resolveName, nameCandidates, agentDms, agentKeys],
  );
  const labelledChannels = useMemo(() => joined.filter(listed), [joined]);
  return { channels: labelledChannels, joined, profiles };
}
