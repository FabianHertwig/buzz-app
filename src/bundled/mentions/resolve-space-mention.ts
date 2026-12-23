import {
  fullSession,
  type ComposerSession,
} from "../../features/messages/composer-session";
import {
  allowsOutsideMentions,
  directMessageAddsAgents,
  mentionChannel,
  outsideMentionReferences,
} from "../../features/messages/mention-admission";
import type {
  GroupChip,
  MentionRecipient,
} from "../../features/messages/mention-draft";
import type { MentionableGroup } from "../../features/relay/group-mentions";
import type { MentionRoster } from "../../features/messages/draft-mention-roster";
import type { Agent } from "../../features/agents/service";
import {
  elsewhereMatches,
  mentionCandidates,
  offeredElsewhere,
} from "./mention-candidates";
import { continuingNames } from "./mention-ranking";
import { namedCandidates, spaceMention } from "./use-mention-choices";
import { teamBlocksSpace } from "./use-team-mentions";
import { groupHandleQuery, spaceGroup } from "./use-group-mentions";
import { normalizeName } from "../../features/search/person-match";
import { MENTION_RESOLVE_TIMEOUT_MS } from "../../features/conversation/completion";
import { searchable } from "../../shared/search-debounce";
import {
  namesPending,
  rememberVerified,
  verifiedName,
  withVerifiedNames,
} from "../../features/profiles/useVerifiedNames";
import {
  PROFILE_CACHE_BASE,
  profileRosterRoom,
} from "../../features/relay/budget";
import {
  fetchMentionDirectoryPage,
  type MentionDirectoryPage,
  withCurrentHandles,
} from "./useMentionDirectory";

/** What the chooser knew about its destination when Space was typed. */
export type SpaceMentionScope = {
  channelId: string;
  inviteAgents?: boolean | undefined;
  roster?: MentionRoster | undefined;
  /** Recipients already in the draft take part in naming. */
  selected: readonly MentionRecipient[];
  /** Current saved names, also read after asynchronous directory resolution. */
  teamNames?: (() => readonly string[]) | undefined;
  /** The owner's agents in their other communities (`Agents.joinable()`). */
  elsewhere?: readonly Pick<Agent, "pubkey" | "name" | "relay">[] | undefined;
  /** The page's `FixedDirectMessage`, where a tag adds no one. */
  fixed?: string | undefined;
  /** Typed `@.name`: a name that notifies no one, so it adds no one and no
   * team shares it, as the `@.` chooser offers. */
  quiet?: boolean | undefined;
  /** The mentionable groups Space may select, read when deciding; absent
   * where a group chip can't be sent. */
  groups?: (() => readonly MentionableGroup[]) | undefined;
};

/**
 * What Space would have done with `name` had the chooser's evidence been
 * complete (README section 5): the recipient it selects; null to return the
 * text to prose; or, when only longer known names continue the name over the
 * complete choice set, those names, each resolvable under the same rule
 * (`continued`). The words typed after the chip may complete one of them, and
 * the host asks that one. A truncated page, a namesake, a team block, a
 * person outside a DM, any failure, the caller's abort or the timeout is null.
 */
export type SpaceMentionResolution =
  | MentionRecipient
  | { group: GroupChip }
  | { continued: readonly ContinuedSpaceMention[] }
  | null;
export type ContinuedSpaceMention = {
  name: string;
  resolve(signal: AbortSignal): Promise<SpaceMentionResolution>;
};

/**
 * Headless: the chooser that published the pending name unmounted when the
 * chip replaced the typed text.
 */
