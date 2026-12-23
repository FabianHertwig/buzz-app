import { useNamePreference } from "../../features/profiles/name-preference";
import {
  useMentionDirectory,
  useProfileEvents,
  withCurrentHandles,
} from "./useMentionDirectory";
import { useMentionArchives } from "../../features/messages/use-mention-archives";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { ComposerSession } from "../../features/messages/composer-session";
import type { MentionRecipient } from "../../features/messages/mention-draft";
import type { Agent } from "../../features/agents/service";
import { useAgentChoices } from "../../features/agents/use-choices";
import { AgentsContext, useAgentsSnapshot } from "../../features/agents/react";
import { DraftMentionRoster } from "../../features/messages/draft-mention-roster";
import { SelectedMentionContext } from "../../features/messages/selected-mention-context";
import {
  allowsOutsideMentions,
  startingChat,
  archivedMention,
  FixedDirectMessage,
} from "../../features/messages/mention-admission";
import { mentionHistory } from "../../features/messages/mention-history";
import { YOUR_AGENT } from "../../features/profiles/owner-label";
import {
  directoryChanges,
  elsewhereMatches,
  agentOwnerDetail,
  mentionCandidates,
  offeredElsewhere,
} from "./mention-candidates";
import { useListedChannel } from "../../features/relay/listed-channel";
import { useProfileGeneration } from "../../features/relay/react";
import { typedPublicKey } from "../../shared/identity/public-key";
import { useNamesRevision } from "../../features/identity-names/react";
import { pendingMentionQuery } from "./mention-query";
import { splitChecked } from "../../features/search/checked-first";
import {
  namesPending,
  useVerifiedLookup,
  withVerifiedNames,
  type VerifiedPerson,
} from "../../features/profiles/useVerifiedNames";
import {
  exactMention,
  matchingMentions,
  namesQuery,
  rankMentions,
  type MentionChoice,
} from "./mention-ranking";
type Person = VerifiedPerson<
  ReturnType<typeof useMentionDirectory>["people"][number]
>;
/** The chooser shows at most this many member and agent rows. */
export const MENTION_ROWS = 50;
const activityFields = new Set(["preview", "lastActivityAt"]);
/** Equal but for the preview and activity time a new message changes. */
function sameMentionFields(a: ChannelSummary, b: ChannelSummary) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys)
    if (
      !activityFields.has(key) &&
      !Object.is(a[key as keyof ChannelSummary], b[key as keyof ChannelSummary])
    )
      return false;
  return true;
}
const none: readonly Person[] = [];
const subscribeNone = () => () => {};
// Derived once per cached candidate list (see mentionCandidates), so a
// keystroke reuses labels and keys instead of renaming every member.
const labeled = new WeakMap<
  readonly unknown[],
  { sources: readonly unknown[]; choices: readonly MentionChoice[] }
>();
const keySets = new WeakMap<readonly unknown[], ReadonlySet<string>>();
const keyMaps = new WeakMap<readonly object[], ReadonlyMap<string, object>>();
const byKey = <T extends { recipient: { pubkey: string } }>(
  choices: readonly T[],
) => {
  const cached = keyMaps.get(choices) as ReadonlyMap<string, T> | undefined;
  if (cached) return cached;
  const map = new Map(choices.map((c) => [c.recipient.pubkey, c]));
  keyMaps.set(choices, map);
  return map;
};
// Directory people that change the choice set, interned by content: each
// settled page and each carried merge is a new array with the same people.
// Their order changes no choice (ranking and naming sort by key), so it is
// not part of the content.
// Directory people that change the choice set, interned by content: each
// settled page and each carried merge is a new array with the same people.
// Their order changes no choice (ranking and naming sort by key), so it is
// not part of the content.
const pages = new WeakMap<ComposerSession, Map<string, readonly Person[]>>();
function page(session: ComposerSession, people: readonly Person[]) {
  const key = JSON.stringify(
    [...people]
      .sort((a, b) => (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0))
      .map(
        ({
          pubkey,
          name,
          isAgent,
          username,
          fullName,
          profileNames,
          ownerPubkey,
        }) => [
          pubkey,
          name,
          !!isAgent,
          username ?? "",
          fullName ?? "",
          profileNames ?? [],
          ownerPubkey,
        ],
      ),
  );
  const seen = pages.get(session) ?? new Map<string, readonly Person[]>();
  pages.set(session, seen);
  const kept = seen.get(key) ?? people;
  seen.delete(key);
  seen.set(key, kept);
  if (seen.size > 8) seen.delete(seen.keys().next().value ?? "");
  return kept;
}
/** The choice set under the labels users see: one naming scope per set, so
 * namesakes are qualified. Directory people name only keys no other source knows. */
