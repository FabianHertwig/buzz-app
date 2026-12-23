import { useProfileGeneration } from "../../features/relay/react";
import { TeamMentionAvatars } from "./TeamMentionAvatars";
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTeamMentions } from "./use-team-mentions";
import {
  groupHandleQuery,
  spaceGroup,
  useGroupMentions,
} from "./use-group-mentions";
import { MENTION_ROWS, useMentionChoices } from "./use-mention-choices";
import type {
  CompletionEdit,
  CompletionPending,
  ComposerCompletionProps,
} from "../../features/conversation/contracts";
import type { ComposerSession } from "../../features/messages/composer-session";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import {
  outsideMentionDetail,
  remoteMentionDetail,
} from "./mention-candidates";
import {
  directMessageAddsAgents,
  FixedDirectMessage,
  outsideMentionReferences,
} from "../../features/messages/mention-admission";
import { matchesMentionQuery, pendingMentionQuery } from "./mention-query";
import {
  channelMember,
  continuedMention,
  matchingMentions,
  withTeams,
} from "./mention-ranking";
import { resolveSpaceMention } from "./resolve-space-mention";
import {
  GroupMentionsContext,
  SelectedMentionContext,
  ToolbarAgentsContext,
} from "../../features/messages/selected-mention-context";
import { DraftMentionRoster } from "../../features/messages/draft-mention-roster";
import { mentionTerminator } from "../../features/messages/mention-draft";
import { chipLabel } from "../../features/messages/composer-token";
import { AgentsContext } from "../../features/agents/react";
import { avatarMedia } from "../../shared/avatar-source";
import {
  PROFILE_CACHE_BASE,
  profileRosterRoom,
} from "../../features/relay/budget";

// Demand bookkeeping only, not another profile cache. Missing names do not issue
// the same network request on every query keystroke; explicit retry remains available.
// `failed` outlives the per-keystroke mount: a failed read stays reported, with
// Retry, until a later read of those names succeeds or the demand resets.
type Demand = {
  generation: number;
  evictions: number;
  cancelledReads: number;
  limit: number;
  pending: number;
  ids: Set<string>;
  failed: Set<string>;
};
const demands = new WeakMap<ComposerSession, Demand>();
const failureListeners = new WeakMap<ComposerSession, Set<() => void>>();
function settle(
  session: ComposerSession,
  demand: Demand,
  ids: readonly string[],
  failed: boolean,
) {
  // A reset demand starts over; its old outcome is stale.
  if (demands.get(session) !== demand) return;
  // Don't restart on evictions from this read. At capacity, a page can trade
  // one roster name for another without making any room for the rest.
  if (--demand.pending === 0)
    demand.evictions = session.profiles.evictions?.() ?? 0;
  for (const id of ids) {
    // A batch that failed may still have answered for some of its names.
    if (failed && !session.profiles.snapshot().has(id)) demand.failed.add(id);
    else demand.failed.delete(id);
  }
  for (const listener of failureListeners.get(session) ?? []) listener();
}
/** `@.name`: the same choices, picked as names that won't be notified. */
export function QuietMentionCompletion(props: ComposerCompletionProps) {
  return <MentionCompletion {...props} quiet />;
}
const noSubscription = () => () => {};
const noGroups: ReturnType<typeof useGroupMentions> = [];