export async function resolveSpaceMention(
  session: ComposerSession,
  scope: SpaceMentionScope,
  name: string,
  signal: AbortSignal,
): Promise<SpaceMentionResolution> {
  if (signal.aborted) return null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, MENTION_RESOLVE_TIMEOUT_MS);
  signal.addEventListener("abort", abort, { once: true });
  try {
    // The bound holds even over a read that ignores its signal.
    return await Promise.race([
      resolve(session, scope, name, controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(), {
          once: true,
        });
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

async function resolve(
  session: ComposerSession,
  {
    channelId,
    inviteAgents,
    roster: draft,
    selected,
    elsewhere,
    teamNames,
    fixed,
    quiet,
    groups,
  }: SpaceMentionScope,
  name: string,
  signal: AbortSignal,
): Promise<SpaceMentionResolution> {
  // Space selects a group only over the groups read so far, as the chooser
  // does. The read starts now but is waited on only once no person was
  // chosen and no known name blocks the group, so a stalled read never holds
  // back a person's name.
  const groupsRead = groups
    ? (session.groupMentions?.ensure().catch(() => {}) ?? Promise.resolve())
    : undefined;
  // A roster's owner says when its agents have loaded, as the inventory
  // wait below does for a channel.
  const roster = draft?.pending ? await draft.pending : draft?.recipients;
  const invite = !roster && !!inviteAgents;
  if (!roster) {
    session.channels.ensureList();
    await settled(
      session.channels.subscribeList,
      session.channels.list,
      (list) => list.status === "ready" || list.status === "error",
      signal,
    );
  }
  const channel = mentionChannel(session, channelId);
  const members = roster?.map((p) => p.pubkey) ?? channel?.members ?? [];
  // A member a completed read finds no profile for is known unnamed; a failed
  // read leaves its name missing, which only keeps the local step off.
  if (!roster && members.length)
    await session.profiles
      .ensure(
        members.slice(
          0,
          profileRosterRoom(session.profiles.limit?.() ?? PROFILE_CACHE_BASE),
        ),
        "background",
      )
      .catch(() => {});
  // The chooser holds the owner's agents from other communities until a
  // complete read lists the owner's agents here, for a name one of them
  // matches; invited agents may be partial.
  const elsewhereNamed = elsewhereMatches(
    session,
    channelId,
    inviteAgents,
    roster,
    elsewhere,
    fixed,
    name,
  );
  if (invite || elsewhereNamed) {
    const release = session.agentChoices.retain();
    try {
      session.agentChoices.ensure(true);
      await settled(
        session.agentChoices.subscribe,
        session.agentChoices.snapshot,
        (agents) => !agents.pending || (invite && agents.status === "ready"),
        signal,
      );
    } finally {
      release();
    }
  }
  const kit = fullSession(session)?.channelKit;
  const teamBlocks = (query: string) =>
    !quiet &&
    teamBlocksSpace(kit?.snapshot() ?? { entries: [] }, query, teamNames?.());
  if (teamBlocks(name)) return null;
  const profiles = session.profiles.snapshot();
  const unnamed = session.profiles.unnamed?.();
  const missingNames = channel?.members?.some(
    (key) => !profiles.has(key) && !unnamed?.has(key),
  );
  // Directory people named as the chooser names them: by the verified names
  // the shared profiles or lookups hold now.
  const named = (people: MentionDirectoryPage["people"]) =>
    withVerifiedNames(
      withCurrentHandles(session, people),
      new Map(
        people.flatMap(({ pubkey }) => {
          const verified = verifiedName(session.profiles, pubkey);
          return verified ? [[pubkey, verified] as const] : [];
        }),
      ),
      session.profiles.snapshot(),
    );
  let groupsLoaded = false;
  const decide = async (
    people: MentionDirectoryPage["people"],
    complete: boolean,
    query: string,
    /** The directory went unread: only a group may be chosen, over the
     * names known here, as the chooser chooses one then. */
    groupOnly = false,
  ): Promise<SpaceMentionResolution> => {
    if (teamBlocks(query)) return null;
    // Someone not yet named may be a namesake, as when a read failed or the
    // authority changed since it.
    if (namesPending(session, people)) return null;
    // Read when deciding, as the chooser does on each render: a library read
    // that lands during the directory lookup offers its agents here too.
    const offered = offeredElsewhere(session, elsewhere, query);
    const local = new Set(
      mentionCandidates(
        session,
        channelId,
        inviteAgents,
        roster,
        undefined,
        offered,
        fixed,
      ).map((c) => c.recipient.pubkey),
    );
    const choices = namedCandidates(
      session,
      channelId,
      inviteAgents,
      roster,
      selected,
      named(people),
      offered,
      fixed,
    );
    const pubkey = spaceMention(choices, local, query, {
      pending: false,
      missingNames,
      complete,
    });
    const choice = groupOnly
      ? undefined
      : choices.find((c) => c.recipient.pubkey === pubkey);
    if (choice) {
      // A DM adds only agents and a Solo chat only the viewer's agents, and
      // the chooser row that says "Will not be notified" was never shown: a
      // chip must not promise a notification.
      if (
        !quiet &&
        !members.includes(choice.recipient.pubkey) &&
        !(choice.agent && directMessageAddsAgents(session, channel, fixed)) &&
        outsideMentionReferences(
          channel,
          session.agentChoices.snapshot().identities,
          choice.recipient.pubkey,
        )
      )
        return null;
      return choice.agent
        ? { ...choice.recipient, agent: true }
        : choice.recipient;
    }
    // A group's exact, unique handle selects once every name that could also
    // be it is known, as it does in the chooser (spaceGroup). A known name
    // that is or continues it blocks the group whatever the read finds, so
    // only then is the group read waited on.
    const needle = query.trim().toLowerCase();
    const names = choices.flatMap((c) => [...c.aliases, c.label]);
    if (
      complete &&
      !missingNames &&
      groupsRead &&
      groups &&
      groupHandleQuery(needle) &&
      !names.some((known) => normalizeName(known).startsWith(needle))
    ) {
      // The groups and the saved teams that may block one are both read
      // first. Names, teams and agents may have changed meanwhile: decide
      // again over what is current now, once.
      if (!groupsLoaded) {
        kit?.ensure();
        await Promise.all([
          groupsRead,
          kit &&
            settled(
              kit.subscribe,
              kit.snapshot,
              (catalog) =>
                catalog.status !== "idle" && catalog.status !== "loading",
              signal,
            ).catch(() => {}),
        ]);
        if (signal.aborted) return null;
        groupsLoaded = true;
        return decide(people, complete, query, groupOnly);
      }
      const group = spaceGroup(groups(), query, names);
      if (group) return { group: { id: group.id, handle: group.handle } };
    }
    if (!complete || groupOnly) return null;
    // Over the complete set a longer name is the first thing the rule checks,
    // so these are what kept the name from selecting. Each resolves over the
    // same set: every name that equals or continues it also continues `query`.
    const longer = continuingNames(choices, query);
    if (!longer.length) return null;
    return {
      continued: longer.map((name) => ({
        name,
        resolve: async (signal: AbortSignal) => {
          return signal.aborted ? null : decide(people, true, name);
        },
      })),
    };
  };
  // Once every member is named, an exact local name selects without the
  // directory, as it does in the chooser.
  const direct = await decide([], false, name);
  if (direct) return direct;
  // A failed read keeps them held, and directory people with them: the full
  // choice set stays unknown, as in the chooser.
  if (elsewhereNamed && !session.agentChoices.snapshot().complete) return null;
  // Where outside people only become references, the directory still names
  // namesakes of members, as the chooser shows them.
  const outside =
    allowsOutsideMentions(channel, roster, inviteAgents) &&
    !channel?.archived &&
    !channel?.readOnly;
  if (!outside) {
    return decide([], true, name);
  }
  // Like the chooser, text too short to search leaves the directory unread.
  if (!searchable(name)) return decide([], true, name, true);
  const page = await fetchMentionDirectoryPage(session, name, signal);
  // A truncated page may hide a namesake, as it does for Space in the chooser.
  if (signal.aborted || page.more) return null;
  // Namesakes are checked under the verified names the chooser shows. The
  // answers are kept where the chooser finds them, so a retry reads nothing.
  if (namesPending(session, page.people)) {
    const shared = session.profiles.snapshot();
    const unverified = page.people.flatMap(({ pubkey, isAgent }) =>
      isAgent ||
      shared.get(pubkey)?.verified ||
      session.profiles.verifiedHeld?.(pubkey)
        ? []
        : [pubkey],
    );
    const revision = session.profiles.verifiedRevision?.() ?? 0;
    const lookup = await session.directMessages.verified?.(unverified, signal);
    if (signal.aborted) return null;
    if (lookup)
      rememberVerified(session.profiles, lookup, unverified, revision);
  }
  return decide(page.people, true, name);
}

/** Resolves once `done` holds for the store's snapshot; rejects on abort. */
function settled<T>(
  subscribe: (listener: () => void) => () => void,
  snapshot: () => T,
  done: (value: T) => boolean,
  signal: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    let stop = () => {};
    const check = () => {
      if (!done(snapshot())) return;
      stop();
      resolve();
    };
    const abort = () => {
      stop();
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const unsubscribe = subscribe(check);
    signal.addEventListener("abort", abort, { once: true });
    stop = () => {
      unsubscribe();
      signal.removeEventListener("abort", abort);
    };
    if (signal.aborted) abort();
    else check();
  });
}
