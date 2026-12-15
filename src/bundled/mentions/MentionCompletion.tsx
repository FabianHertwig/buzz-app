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
import { MENTION_ROWS, useMentionChoices } from "./use-mention-choices";
import type { ComposerCompletionProps } from "../../features/conversation/contracts";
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
import { SelectedMentionContext } from "../../features/messages/selected-mention-context";
import { DraftMentionRoster } from "../../features/messages/draft-mention-roster";
import { mentionTerminator } from "../../features/messages/mention-draft";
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
  cancelledReads: number;
  limit: number;
  ids: Map<string, number>;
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
  for (const id of ids) {
    // A batch that failed may still have answered for some of its names.
    if (failed && !session.profiles.snapshot().has(id)) demand.failed.add(id);
    else demand.failed.delete(id);
  }
  for (const listener of failureListeners.get(session) ?? []) listener();
}
export function MentionCompletion({
  session,
  scope,
  channelId,
  threadRootId,
  inviteAgents,
  query,
  publish,
}: ComposerCompletionProps) {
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
  const selected = useContext(SelectedMentionContext);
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
  const [repairPass, continueRepair] = useState(0);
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
    // previous value. Cancelled reads need to be retried, not counted as churn.
    const cancelledReads = session.profiles.cancelledReads?.() ?? 0;
    let demand = demands.get(session);
    if (
      demand?.generation !== profileGeneration ||
      demand.limit !== cacheLimit ||
      demand.cancelledReads !== cancelledReads
    ) {
      demand = {
        generation: profileGeneration,
        cancelledReads,
        limit: cacheLimit,
        ids: new Map(),
        failed: new Set(),
      };
      demands.set(session, demand);
      for (const listener of failureListeners.get(session) ?? []) listener();
    }
    const requested = demand.ids;
    const loaded = session.profiles.snapshot();
    const unnamed = session.profiles.unnamed?.();
    const roster = memberKey.split(":").filter(Boolean);
    // Scope the cause to the channel, not the chooser mount: keystrokes may
    // remount it, but a different channel's late pages don't own its demand.
    const evictionSource = `mention-roster:${channelId ?? ""}`;
    const repair: string[] = [];
    let asked = 0;
    for (const id of roster) {
      const revision = requested.get(id);
      if (revision === undefined) continue;
      asked++;
      // A verified name can stay in the snapshot without its kind-0 picture
      // and agent metadata. Only the raw event proves that profile is resident.
      const resident = session.profiles.event
        ? !!session.profiles.event(id)
        : loaded.has(id);
      if (resident || unnamed?.has(id)) continue;
      if (session.profiles.evictedSince?.(id, revision, evictionSource))
        repair.push(id);
    }
    const explicit = attempt !== handledAttempt.current;
    handledAttempt.current = attempt;
    const ids = explicit
      ? roster.slice(0, limit)
      : [
          ...repair.slice(0, limit),
          ...roster
            .filter((id) => !requested.has(id) && !unnamed?.has(id))
            .slice(0, Math.max(0, limit - asked)),
        ];
    if (!ids.length) return;
    for (const id of ids) requested.set(id, evictions);
    // Touch the resident roster too, so repair evicts older, unrelated names
    // before it pushes out more names from this channel.
    if (!explicit && repair.length)
      ids.push(
        ...roster
          .filter((id) => loaded.has(id) && session.profiles.event?.(id))
          .slice(0, Math.max(0, cacheLimit - ids.length)),
      );
    // Retry is explicit: a foreground read rereads known absences. The
    // outcome belongs to the session's demand, not this keystroke's mount.
    const current = demand;
    let active = true;
    const finish = (failed: boolean) => {
      settle(session, current, ids, failed);
      // A settled repair might not evict anything. Recheck the still-eligible
      // tail even then. If the chooser moved, its new effect owns demand.
      if (active && !explicit && repair.length > limit)
        continueRepair(repairPass + 1);
    };
    void session.profiles
      .ensure(ids, explicit ? "foreground" : "background", { evictionSource })
      .then(
        () => finish(false),
        () => finish(true),
      );
    return () => {
      active = false;
    };
  }, [
    session,
    channelId,
    memberKey,
    attempt,
    draftRoster,
    profileGeneration,
    evictions,
    repairPass,
  ]);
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
      (teams.names.length > 0 && matchesMentionQuery(query.query, teams.names));
    const matching = admitted ? choices : [];
    const matchingTeams = admitted ? teams.choices : [];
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
          const detail =
            disabled ??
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
              undefined);
          return {
            disabled,
            // Every key that ends a typed name selects only the exact name.
            canSelect: (key: string) =>
              (!mentionTerminator(key) || !teams.blocksSpace) &&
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
              mention: agent ? { ...recipient, agent: true } : recipient,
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
        edit: team.disabled
          ? { text: `@${team.name}` }
          : { mentions: team.recipients },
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
    const ranked = withTeams(
      matching,
      matchingTeams,
      (team) => team.name,
      query.query,
    ).map((row) => ("team" in row ? row.team.id : row.choice.recipient.pubkey));
    const next = [...ids, ...ranked.filter((id) => !known.has(id))].slice(
      0,
      MENTION_ROWS,
    );
    shown.current = { session, key, ids: next };
    const byId = new Map(available.map((item) => [item.id, item]));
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
      !teams.blocksSpace &&
      (model.pending || model.directory.loading) &&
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
    const withdraw = publish({
      spaceId: teams.blocksSpace ? undefined : model.spaceId,
      ...(undecided
        ? {
            spacePending: {
              name: query.query,
              resolve: (signal: AbortSignal) =>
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
                  },
                  query.query,
                  signal,
                ),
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
              void session.agentChoices.refresh(
                !!inviteAgents || teams.includeLegacy,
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
  ]);
  return null;
}