export function MentionCompletion({
  session,
  scope,
  channelId,
  threadRootId,
  inviteAgents,
  query,
  publish,
  quiet = false,
}: ComposerCompletionProps & { quiet?: boolean }) {
  // The host remounts this provider on every keystroke. One `@` token in one
  // composer is the chooser lifetime that keeps the last directory page.
  const model = useMentionChoices(
    session,
    channelId,
    inviteAgents,
    query.query,
    JSON.stringify(["inline", scope, channelId, threadRootId, query.start]),
  );
  const { profiles, agents, channel, list, choices } = model;
  const teams = useTeamMentions(
    session,
    channelId,
    inviteAgents,
    query.query,
    model,
  );
  // A group is notified, so `@.` never offers one.
  const matchingGroups = useGroupMentions(session, query.query);
  const groups = quiet ? noGroups : matchingGroups;
  const groupsAllowed = useContext(GroupMentionsContext) && !quiet;
  // The group read is separate from names: until it lands, an exact handle
  // may still name a group, so Space holds it rather than typing text.
  // A relay without group mentions has a directory that never loads.
  const groupDirectory =
    groupsAllowed && session.groupMentions?.available
      ? session.groupMentions
      : undefined;
  const groupsLoadingNow = () => {
    const status = groupDirectory?.snapshot().status;
    return status === "idle" || status === "loading";
  };
  const groupsLoading = useSyncExternalStore(
    groupDirectory?.subscribe ?? noSubscription,
    groupsLoadingNow,
    groupsLoadingNow,
  );
  const selected = useContext(SelectedMentionContext);
  const toolbar = useContext(ToolbarAgentsContext);
  const roster = useContext(DraftMentionRoster);
  const community = useContext(AgentsContext);
  const draftRoster = roster?.recipients;
  const members = draftRoster?.map((p) => p.pubkey) ?? channel?.members ?? [];
  const memberKey = members.join(":");
  const parentAdmission = !!channel && channel.channelType !== "solo";
  // A DM adds the agents tagged in it; its people stay references.
  const fixed = useContext(FixedDirectMessage);
  const addsAgents = directMessageAddsAgents(session, channel, fixed);
  // The shared budget is append-only for this query, including late teams and
  // directory people. Neither source may displace an already displayed choice.
  const shown = useRef<{
    session: ComposerSession;
    key: string;
    ids: string[];
  }>(undefined);
  const [attempt, retry] = useState(0);
  const handledAttempt = useRef(0);
  // A failed read reports only names still unresolved: a member loaded since
  // (by any reader) or known unnamed, or one no longer in the roster, is not.
  const error = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        const listeners = failureListeners.get(session) ?? new Set();
        failureListeners.set(session, listeners);
        listeners.add(listener);
        const unsubscribe = session.profiles.subscribe(listener);
        return () => {
          listeners.delete(listener);
          unsubscribe();
        };
      },
      [session],
    ),
    () => {
      const failed = demands.get(session)?.failed;
      if (draftRoster || !failed?.size) return false;
      const loaded = session.profiles.snapshot();
      const unnamed = session.profiles.unnamed?.();
      return members.some(
        (key) => failed.has(key) && !loaded.has(key) && !unnamed?.has(key),
      );
    },
  );
  const profileGeneration = useProfileGeneration(session.profiles);
  // A shrink already notifies through evictions(), which includes cancellations.
  const readEvictions = () => session.profiles.evictions?.() ?? 0;
  const evictions = useSyncExternalStore(
    session.profiles.subscribe,
    readEvictions,
    readEvictions,
  );
  useEffect(() => {
    if (draftRoster) return;
    session.channels.ensureList();
    // An open channel reserves room for its whole roster (ConversationChannel).
    // The base stays free for names outside this roster.
    const cacheLimit = session.profiles.limit?.() ?? PROFILE_CACHE_BASE;
    const limit = profileRosterRoom(cacheLimit);
    // A shrink can cancel an active read even if the limit returns to its
    // previous value. Unlike cache churn, cancellation invalidates in-flight
    // demand and must survive settle() absorbing the combined eviction count.
    const cancelledReads = session.profiles.cancelledReads?.() ?? 0;
    let demand = demands.get(session);
    if (
      demand?.generation !== profileGeneration ||
      demand.limit !== cacheLimit ||
      demand.cancelledReads !== cancelledReads ||
      (!demand.pending && demand.evictions < evictions)
    ) {
      demand = {
        generation: profileGeneration,
        evictions,
        cancelledReads,
        limit: cacheLimit,
        pending: 0,
        ids: new Set(),
        failed: new Set(),
      };
      demands.set(session, demand);
      for (const listener of failureListeners.get(session) ?? []) listener();
    }
    const requested = demand.ids;
    // A member a completed read found no profile for stays known unnamed, so
    // reopening the menu does not read it again; Retry does.
    const unnamed = session.profiles.unnamed?.();
    const roster = memberKey.split(":").filter(Boolean);
    // Only this roster's earlier requests use its allowance: another channel's
    // members must not stop this one from loading.
    const asked = roster.filter((id) => requested.has(id)).length;
    const explicit = attempt !== handledAttempt.current;
    handledAttempt.current = attempt;
    const ids = roster
      .filter((id) => explicit || (!requested.has(id) && !unnamed?.has(id)))
      .slice(0, explicit ? limit : Math.max(0, limit - asked));
    if (!ids.length) return;
    for (const id of ids) requested.add(id);
    // Retry is explicit: a foreground read rereads known absences. The
    // outcome belongs to the session's demand, not this keystroke's mount.
    const current = demand;
    current.pending++;
    void session.profiles
      .ensure(ids, explicit ? "foreground" : "background")
      .then(
        () => settle(session, current, ids, false),
        () => settle(session, current, ids, true),
      );
  }, [session, memberKey, attempt, draftRoster, profileGeneration, evictions]);
  useEffect(() => {
    const members = memberKey ? memberKey.split(":") : [];
    const admitted =
      matchesMentionQuery(
        query.query,
        // Both rules need a name that starts with the query.
        [
          ...matchingMentions(model.candidates, query.query),
          ...choices,
        ].flatMap((c) => [...c.aliases, c.label]),
      ) ||
      (teams.names.length > 0 &&
        matchesMentionQuery(query.query, teams.names)) ||
      groups.length > 0;
    // A one-to-one DM's other member gets every message there, and the Solo
    // toolbar's agents every message sent with them picked, so they can't be
    // named quietly; nor can you, or a team.
    const partner =
      channel?.channelType === "dm" && channel.members?.length === 2
        ? channel.members.find((key) => key !== session.viewer)
        : roster?.partner;
    const matching = !admitted
      ? []
      : quiet
        ? choices.filter(
            ({ recipient }) =>
              recipient.pubkey !== session.viewer &&
              recipient.pubkey !== partner &&
              !toolbar.includes(recipient.pubkey),
          )
        : choices;
    const matchingTeams = admitted && !quiet ? teams.choices : [];
    const membershipMissing =
      !draftRoster && (!inviteAgents || !!channel) && !channel?.members;
    const membershipError = !draftRoster && list.error;
    // A multi-word query that continues no known name is prose, not a search.
    if (
      !admitted &&
      !model.pending &&
      !model.directory.loading &&
      !model.directory.error
    ) {
      const withdraw = publish({ items: [] });
      return () => {
        if (withdraw) withdraw();
      };
    }
    // Each shown row asks; one pass instead of one scan per row.
    const memberKeys = new Set(members);
    const available = [
      ...matching.map(
        ({
          recipient,
          label,
          elsewhere,
          disabled,
          otherName,
          agent,
          execution,
        }) => {
          const detail = quiet
            ? [
                otherName,
                memberKeys.has(recipient.pubkey)
                  ? undefined
                  : channel?.channelType === "dm"
                    ? "not in this DM"
                    : "not in this channel",
                "won't be notified",
              ]
                .filter(Boolean)
                .join(" · ")
            : (disabled ??
              // The other verified name sits beside the detail.
              ([
                otherName,
                remoteMentionDetail(execution),
                model.managedBy.get(recipient.pubkey),
                memberKeys.has(recipient.pubkey)
                  ? undefined
                  : inviteAgents &&
                      !outsideMentionReferences(
                        channel,
                        agents.identities,
                        recipient.pubkey,
                      )
                    ? parentAdmission
                      ? "Adds to channel"
                      : "Adds to chat"
                    : outsideMentionDetail(
                        channel,
                        elsewhere,
                        agent && addsAgents,
                      ),
              ]
                .filter(Boolean)
                .join(" · ") ||
                undefined));
          return {
            // No one is added or notified, so nothing here can refuse them.
            ...(quiet ? {} : { disabled }),
            // Every key that ends a typed name selects only the exact name.
            canSelect: (key: string) =>
              (quiet || !mentionTerminator(key) || !teams.blocksSpace) &&
              model.canSelect(recipient.pubkey, mentionTerminator(key)),
            id: recipient.pubkey,
            label,
            agent,
            ...(detail ? { detail } : {}),
            preview: (
              <Avatar
                alt=""
                fallback={label}
                src={avatarMedia(
                  profiles.get(recipient.pubkey)?.picture ??
                    model.directory.people.find(
                      (person) => person.pubkey === recipient.pubkey,
                    )?.picture,
                  session.media,
                )}
                size="default"
                shape={agent ? "squircle" : "circle"}
              />
            ),
            // An agent tag stops a DM send whose profile check fails.
            edit: {
              mention: {
                ...recipient,
                ...(agent ? { agent: true as const } : {}),
                ...(quiet ? { quiet: true as const } : {}),
              },
            },
          };
        },
      ),
      ...matchingTeams.map((team) => ({
        id: team.id,
        label: team.name,
        detail: team.detail,
        disabled: team.disabled,
        canSelect: team.canSelect,
        preview: (
          <TeamMentionAvatars session={session} recipients={team.recipients} />
        ),
        // One chip for the team; a name no chip can hold stays one per agent.
        edit: team.disabled
          ? { text: `@${team.name}` }
          : chipLabel(team.name)
            ? { mentions: team.recipients, team: team.name }
            : { mentions: team.recipients },
      })),
      // A mentionable group: one chip carrying the group, which send tags.
      ...(admitted ? groups : []).map((group) => ({
        id: `group:${group.id}`,
        label: `@${group.handle}`,
        detail: `${group.name} · ${group.members.length} ${
          group.members.length === 1 ? "person" : "people"
        }`,
        preview: (
          <TeamMentionAvatars
            session={session}
            recipients={group.members.map((pubkey) => ({ pubkey, name: "" }))}
          />
        ),
        // A host edit only bundled providers may publish (HostCompletionEdit).
        edit: {
          groupMention: { id: group.id, handle: group.handle },
        } as unknown as CompletionEdit,
      })),
    ];
    const key = JSON.stringify([
      channelId,
      inviteAgents,
      query.start,
      query.query,
    ]);
    const ids =
      shown.current?.session === session && shown.current.key === key
        ? shown.current.ids
        : [];
    const known = new Set(ids);
    // Teams ready at first publication take their ranked place among the
    // choices within the cap, so on a bare `@` they and your own agents lead.
    // Once shown, the budget is append-only, regardless of which source
    // arrives next; new rows keep that order among themselves.
    // Groups rank by handle among the teams, so a matching group isn't
    // pushed past the cap by people.
    const ranked = withTeams(
      matching,
      [
        ...matchingTeams.map((team) => ({ id: team.id, name: team.name })),
        ...(admitted ? groups : []).map((group) => ({
          id: `group:${group.id}`,
          name: group.handle,
        })),
      ],
      (team) => team.name,
      query.query,
    ).map((row) => ("team" in row ? row.team.id : row.choice.recipient.pubkey));
    const next = [...ids, ...ranked.filter((id) => !known.has(id))].slice(
      0,
      MENTION_ROWS,
    );
    shown.current = { session, key, ids: next };
    const byId = new Map(available.map((item) => [item.id, item]));
    // Every input a group's Space decision reads: members and their names,
    // the people directory, saved teams and the group directory. While any is
    // still arriving, an exact handle that is or may be a group's is held for
    // the resolver, which waits for the same inputs, instead of being typed.
    const groupEvidencePending =
      model.pending ||
      !!model.missingNames ||
      model.directory.loading ||
      teams.loading ||
      groupsLoading;
    const handle = query.query.trim().toLowerCase();
    const groupCandidate =
      !!groupDirectory &&
      groupHandleQuery(handle) &&
      (groupsLoading ||
        groups.some((group) => group.handle.toLowerCase() === handle));
    // Space is undecided, not declined, only while evidence is still arriving:
    // members, names or agents loading, or the directory search waiting or
    // running. Then the host may hold the name and let the resolver apply
    // section 5 once the choice set is known. A known longer name that blocks
    // the query whatever else arrives declines Space: the next word may
    // complete that longer name, so Space stays prose and the query open. The
    // known set is every candidate the chooser has, not only the shown rows:
    // members or roster, offered agents and the directory rows received so
    // far, the same set `spaceId` is decided over. Anything else is prose.
    const undecided =
      admitted &&
      model.spaceId === undefined &&
      (quiet || !teams.blocksSpace) &&
      (model.pending ||
        model.directory.loading ||
        (groupCandidate && groupEvidencePending)) &&
      pendingMentionQuery(query.query) &&
      !continuedMention(
        // A continuing name starts with the query: only indexed matches can
        // have one. A member still unknown or unnamed may have the exact
        // name, which no outside name blocks, so until every member is known
        // and named only members' names decline.
        matchingMentions(model.candidates, query.query).filter(
          (c) => channelMember(c) || !model.missingNames,
        ),
        query.query,
      );
    // A group's exact, unique handle selects like a person's exact name, once
    // every name that could also be it is known.
    const groupSpace =
      admitted &&
      model.spaceId === undefined &&
      !teams.blocksSpace &&
      !groupEvidencePending &&
      !model.directory.error &&
      !model.directory.more
        ? spaceGroup(
            groups,
            query.query,
            [...model.candidates, ...choices]
              .flatMap((c) => [...c.aliases, c.label])
              .concat(teams.names),
          )
        : undefined;
    const withdraw = publish({
      spaceId: quiet
        ? matching.find(({ recipient }) => recipient.pubkey === model.spaceId)
            ?.recipient.pubkey
        : teams.blocksSpace
          ? undefined
          : (model.spaceId ?? (groupSpace && `group:${groupSpace.id}`)),
      ...(undecided
        ? {
            spacePending: {
              name: query.query,
              ...(quiet ? { quiet: true as const } : {}),
              // A group outcome is a host resolution only bundled providers
              // may return (HostCompletionResolution).
              resolve: ((signal: AbortSignal) =>
                resolveSpaceMention(
                  session,
                  {
                    channelId,
                    inviteAgents,
                    roster,
                    selected,
                    elsewhere: community?.joinable(),
                    teamNames: teams.readNames,
                    fixed,
                    ...(quiet ? { quiet } : {}),
                    ...(groupDirectory
                      ? {
                          groups: () => groupDirectory.snapshot().groups,
                        }
                      : {}),
                  },
                  query.query,
                  signal,
                )) as unknown as CompletionPending["resolve"],
            },
          }
        : {}),
      items: next.flatMap((id) => byId.get(id) ?? []),
      ...(model.pending
        ? { status: "Loading recipients…" }
        : model.directory.error
          ? { status: model.directory.error }
          : !admitted
            ? {}
            : model.archives.status === "error"
              ? { status: "Archive information unavailable. Retry to refresh." }
              : agents.status === "error" || agents.error
                ? { status: "Could not load agents. Retry to refresh." }
                : admitted && membershipMissing
                  ? { status: "Channel membership unavailable." }
                  : admitted && membershipError
                    ? { status: "Could not refresh channel membership." }
                    : // Only a failed read: a member who never set a name is
                      // a complete answer, not an error.
                      error
                      ? {
                          status:
                            "Could not load some names. Retry to refresh.",
                        }
                      : model.directory.loading
                        ? { status: "Searching community…" }
                        : teams.status
                          ? { status: teams.status }
                          : {}),
      ...((admitted && teams.canRetry) ||
      model.directory.error ||
      (admitted &&
        (model.archives.status === "error" ||
          agents.status === "error" ||
          agents.error ||
          membershipMissing ||
          membershipError ||
          error))
        ? {
            retry: () => {
              teams.retry();
              model.directory.retry();
              // Reread the agent library only when it failed: while a reload
              // runs, shown rows that depend on it are disabled.
              void session.agentChoices.refresh(
                (model.includeLegacy &&
                  (agents.status === "error" || !!agents.error)) ||
                  teams.includeLegacy,
              );
              void session.archives?.refresh();
              retry((value) => value + 1);
              if (membershipMissing || membershipError)
                session.channels.refreshList?.();
            },
          }
        : {}),
    });
    return () => {
      if (withdraw) withdraw();
    };
  }, [
    session,
    publish,
    query.query,
    query.start,
    channelId,
    memberKey,
    model,
    teams,
    groups,
    profiles,
    list,
    agents,
    error,
    choices,
    channel,
    draftRoster,
    roster,
    inviteAgents,
    parentAdmission,
    addsAgents,
    selected,
    community,
    fixed,
    quiet,
    toolbar,
    groupsLoading,
    groupDirectory,
  ]);
  return null;
}