export function namedCandidates(
  session: ComposerSession,
  channelId: string,
  invite: boolean | undefined,
  roster: readonly MentionRecipient[] | undefined,
  selected: readonly MentionRecipient[],
  people: readonly Person[],
  elsewhere?: readonly Pick<Agent, "pubkey" | "name" | "relay">[],
  fixed?: string,
): readonly MentionChoice[] {
  const local = mentionCandidates(
    session,
    channelId,
    invite,
    roster,
    undefined,
    elsewhere,
    fixed,
  );
  // Only directory people that change the choice set; a page of members rebuilds nothing.
  const known = session.names?.scope();
  const changed = directoryChanges(
    byKey(local),
    people,
    session.profiles.snapshot(),
    (key) => !!known?.(key),
  );
  const outside = changed.length ? page(session, changed) : none;
  const candidates = outside.length
    ? mentionCandidates(
        session,
        channelId,
        invite,
        roster,
        outside,
        elsewhere,
        fixed,
      )
    : local;
  // Drafts recreate their recipient array on every edit; its names and keys
  // are the naming fact, not its identity or positions.
  const sources = [
    JSON.stringify(selected.map(({ pubkey, name }) => [pubkey, name])),
    outside,
    session.names?.snapshot(),
  ];
  const hit = labeled.get(candidates);
  if (hit?.sources.every((source, i) => source === sources[i]))
    return hit.choices;
  const keys = [
    ...new Set([
      ...candidates.map((c) => c.recipient.pubkey),
      ...selected.map((p) => p.pubkey),
    ]),
  ];
  // Directory pages are menu-local, not cached profiles. Name them only when no
  // other source knows the key, so namesakes in this choice set are qualified,
  // or when a verified name replaced the one the shared profiles show: the
  // label must be the name the mention inserts.
  const shared = session.profiles.snapshot();
  const pageVerified = new Set(
    outside
      .filter(
        (person) =>
          !!person.profileNames && !shared.get(person.pubkey)?.verified,
      )
      .map((person) => person.pubkey),
  );
  const facts = [
    ...outside
      .filter(
        (person) => !known?.(person.pubkey) || pageVerified.has(person.pubkey),
      )
      .map(({ pubkey, name, isAgent, ownerPubkey }) => ({
        pubkey,
        name,
        ...(isAgent ? { isAgent } : {}),
        ...(ownerPubkey ? { ownerPubkey } : {}),
      })),
    ...selected,
  ];
  // One naming scope per choice set, not one normalization per row.
  const name = session.names?.scope(keys, facts);
  const choices: readonly MentionChoice[] = candidates.map((choice) => {
    const key = choice.recipient.pubkey;
    // Without a naming policy the scope falls back to the public profile,
    // which must not outrank the verified name the mention inserts.
    const found = name?.(key);
    const named =
      found?.source === "public-profile" && pageVerified.has(key)
        ? undefined
        : found;
    return {
      ...choice,
      label: named?.name ?? choice.recipient.name,
      qualifier: named?.qualifier,
    };
  });
  labeled.set(candidates, { sources, choices });
  return choices;
}
/** What the chooser knows about the choice set's completeness. */
export type SpaceEvidence = {
  /** Members or offered agents are still loading. */
  pending: boolean;
  /**
   * A member's name is neither known nor known to be absent, or the member
   * list is still loading.
   */
  missingNames: boolean | undefined;
  /** The full choice set is known: the directory search for this query
   * settled with no more pages, and no agents from other communities are held. */
  complete: boolean;
};
/**
 * Space (README section 5): once every member is named, an exact local name
 * selects at once. Any other exact name needs the full choice set: while the
 * directory search runs, failed, or has more pages, a namesake may be missing.
 * For one name, a local choice here outranks the owner's agents from other
 * communities, and they outrank directory results.
 */
export function spaceMention(
  all: readonly MentionChoice[],
  local: ReadonlySet<string>,
  query: string,
  { pending, missingNames, complete }: SpaceEvidence,
) {
  if (pending) return undefined;
  const choices = matchingMentions(all, query);
  const isLocal = (c: MentionChoice) => local.has(c.recipient.pubkey);
  const named = choices.filter((c) => namesQuery(c, query));
  const among: (c: MentionChoice) => boolean = named.some(
    (c) => isLocal(c) && !c.elsewhere,
  )
    ? (c) => !c.elsewhere
    : named.some((c) => c.elsewhere)
      ? (c) => !!c.elsewhere
      : () => true;
  return (
    (missingNames
      ? undefined
      : exactMention(choices, query, (c) => isLocal(c) && among(c))) ??
    (complete ? exactMention(choices, query, among) : undefined)
  );
}
/**
 * One installed key list per opening/query. Evidence stays live, order does not.
 * Local rows install first; directory rows only append after them.
 */
export function useMentionChoices(
  session: ComposerSession,
  channelId: string,
  invite: boolean | undefined,
  query: string,
  /** One chooser opening; see useMentionDirectory. */
  lifetime: string,
  open = true,
  /** Toolbar audience at opening; toggles must not reorder installed rows. */
  addressed?: ReadonlySet<string>,
  /** False for choosers that pick agents only, like the Solo agent menu. */
  offerPeople = true,
) {
  const draft = useContext(DraftMentionRoster);
  const roster = draft?.recipients;
  const selected = useContext(SelectedMentionContext);
  // The owner's agents in their other communities; the snapshot is the revision.
  const community = useContext(AgentsContext);
  const fixed = useContext(FixedDirectMessage);
  const revision = useAgentsSnapshot(community);
  // Offering them needs the owner's agents here for the name rule (README
  // section 1): load those, as inviting agents does. A closed chooser loads
  // them too: the composer's picker mounts with it, before the first `@`.
  const includeLegacy =
    (open && !!invite) ||
    elsewhereMatches(
      session,
      channelId,
      invite,
      roster,
      community?.joinable(),
      fixed,
    );
  const agents = useAgentChoices(session, includeLegacy);
  // Until a complete read lists those, they are held, and directory people
  // with them, for a query one of them matches (README section 6). Only a read
  // in progress is loading: after a failure, local choices stay usable and
  // Retry reads again.
  const held =
    open &&
    !agents.complete &&
    elsewhereMatches(
      session,
      channelId,
      invite,
      roster,
      community?.joinable(),
      fixed,
      query,
    );
  // A closed chooser shows no names, so it must not re-render for every
  // profile the community loads; each render still reads the current ones.
  const watchProfiles = open ? session.profiles.subscribe : subscribeNone;
  const profiles = useSyncExternalStore(
    watchProfiles,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const unnamed = useSyncExternalStore(
    watchProfiles,
    () => session.profiles.unnamed?.(),
    () => session.profiles.unnamed?.(),
  );
  // Previews replace the list on every message; read this channel and the
  // roster's state, not the whole list. A message also replaces this channel's
  // summary with a new preview and activity time, which mentions never read:
  // keep the previous summary while every other field is unchanged. A New
  // chat's mentions follow the Solo chat it starts.
  const kept = useRef<ChannelSummary>(undefined);
  const channel = useListedChannel(session.channels, channelId, (listed) => {
    const c = listed ?? startingChat(channelId);
    if (!c || !kept.current || !sameMentionFields(kept.current, c))
      kept.current = c;
    return kept.current;
  });
  const listStatus = useSyncExternalStore(
    session.channels.subscribeList,
    () => session.channels.list().status,
    () => session.channels.list().status,
  );
  const listError = useSyncExternalStore(
    session.channels.subscribeList,
    () => session.channels.list().error,
    () => session.channels.list().error,
  );
  const list = useMemo(
    () => ({ status: listStatus, error: listError }),
    [listStatus, listError],
  );
  const directory = useMentionDirectory(
    session,
    channel,
    query,
    open && offerPeople && allowsOutsideMentions(channel, roster, invite),
    lifetime,
  );
  const archives = useMentionArchives(session, open);
  // Labels come from names scopes directly: watch every name change while open.
  const names = useNamesRevision(session.names, open);
  const [installed, install] = useState<{
    session: ComposerSession;
    key: string;
    rows: MentionChoice[];
    /** Directory people behind installed outside rows, kept while later pages load. */
    people: readonly Person[];
  }>();
  const key = JSON.stringify([channelId, invite, query, open, !!roster]);
  const same = installed?.session === session && installed.key === key;
  const carried = same ? installed.people : none;
  // Shown rows stay while later pages load. They are kept as read and named
  // again here, so a rename drops their old names from selection.
  const events = useProfileEvents(
    session,
    carried.length ? [...directory.people, ...carried] : directory.people,
    open,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new profile event can change a name or handle.
  const read = useMemo(() => {
    const known = new Set(directory.people.map((person) => person.pubkey));
    return withCurrentHandles(
      session,
      carried.length
        ? [
            ...directory.people,
            ...carried.filter((person) => !known.has(person.pubkey)),
          ]
        : directory.people,
    );
  }, [session, directory.people, carried, events]);
  // Searched people the community verified carry their verified names.
  const { names: verified, pending: unread } = useVerifiedLookup(
    session,
    read,
    {
      key: query,
      settled: !directory.loading,
      priority: "foreground",
    },
  );
  // Of the owner's agents from other communities, only an exact public key
  // changes which are offered, so other keystrokes keep the choice set.
  const typedKey = typedPublicKey(query);
  // Only a query that can be a whole username, which has no spaces, can rank
  // someone first by it, and a public key finds one person. Enter waits for
  // just these (see `spacePending`).
  const verifying =
    unread &&
    typedKey === undefined &&
    !/\s/.test(query) &&
    pendingMentionQuery(query);
  const preference = useNamePreference();
  const people = useMemo(
    () =>
      withVerifiedNames(
        // Shown rows never move, so new people wait for their verified names,
        // which can rank them first (README sections 4 and 6).
        verifying
          ? read.filter(({ pubkey }) =>
              carried.some((person) => person.pubkey === pubkey),
            )
          : read,
        verified,
        profiles,
        preference,
      ),
    [read, verifying, carried, verified, profiles, preference],
  );
  const current = useCallback(
    () =>
      namedCandidates(
        session,
        channelId,
        invite,
        roster,
        selected,
        people,
        offeredElsewhere(session, community?.joinable(), typedKey),
        fixed,
      ),
    [
      session,
      channelId,
      invite,
      roster,
      selected,
      people,
      community,
      typedKey,
      fixed,
    ],
  );
  // Keys known without the directory search: members and agent choices.
  const localKeys = useCallback(() => {
    const local = mentionCandidates(
      session,
      channelId,
      invite,
      roster,
      undefined,
      offeredElsewhere(session, community?.joinable(), typedKey),
      fixed,
    );
    const cached = keySets.get(local);
    if (cached) return cached;
    const keys = new Set(local.map((c) => c.recipient.pubkey));
    keySets.set(local, keys);
    return keys;
  }, [session, channelId, invite, roster, community, typedKey, fixed]);
  const { candidates, local } = useMemo(() => {
    // Source revisions invalidate the projection; selection reads them again synchronously.
    void profiles;
    void list;
    void channel;
    void agents;
    void archives;
    void names;
    void revision;
    // A closed or disabled chooser shows nothing, so it names nothing.
    if (!open)
      return {
        candidates: [] as readonly MentionChoice[],
        local: new Set<string>() as ReadonlySet<string>,
      };
    return { candidates: current(), local: localKeys() };
  }, [
    open,
    current,
    localKeys,
    profiles,
    list,
    channel,
    agents,
    archives,
    names,
    revision,
  ]);
  // Install membership first; agent discovery must not hide known members.
  const membersPending =
    !roster &&
    (list.status === "idle" || list.status === "loading") &&
    !channel?.members;
  // A read of the agent list that rows wait on: invited agents until the
  // library lands, and held agents from other communities (README section 6).
  // The combined agent status is ready once native inventory is, so it alone
  // misses both. Not `pending`: with native inventory ready, inviting still
  // lets Space tag a unique local name.
  const agentsPending = agents.pending && (!!invite || held);
  const pending =
    membersPending ||
    !!draft?.pending ||
    (!roster && !!invite && agents.pending && agents.status !== "ready") ||
    (held && agents.pending);
  let rows = same ? installed.rows : undefined;
  if (!same && installed) install(undefined);
  // Only choices the query can match; ranking reads no others.
  // The owner detail names only an attested owner, and only an attested owner
  // makes an agent the viewer's. Attestation settles after the profile lands
  // and notifies without a new snapshot, so read it here, not in the cached
  // candidates.
  const agentKeys = candidates.flatMap((c) =>
    c.agent ? [c.recipient.pubkey] : [],
  );
  const attested = useSyncExternalStore(session.profiles.subscribe, () =>
    agentKeys
      .flatMap((key) => {
        const owner = session.profiles.owner?.(key);
        return owner ? [`${key}=${owner}`] : [];
      })
      .join(","),
  );
  const { owners, attestedMine } = useMemo(() => {
    const pairs = attested
      ? attested.split(",").map((pair) => pair.split("=") as [string, string])
      : [];
    return {
      owners: new Map(pairs.filter(([, owner]) => owner !== session.viewer)),
      attestedMine: new Set(
        pairs.flatMap(([key, owner]) =>
          owner === session.viewer ? [key] : [],
        ),
      ),
    };
  }, [attested, session.viewer]);
  // Naming qualifies a directory agent by its declared owner's name (`Wes’s
  // Sol`), so read those owners too: directory pages are not cached profiles.
  // A directory agent that claims the viewer is read itself, so its signed
  // profile can verify the claim; it leads once verified, from the next
  // query, as installed rows never move.
  const readKeys = [
    ...new Set([
      ...owners.values(),
      ...people.flatMap((person) =>
        !person.isAgent || !person.ownerPubkey
          ? []
          : person.ownerPubkey !== session.viewer
            ? [person.ownerPubkey]
            : [person.pubkey],
      ),
    ]),
  ]
    .sort()
    .join(":");
  // An access purge, an eviction or a cancelled read drops these profiles,
  // so ask again then too. Profiles still loaded cost no read.
  const profileGeneration = useProfileGeneration(session.profiles);
  const readEvictions = () => session.profiles.evictions?.() ?? 0;
  const evictions = useSyncExternalStore(
    session.profiles.subscribe,
    readEvictions,
    readEvictions,
  );
  useEffect(() => {
    void profileGeneration;
    void evictions;
    if (readKeys)
      void session.profiles
        .ensure(readKeys.split(":"), "background")
        .catch(() => {});
  }, [session, readKeys, profileGeneration, evictions]);
  // Your verified agent that the loaded Agents page doesn't list is likely an
  // old copy. Its inventory also holds unfinished agents the menu leaves out.
  const shown =
    agents.complete && revision?.status === "ready"
      ? new Set(revision.agents.map((agent) => agent.pubkey))
      : undefined;
  const unlisted = shown
    ? candidates
        .flatMap((c) =>
          !c.owned &&
          attestedMine.has(c.recipient.pubkey) &&
          !shown.has(c.recipient.pubkey)
            ? [c.recipient.pubkey]
            : [],
        )
        .join(":")
    : "";
  const managedBy = useMemo(
    () =>
      new Map([
        ...[...owners].flatMap(([key, owner]) => {
          const label = agentOwnerDetail(owner, session.viewer, profiles);
          return label ? [[key, label] as const] : [];
        }),
        ...[...attestedMine].map((key) => [key, YOUR_AGENT] as const),
        ...(unlisted
          ? unlisted
              .split(":")
              .map((key) => [key, "Not in your Agents list"] as const)
          : []),
      ]),
    [owners, attestedMine, profiles, session.viewer, unlisted],
  );
  const matches = matchingMentions(candidates, query);
  // Ranking needs only the rows that can show.
  const normalRank = (choices: readonly MentionChoice[]) =>
    rankMentions(
      attestedMine.size
        ? choices.map((c) =>
            !c.owned && attestedMine.has(c.recipient.pubkey)
              ? { ...c, owned: true, attested: true }
              : c,
          )
        : choices,
      query,
      mentionHistory(session, channelId),
      (key) => session.presence?.status(key) ?? "unknown",
      MENTION_ROWS,
    );
  // Browse addressed agents before the cap; typed searches keep match quality first.
  const rank = (choices: readonly MentionChoice[]) => {
    if (!addressed?.size || query.trim()) return normalRank(choices);
    const [first, rest] = splitChecked(
      choices,
      addressed,
      (choice) => choice.recipient.pubkey,
    );
    return [...normalRank(first), ...normalRank(rest)].slice(0, MENTION_ROWS);
  };
  // Rows that may arrive after the list installs: the owner's agents from
  // other communities once no longer held, then directory people, which wait
  // with them so that local rows stay above (README section 6). Ranked only
  // when read: a full set of installed rows never needs outside choices.
  let outsideRows: readonly MentionChoice[] | undefined;
  const outside = () =>
    (outsideRows ??=
      open && !held
        ? [
            ...rank(matches.filter((c) => c.elsewhere)),
            ...rank(matches.filter((c) => !local.has(c.recipient.pubkey))),
          ]
        : []);
  // A member a completed read found no profile for has no name to be a namesake.
  // While the member list loads, no member's name is known.
  const missingNames =
    open &&
    (membersPending ||
      channel?.members?.some(
        (key) => !profiles.has(key) && !unnamed?.has(key),
      ));
  if (open && !rows && !membersPending) {
    const ranked = rank(matches.filter((c) => local.has(c.recipient.pubkey)));
    if (
      ranked.length ||
      outside().length ||
      (!pending &&
        !missingNames &&
        (!invite || !agents.pending) &&
        list.status === "ready" &&
        !agents.error &&
        agents.status !== "error")
    ) {
      rows = ranked;
      install({ session, key, rows, people: none });
    }
  }
  if (rows && rows.length < MENTION_ROWS) {
    // Append-only: late invited or offered agents and `outside` rows never
    // move shown rows. Offered agents here come first: they are local.
    // Member-list changes keep their installed set until the query changes.
    const shown = new Set(rows.map((row) => row.recipient.pubkey));
    const added = (
      invite
        ? rank(matches.filter((c) => c.agent || !local.has(c.recipient.pubkey)))
        : [
            ...rank(
              matches.filter(
                (c) =>
                  !c.member && !c.elsewhere && local.has(c.recipient.pubkey),
              ),
            ),
            ...outside(),
          ]
    )
      .filter((c) => !shown.has(c.recipient.pubkey))
      .slice(0, MENTION_ROWS - rows.length);
    if (added.length) {
      const addedKeys = new Set(added.map((c) => c.recipient.pubkey));
      rows = [...rows, ...added];
      install({
        session,
        key,
        rows,
        people: [
          ...carried,
          ...read.filter(
            (person) =>
              addedKeys.has(person.pubkey) &&
              !carried.some((kept) => kept.pubkey === person.pubkey),
          ),
        ],
      });
    }
  }
  // Directory people still waiting for their verified names may be
  // namesakes, so their page is not yet complete.
  const complete =
    !held &&
    !directory.loading &&
    !directory.error &&
    !directory.more &&
    !directory.tooShort &&
    !namesPending(session, directory.people);
  return useMemo(() => {
    const evidence = { pending, missingNames, complete };
    const live = byKey(candidates);
    const choices = (rows ?? []).map((row) => {
      const now = live.get(row.recipient.pubkey);
      const reason = now
        ? row.member && !now.member
          ? "Channel membership changed. Reopen to review adding this recipient."
          : undefined
        : archivedMention(session, row.recipient.pubkey)
          ? "Archived"
          : "No longer available. Change your search to refresh choices.";
      // Keep the claim mark the row was ranked with: withTeams reads the
      // same keys rankMentions did, or a team jumps an attested agent.
      const fresh = now ?? row;
      const attested = !fresh.owned && row.attested;
      return {
        ...fresh,
        ...(attested ? { owned: true, attested } : {}),
        disabled: reason,
        member: now?.member ?? row.member,
      };
    });
    return {
      choices,
      // People waiting for their names are still arriving.
      directory: {
        ...directory,
        people,
        loading: directory.loading || (verifying && !directory.error),
      },
      profiles,
      managedBy,
      list,
      agents,
      /** Whether this chooser reads the legacy agent library; Retry rereads it. */
      includeLegacy,
      channel,
      roster,
      candidates,
      pending,
      missingNames,
      agentsPending,
      archives,
      spaceId: spaceMention(candidates, local, query, evidence),
      canSelect: (pubkey: string, space = false) => {
        const fresh = current();
        return (
          fresh.some(
            (c) =>
              c.recipient.pubkey === pubkey &&
              (!rows?.find((row) => row.recipient.pubkey === pubkey)?.member ||
                c.member),
          ) &&
          (!space ||
            spaceMention(fresh, localKeys(), query, evidence) === pubkey)
        );
      },
    };
  }, [
    session,
    rows,
    directory,
    people,
    verifying,
    candidates,
    local,
    localKeys,
    missingNames,
    archives,
    profiles,
    managedBy,
    list,
    agents,
    includeLegacy,
    channel,
    roster,
    pending,
    agentsPending,
    query,
    current,
    complete,
  ]);
}
