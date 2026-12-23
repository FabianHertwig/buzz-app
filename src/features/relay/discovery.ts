import { cachedByteSize } from "./budget";
import type { ConfirmedRoster } from "./channel-roster-persistence";
import {
  channelJoinRole,
  channelTtl,
  channelTtlDeadline,
  channelVisibility,
  groupHandle,
  groupMentionable,
} from "./channel-details-protocol";
import { huddleParent } from "../huddle/lifecycle";
import { soloLabels } from "../solo/labels";
import { objectBody } from "./body";
import { newer, hasTag, tag, type RelayEvent } from "./events";
import type { ChannelSummary } from "./contracts";
import { channelIdentity } from "./channel-labels";
import { freezeArray } from "../../shared/freeze-array.ts";
import {
  firstListCounts,
  listMembershipAuthority,
  metadataMembershipAuthority,
  listCommunityMatches,
  metadataCommunity,
} from "./membership-authority";

type Held = {
  event: RelayEvent;
  cached: boolean;
  observedAt?: number | undefined;
  receivedAt?: number | undefined;
};

/** Roster versions as a scan began, with the lists then held for metadata that
 * may name their signer: `retain` retires only what a scan could have seen. */
class RosterVersions extends Map<string, RelayEvent> {
  constructor(
    rosters: Iterable<readonly [string, RelayEvent]>,
    readonly held: ReadonlySet<Held>,
  ) {
    super(rosters);
  }
}

/** How long a verified retained handoff stands before a scan that returns it
 * owes another confirmation read. */
const HANDOFF_RECHECK_MS = 5 * 60 * 1000;

const names = new WeakMap<RelayEvent, string | undefined>();
/** Display name from signed channel metadata; the content body overrides the tag. */
export function metadataName(event: RelayEvent): string | undefined {
  if (names.has(event)) return names.get(event);
  const body = objectBody(event.content);
  const name =
    typeof body?.name === "string" && body.name
      ? body.name
      : tag(event, "name") || undefined;
  names.set(event, name);
  return name;
}

const noMembers: readonly string[] = Object.freeze([]);

/** Distinct valid member keys of a signed roster, optionally with one role. */
const hasViewerEntry = (roster: RelayEvent, viewer: string) =>
  roster.tags.some(([key, value]) => key === "p" && value === viewer);

/** The viewer's role in a signed roster; undefined when absent or unclear. */
export function rosterViewerRole(
  roster: RelayEvent,
  viewer: string,
): ChannelSummary["viewerRole"] {
  const entries = roster.tags.filter(
    ([key, value]) => key === "p" && value === viewer,
  );
  // A contradictory guest entry cannot restore writing through another role.
  if (entries.some((entry) => entry[3] === "guest")) return "guest";
  const role = entries.length === 1 ? entries[0]?.[3] : undefined;
  return ["owner", "admin", "member", "bot"].includes(role ?? "")
    ? (role as ChannelSummary["viewerRole"])
    : undefined;
}

export function rosterKeys(
  roster: RelayEvent,
  role?: string,
): readonly string[] {
  // biome-ignore lint/plugin: signed roster members stay frozen in production; frozen arrays count as stable
  return Object.freeze(
    [
      ...new Set(
        roster.tags.flatMap(([name, value, , hint]) =>
          name === "p" &&
          value &&
          /^[0-9a-f]{64}$/.test(value) &&
          (!role || hint === role)
            ? [value]
            : [],
        ),
      ),
    ].sort(),
  );
}

/** A Solo chat: a stream carrying the Solo label. Never access. */
export function soloChannelMetadata(event: RelayEvent): boolean {
  return (
    tag(event, "t") === "stream" && soloLabels(channelIdentity(event).labels)
  );
}

// Per signed metadata event: every access check of a public channel asks.
const opens = new WeakMap<RelayEvent, boolean>();
/** Explicit signed public metadata: readable and joinable by any viewer. */
export function openMetadata(event: RelayEvent): boolean {
  let open = opens.get(event);
  if (open === undefined) {
    open =
      event.tags.some(([name]) => name === "public") &&
      !event.tags.some(([name]) => name === "private" || name === "hidden") &&
      !event.tags.some(([name, value]) => name === "t" && value === "dm");
    opens.set(event, open);
  }
  return open;
}

/** A Set that reports each change it takes. */
class CountedSet<T> extends Set<T> {
  constructor(private readonly changed: () => void) {
    super();
  }
  override add(value: T) {
    if (!this.has(value)) this.changed();
    return super.add(value);
  }
  override delete(value: T) {
    const deleted = super.delete(value);
    if (deleted) this.changed();
    return deleted;
  }
  override clear() {
    if (this.size) this.changed();
    super.clear();
  }
}

/** A Map that reports each change it takes. */
class CountedMap<K, V> extends Map<K, V> {
  constructor(private readonly changed: () => void) {
    super();
  }
  override set(key: K, value: V) {
    if (!this.has(key) || this.get(key) !== value) this.changed();
    return super.set(key, value);
  }
  override delete(key: K) {
    const deleted = super.delete(key);
    if (deleted) this.changed();
    return deleted;
  }
  override clear() {
    if (this.size) this.changed();
    super.clear();
  }
}

/** NIP-29 discovery: relay-authored replaceable metadata (39000) and rosters
 * (39002), the latter signed by a channel's membership authority instead when
 * the relay supports NIP-MA and the channel's metadata names one. */
export class DiscoveryState {
  /** Counts changes to every field `get` and `canAccess` read. An unchanged
   * revision lets callers reuse their results. */
  private changes = 0;
  get revision() {
    return this.changes;
  }
  private readonly changed = () => {
    this.changes++;
  };
  private lastReadable:
    | { changes: number; channels: readonly ChannelSummary[] }
    | undefined;
  private denied = new CountedSet<string>(this.changed);
  /** Denied only because a complete read omitted them; a later one can list them again. */
  private absent = new CountedSet<string>(this.changed);
  /** Denied by the relay's answer for the channel itself (see `revoked`). */
  private revokedIds = new Set<string>();
  /** Fresh public resolution can restore reading while membership remains denied. */
  private confirmedPreviews = new CountedSet<string>(this.changed);
  private suspended = new CountedSet<string>(this.changed);
  private closed = false;
  private get complete() {
    return this.closed;
  }
  private set complete(value: boolean) {
    if (value !== this.closed) this.changed();
    this.closed = value;
  }
  private cached = new CountedSet<string>(this.changed);
  accessRevision = 0;
  /** A scan that drops evidence cannot certify completeness. */
  overflowRevision = 0;
  private rosters = new CountedMap<string, RelayEvent>(this.changed);
  private rosterObservations = new Map<string, number>();
  private changedSavedChannels = new Set<string>();
  private metadata = new CountedMap<string, RelayEvent>(this.changed);
  private creations = new CountedMap<string, RelayEvent>(this.changed);
  /** Solo chats this device started whose signed metadata and roster have not
   * both arrived. Local display and intent only: never saved, never proof.
   * It stands in for access only until a signed roster decides it. */
  private starting = new CountedMap<string, ChannelSummary>(this.changed);
  private retainedBytes = 0;
  private rejectedVersions = new Map<
    string,
    Pick<RelayEvent, "id" | "created_at">
  >();
  /** NIP-MA: per channel, then per signer, the newest roster signed by a
   * key other than the relay's, waiting for the channel's metadata to say
   * whether that key is its membership authority. Counted in the byte
   * budget. Never access; never saved. */
  private held = new Map<string, Map<string, Held>>();
  /** NIP-MA: each channel's authority chain: the key that signs its lists,
   * or null while the relay does. Until a list settles it, the channel's
   * metadata names it. After that only signed lists move it: the
   * authority's handoff to another key or back to the relay, or, while the
   * relay holds the channel, an upgrade signed by an owner or the creator. */
  private chains = new Map<
    string,
    {
      authority: string | null;
      settled: boolean;
      /** The metadata in effect when the last list was taken live, or none
       * for a chain restored from disk. While no authority is held, the
       * relay names one only through metadata that supersedes this. */
      metadata?: RelayEvent | undefined;
    }
  >();
  /** NIP-MA: per channel, what a follow still owes, apart from what its
   * metadata says (`behind`): a step the chain took whose new signer's own
   * list is unread (`signer`, null for the relay), and a newer list naming the
   * viewer that the chain didn't take (`doubt`, its id), which says this
   * session's metadata may be stale; and a confirmation of the signer's own
   * latest list (`verify`), which something that acts on membership asked for
   * because "settled" only says the chain agrees with what was read, not that
   * the relay confirmed it lately. Cleared only by a read that asked
   * (`followed`), so a follow that failed or was cancelled stays owed.
   *
   * Each obligation is stamped (`*At`) with the `clock` when it was created or
   * renewed. A read clears only obligations it started with: those stamped at
   * or before the clock when the read began, or whose answer the response
   * itself supplies (a newer list than the one they follow, from the signer
   * they are about). One created while the read was in flight is about a list
   * the response can't have seen. */
  private owed = new Map<
    string,
    {
      signer?: string | null;
      signerAt?: number;
      /** The list whose step owes `signer`. */
      signerAfter?: RelayEvent;
      doubt?: string;
      doubtAt?: number;
      /** `writer`: the judge of a deletion asked, so only a read at writer
       * (strong) consistency settles it; `scan`: any read of the signer. */
      verify?: "scan" | "writer";
      verifyAt?: number;
      verifyAfter?: RelayEvent | undefined;
    }
  >();
  /** NIP-MA: per channel, the newest roster and metadata discovery refused for
   * any reason (its byte budget, the chain's rules, the community check). A
   * refusal is state, not a return value: while one is recorded the channel is
   * in transition, never `unknown` and never `settled`, so every decider that
   * asks `membership` treats what the relay said and discovery wouldn't take
   * as unknown, not as absence. Only a later list or metadata that discovery
   * takes, at least as new, clears it, or the channel being dropped. A record
   * is an id and a timestamp, at most two per channel. */
  private refused = new Map<
    string,
    {
      roster?: Pick<RelayEvent, "id" | "created_at">;
      metadata?: Pick<RelayEvent, "id" | "created_at">;
    }
  >();
  private clock = 0;
  /** What a read records when it starts, to pass to `followed`. */
  snapshot(): number {
    return this.clock;
  }
  /** Channels the writer's cleanup (a failed send, a confirmed leave) is
   * judging, with how many judgments are: until the last one ends
   * (`endRecheck`), only a read at writer (strong) consistency clears
   * anything a follow owes them, hop after hop. The confirming read of the
   * signer can itself return a handoff, and the step it owes (the next
   * signer's list) is part of the same judgment. Judgments overlap (a sweep
   * and a leave, two sweeps), so one ending must not release another. */
  private writerWait = new Map<string, number>();
  /** The handoff each channel's confirmation read last verified, and when,
   * so a scan that returns the same retained handoff doesn't owe another read
   * each time. A different handoff, or the same one after
   * `HANDOFF_RECHECK_MS` (monotonic ms, like the store's stall backoff), is
   * owed one: only a read can tell whether the next authority has published
   * since. */
  private verifiedHandoffs = new Map<string, { id: string; at: number }>();
  /** The doubted list a completed follow left unexplained, so scans that
   * return it again don't ask again. */
  private examined = new Map<string, string>();
  /** Channels a complete read would have revoked by omission while their
   * membership was in transition. */
  private kept = new Set<string>();
  constructor(
    readonly viewer: string,
    readonly relayAuthor: string,
    readonly maxBytes = 256 * 1024 * 1024,
    /** The relay supports NIP-MA: a channel whose metadata names a
     * membership authority has its roster signed by that key instead. */
    readonly membershipAuthority = false,
    /** The relay's community from NIP-11, for a channel whose metadata
     * carries none (relays from before every 39000 had one). */
    readonly relayCommunity?: string,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw new Error("Invalid discovery byte budget");
  }
  private store(
    map: Map<string, RelayEvent>,
    id: string,
    event: RelayEvent,
  ): boolean {
    const previous = map.get(id);
    const bytes =
      this.retainedBytes +
      cachedByteSize(event) -
      (previous ? cachedByteSize(previous) : 0);
    if (bytes > this.maxBytes) {
      this.overflowRevision++;
      return false;
    }
    this.invalidateSummary(id);
    map.set(id, event);
    this.retainedBytes = bytes;
    return true;
  }
  private olderThanRejected(event: RelayEvent, id: string): boolean {
    const rejected = this.rejectedVersions.get(`${event.kind}:${id}`);
    return (
      !!rejected &&
      (event.created_at < rejected.created_at ||
        (event.created_at === rejected.created_at && event.id > rejected.id))
    );
  }
  /** The one answer to who signs a channel's roster, for every reader that
   * acts on membership or on its absence. `signer` is the key whose lists the
   * chain of signed steps reached (the relay off NIP-MA or for an ordinary
   * channel). The channel is in `transition` when its metadata names another
   * authority than that chain, or a follow is owed (see `owed`): then no
   * answer about membership is final, so nothing may be revoked or authorized
   * from it. It is `unknown` on a NIP-MA relay until the channel's metadata
   * has been seen: the signer may not be the relay. */
  membership(id: string): {
    signer: string;
    status: "settled" | "transition" | "unknown";
  } {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (!this.membershipAuthority)
      return { signer: this.relayAuthor, status: "settled" };
    const refused = this.refused.has(id);
    if (!chain)
      return {
        signer: this.relayAuthor,
        status: refused ? "transition" : "unknown",
      };
    return {
      signer: chain.authority ?? this.relayAuthor,
      status:
        this.behind(id) || this.owed.has(id) || refused
          ? "transition"
          : "settled",
    };
  }
  /** Who signs this channel's roster now. Callers that act on membership
   * ask `membership` and check its status. */
  rosterSigner(id: string): string {
    return this.membership(id).signer;
  }
  /** The keys whose lists can count for this channel now, for a read's
   * `authors`: its roster signer, whose latest list is its handoff once it
   * hands off; the signer of the list it holds, which stays the list after a
   * handoff until the next authority publishes; and, while the relay holds
   * the channel but its metadata names an authority, that authority and the
   * owners and creator who could have signed the upgrade. */
  rosterAuthors(id: string): string[] {
    const authors = new Set([this.rosterSigner(id)]);
    const roster = this.rosters.get(id);
    if (roster) authors.add(roster.pubkey);
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (chain?.authority === null && this.behind(id)) {
      const named = metadataMembershipAuthority(this.metadata.get(id));
      if (named) authors.add(named);
      for (const owner of roster ? this.parse(roster).owners : [])
        authors.add(owner);
      const creator = this.creator(id);
      if (creator) authors.add(creator);
    }
    return [...authors];
  }
  /** The one answer to "which list counts now" for every decision about a
   * channel's membership, roles or permissions. `authors` are the keys a
   * decision's read asks (`rosterAuthors`, so a newer list from the next
   * authority is found when one exists). `roster` is the list that counts:
   * the held one, when the channel is settled and its signer is one of
   * `authors`. During a handoff the outgoing authority's list stays current
   * until the next authority publishes (NIP-MA, "Handoff"), so a settled
   * channel can count a list its signer no longer signs. In any other state
   * there is no answer: unconfirmed, never a "no". */
  currentRoster(id: string): {
    status: "settled" | "transition" | "unknown";
    authors: string[];
    roster: RelayEvent | undefined;
  } {
    const { status } = this.membership(id);
    const authors = this.rosterAuthors(id);
    const roster = this.rosters.get(id);
    return {
      status,
      authors,
      roster:
        status === "settled" && roster && authors.includes(roster.pubkey)
          ? roster
          : undefined,
    };
  }
  /** NIP-MA: the channel is settled on the relay as its signer and isn't
   * public. The relay removes a leaver's access before it emits the roster, so
   * on such a channel a writer-consistency read of the relay's list that
   * returned nothing is the viewer's loss (the evidence is the read's own: see
   * the store's `settle`); a failed read is no answer at all. A channel whose
   * metadata names an authority (an upgrade) is not settled on the relay. */
  relayManagedPrivate(id: string): boolean {
    return (
      this.membership(id).status === "settled" &&
      this.rosterSigner(id) === this.relayAuthor &&
      !this.open(id)
    );
  }
  /** NIP-MA: the channel's metadata names an authority (or none) other than
   * the one its settled chain reached, so this session missed a signed step:
   * a handoff, which the outgoing authority's latest list holds, or an
   * upgrade. Reading `rosterAuthors` again takes the next step. */
  private behind(id: string): boolean {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (!chain?.settled) return false;
    const metadata = this.metadata.get(id);
    return (
      !!metadata &&
      (metadataMembershipAuthority(metadata) ?? null) !== chain.authority
    );
  }
  /** What a read just applied for these channels satisfies: it asked for the
   * lists of `authors`, and, when `metadata`, for the channel's kind:39000.
   * Call after applying what it returned: obligations clear only on evidence
   * discovery accepted, and what the apply itself owes is stamped after the
   * read began, so it stays. A step whose signer the read didn't ask for
   * stays owed. */
  followed(
    id: string,
    authors: readonly string[],
    metadata: boolean,
    /** The read was at writer (strong) consistency. */
    strong = false,
    /** `snapshot()` when the read started (every part's, for a split read). */
    since = Number.POSITIVE_INFINITY,
    /** The lists for this channel the response itself carries. Call this
     * after applying the response: only a list discovery took counts. */
    returned: readonly RelayEvent[] = [],
  ) {
    const owed = this.owed.get(id);
    // A list the response carried that discovery now holds. One it rejected is
    // no evidence of anything (and is recorded as a refusal: see `refused`).
    const held = this.rosters.get(id);
    const supplied = returned.filter((event) => event.id === held?.id);
    // Obligations created while the read was in flight stay, unless the
    // response carries a list newer than the one they follow, from the signer
    // they are about.
    const started = (
      at: number | undefined,
      signer: string | null | undefined,
      after: RelayEvent | undefined,
    ) =>
      at === undefined ||
      at <= since ||
      supplied.some(
        (event) =>
          event.pubkey === (signer ?? this.relayAuthor) &&
          (!after || (event.id !== after.id && newer(after, event) === event)),
      );
    // A read that asked the signer verified the handoff held, if it is one:
    // unless the held list was taken after the read began.
    const roster = this.rosters.get(id);
    if (
      roster &&
      this.handoff(roster) &&
      authors.includes(this.rosterSigner(id)) &&
      started(owed?.signerAt, owed?.signer, owed?.signerAfter) &&
      started(owed?.verifyAt, this.rosterSigner(id), owed?.verifyAfter)
    )
      this.verifiedHandoffs.set(id, {
        id: roster.id,
        at: performance.now(),
      });
    if (!owed) return;
    // While the writer's cleanup judges the channel, a replica read, or a
    // background follow that a strong caller shared, settles none of it.
    const replica = this.writerWait.has(id) && !strong;
    const asked =
      !replica &&
      (owed.signer === undefined ||
        (authors.includes(owed.signer ?? this.relayAuthor) &&
          started(owed.signerAt, owed.signer, owed.signerAfter)));
    if (asked) {
      delete owed.signer;
      delete owed.signerAt;
      delete owed.signerAfter;
    }
    if (
      metadata &&
      !replica &&
      owed.doubt !== undefined &&
      ((owed.doubtAt ?? 0) <= since ||
        // The same list came back with the fresh metadata, and is still
        // rejected: what it said is explained.
        returned.some((event) => event.id === owed.doubt))
    ) {
      this.examined.set(id, owed.doubt);
      delete owed.doubt;
      delete owed.doubtAt;
    }
    // The read asked the signer whose list the viewer would be judged by,
    // without `#p`: its latest list, handoff or not, is what the session has.
    // A deletion's judge needs the writer's answer: a replica read, or a
    // background follow another caller shared, can't clear it.
    if (
      owed.verify &&
      (strong || owed.verify === "scan") &&
      authors.includes(this.rosterSigner(id)) &&
      started(owed.verifyAt, this.rosterSigner(id), owed.verifyAfter)
    ) {
      delete owed.verify;
      delete owed.verifyAt;
      delete owed.verifyAfter;
    }
    if (
      owed.signer === undefined &&
      owed.doubt === undefined &&
      owed.verify === undefined
    )
      this.owed.delete(id);
  }
  /** Something is about to act on this channel's membership or its absence
   * (the writer's cleanup of a failed send), or a scan would confirm it from a
   * handoff alone: the signer's latest list is owed a read without `#p`, even
   * though the chain is settled, since a lagging replica or a missed update
   * can leave a settled chain on a list the relay has since replaced. */
  recheck(id: string, writer = false) {
    if (!this.membershipAuthority) return;
    // A channel nothing is known of yet owes the confirmation as soon as its
    // metadata names an authority (see `accept`): the writer's first answer
    // can be the one that tells whose list to ask for.
    if (writer) this.writerWait.set(id, (this.writerWait.get(id) ?? 0) + 1);
    this.owe(id, writer);
  }
  /** The signer's latest list is owed a read without `#p` (see `recheck`). */
  private owe(id: string, writer: boolean) {
    if (!this.chains.has(id)) return;
    const owed = this.owed.get(id);
    this.owed.set(id, {
      ...owed,
      verify: writer || owed?.verify === "writer" ? "writer" : "scan",
      verifyAt: ++this.clock,
      verifyAfter: this.rosters.get(id),
    });
  }
  /** One writer judgment is done with this channel (it judged it, or gave
   * up). When the last one is, reads of any consistency clear what a follow
   * owes again. */
  endRecheck(id: string) {
    const count = this.writerWait.get(id);
    // No judgment holds it: nothing to release, and another's state to keep.
    if (count === undefined) return;
    const left = count - 1;
    if (left > 0) {
      this.writerWait.set(id, left);
      return;
    }
    this.writerWait.delete(id);
    const owed = this.owed.get(id);
    if (owed?.verify === "writer") owed.verify = "scan";
  }
  /** Whether a follow owes this channel its metadata: nothing is known of it
   * yet, a list the chain didn't take says what it has may be stale, or it
   * disagrees with the chain (which can be the metadata that is behind, once
   * a handoff moved the chain past it). */
  needsMetadata(id: string): boolean {
    return (
      this.membershipAuthority &&
      (!this.chains.has(id) ||
        this.owed.get(id)?.doubt !== undefined ||
        this.owed.get(id)?.verify !== undefined ||
        this.behind(id))
    );
  }
  /** Channels a complete scan left undecided: they were in transition, so
   * being absent from it proves nothing. They keep their saved row, and their
   * follow is retried by every scan. */
  undecidedMembership(): string[] {
    return [...this.kept].filter(
      (id) => this.membership(id).status === "transition",
    );
  }
  /** Channels a complete read left in the list on account of an unfinished
   * transition, and are settled now: a new read can decide them. */
  takeKept(): string[] {
    const decided = [...this.kept].filter(
      (id) => this.membership(id).status !== "transition",
    );
    for (const id of decided) this.kept.delete(id);
    return decided;
  }
  private creator(id: string): string | undefined {
    const metadata = this.metadata.get(id);
    const roster = this.rosters.get(id);
    return (
      (metadata && channelIdentity(metadata)?.creator) ||
      (roster && channelIdentity(roster)?.creator) ||
      undefined
    );
  }
  /** Whether a 39002 counts for its channel, whose metadata is known: from
   * its roster signer, or a step in the channel's authority chain. Whether
   * it is newer than the list held is checked where it is stored. */
  private counts(id: string, list: RelayEvent): boolean {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (!chain) return list.pubkey === this.rosterSigner(id);
    if (!chain.settled)
      return firstListCounts(
        this.metadata.get(id),
        list,
        this.relayAuthor,
        true,
        this.relayCommunity,
      );
    if (
      list.pubkey !== this.relayAuthor &&
      !listCommunityMatches(
        list,
        metadataCommunity(this.metadata.get(id)) ?? this.relayCommunity,
      )
    )
      return false;
    const roster = this.rosters.get(id);
    // The list held counts again, such as a handoff the relay still serves.
    if (roster?.id === list.id) return true;
    const named = listMembershipAuthority(list);
    if (named === false) return false;
    // NIP-MA ("trusting client"): while the relay's newer metadata names an
    // authority the chain hasn't reached, a list the relay signs doesn't
    // count: the relay may be hiding the upgrade's list. The channel stays in
    // transition until that authority's list, or the upgrade, arrives.
    if (list.pubkey === this.relayAuthor && this.upgradePending(id))
      return false;
    if (list.pubkey === this.rosterSigner(id)) return true;
    if (chain.authority !== null || list.pubkey === this.relayAuthor)
      return false;
    // NIP-MA ("Readers"): while no authority is held (the relay holds the
    // channel, or a handoff to none was taken), the relay's metadata names
    // it. That is how an upgrade this session missed counts when the list that
    // followed it, with no `membership_authority`, replaced the upgrade.
    // Never while an authority is held: only its signed handoff moves it.
    // The metadata must supersede the metadata the chain was last aligned
    // with, or it is what that step (a handoff to none) already left behind.
    // Metadata and lists are ordered separately, so only metadata compares.
    const metadata = this.metadata.get(id);
    const pinned = chain.metadata;
    if (
      metadata &&
      list.pubkey === metadataMembershipAuthority(metadata) &&
      (!pinned ||
        (pinned.id !== metadata.id && newer(pinned, metadata) === metadata))
    )
      return true;
    // An upgrade: a list from an owner of the current list, or from its
    // creator, naming a key.
    return (
      !!named &&
      (list.pubkey === this.creator(id) ||
        (!!roster && this.parse(roster).owners.includes(list.pubkey)))
    );
  }
  /** The key that signs a channel's lists once `list` is taken: the key it
   * names (null for the relay), else its own signer. */
  private signerOf(list: RelayEvent): string | null {
    if (list.pubkey === this.relayAuthor) return null;
    const named = listMembershipAuthority(list);
    return named === undefined || named === false ? list.pubkey : named;
  }
  /** A list the chain didn't take names the viewer and is newer than the
   * roster held: this session may have missed a step, and its metadata may
   * be stale. Not an old list the relay keeps serving. */
  private doubt(id: string, list: RelayEvent) {
    const chain = this.chains.get(id);
    const roster = this.rosters.get(id);
    if (
      !this.membershipAuthority ||
      !chain?.settled ||
      list.kind !== 39002 ||
      !hasTag(list, "p", this.viewer) ||
      list.pubkey === this.rosterSigner(id) ||
      (roster && newer(roster, list) !== list) ||
      this.examined.get(id) === list.id
    )
      return;
    this.owed.set(id, {
      ...this.owed.get(id),
      doubt: list.id,
      doubtAt: ++this.clock,
    });
  }
  /** After a list is taken: it settles the chain, and moves it to the signer
   * the list leaves in charge (`signerOf`). A handoff or upgrade owes a read
   * of the next signer's own list, which may already be out, even when the
   * metadata already named that key (a first list on a fresh session) and the
   * chain doesn't move. */
  private advance(id: string, list: RelayEvent, live = true) {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (!chain || !this.metadata.has(id)) return;
    chain.settled = true;
    // A list restored from disk was taken under metadata this session never
    // saw, which may be older than what sits beside it. A live list moves the
    // baseline only when the metadata agrees with the step it took: a lagging
    // relay list taken after metadata already names an authority must not
    // make that metadata the baseline, or the authority's own list could
    // never supersede it. A signed handoff to `none` always does, which is
    // what fences the stale metadata naming its outgoing authority.
    if (live) {
      const metadata = this.metadata.get(id);
      const agrees =
        (metadataMembershipAuthority(metadata) ?? null) === this.signerOf(list);
      const toNone =
        list.pubkey !== this.relayAuthor &&
        listMembershipAuthority(list) === null;
      if (agrees || toNone) chain.metadata = metadata;
    }
    const named =
      list.pubkey === this.relayAuthor
        ? undefined
        : listMembershipAuthority(list);
    if (named !== undefined && named !== false && named !== list.pubkey)
      this.owed.set(id, {
        ...this.owed.get(id),
        signer: named,
        signerAt: ++this.clock,
        signerAfter: list,
      });
    const signer = this.signerOf(list);
    if (signer === chain.authority) return;
    chain.authority = signer;
    // A confirmation owed of the signer before is owed again of this one.
    const owed = this.owed.get(id);
    if (owed?.verify) {
      owed.verifyAt = ++this.clock;
      owed.verifyAfter = list;
    }
    this.invalidateSummary(id);
  }
  private hold(id: string, held: Held): void {
    const signers = this.held.get(id) ?? new Map<string, Held>();
    const previous = signers.get(held.event.pubkey);
    if (previous && newer(previous.event, held.event) !== held.event) return;
    const bytes =
      this.retainedBytes +
      cachedByteSize(held.event) -
      (previous ? cachedByteSize(previous.event) : 0);
    if (bytes > this.maxBytes) {
      this.overflowRevision++;
      return;
    }
    this.retainedBytes = bytes;
    signers.set(held.event.pubkey, held);
    this.held.set(id, signers);
  }
  /** Drops this channel's held rosters, or only those `keep` refuses. */
  private release(id: string, keep: (held: Held) => boolean = () => false) {
    const signers = this.held.get(id);
    if (!signers) return [];
    const released: Held[] = [];
    for (const [signer, held] of signers) {
      if (keep(held)) continue;
      signers.delete(signer);
      this.retainedBytes -= cachedByteSize(held.event);
      released.push(held);
    }
    if (!signers.size) this.held.delete(id);
    return released;
  }
  /** A saved list, restored before this session took any: the signed step
   * the last session's chain reached, which the saved row keeps without a
   * field of its own, since the key that signs the next list is the one the
   * list names, else its own signer. It seeds the chain, even when the saved
   * metadata, which can be newer, names another key: that says the session
   * is behind, and only signed lists move the chain from here. */
  private restores(id: string, list: RelayEvent): boolean {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (
      !chain ||
      chain.settled ||
      list.kind !== 39002 ||
      (list.pubkey !== this.relayAuthor &&
        !listCommunityMatches(
          list,
          metadataCommunity(this.metadata.get(id)) ?? this.relayCommunity,
        )) ||
      listMembershipAuthority(list) === false
    )
      return false;
    chain.authority = this.signerOf(list);
    chain.settled = true;
    chain.metadata = undefined;
    this.invalidateSummary(id);
    return true;
  }
  /** Records newer evidence discovery refused (see `refused`). A roster only
   * counts if its signer is one the chain could take lists from. */
  private refuse(id: string, event: RelayEvent) {
    // A relay list ignored for a pending upgrade is not newer evidence: the
    // channel is already in transition for the metadata, and the authority's
    // own list must be able to end it.
    if (
      event.kind === 39002 &&
      event.pubkey === this.relayAuthor &&
      this.upgradePending(id)
    )
      return;
    const key = event.kind === 39000 ? "metadata" : "roster";
    const held =
      key === "metadata" ? this.metadata.get(id) : this.rosters.get(id);
    if (held && newer(held, event) !== event) return;
    if (key === "roster" && !this.rosterAuthors(id).includes(event.pubkey))
      return;
    const entry = this.refused.get(id) ?? {};
    const before = entry[key];
    if (before && newer(before, event) === before) return;
    // Only the version is kept: the refused body stays out of memory, so the
    // byte budget that refused it is not outrun by its own refusal record.
    entry[key] = { id: event.id, created_at: event.created_at };
    this.refused.set(id, entry);
  }
  /** Discovery took `event`: a refusal at least as old is over. */
  private accepted(id: string, event: RelayEvent) {
    const entry = this.refused.get(id);
    if (!entry) return;
    const key = event.kind === 39000 ? "metadata" : "roster";
    const refused = entry[key];
    if (refused && (refused.id === event.id || newer(refused, event) === event))
      delete entry[key];
    if (!entry.metadata && !entry.roster) this.refused.delete(id);
  }
  /** Whether a 39000/39002 comes from the key that speaks for it: metadata
   * from the relay; a roster from the channel's membership authority when
   * its metadata names one, else from the relay. A roster from another key
   * that arrives before the channel's metadata is held until it does. */
  private signedBy(
    event: RelayEvent,
    id: string,
    cached: boolean,
    observedAt: number | undefined,
    receivedAt: number | undefined,
  ): boolean {
    if (event.kind === 39000) return event.pubkey === this.relayAuthor;
    if (this.metadata.has(id)) {
      if (cached && this.restores(id, event)) return true;
      const counts = this.counts(id, event);
      if (!counts) {
        this.doubt(id, event);
        this.refuse(id, event);
      }
      return counts;
    }
    if (event.pubkey === this.relayAuthor) return true;
    if (this.membershipAuthority)
      this.hold(id, { event, cached, observedAt, receivedAt });
    return false;
  }
  /** NIP-MA: the relay holds the channel, but metadata newer than the one the
   * chain was last aligned with names an authority, which the chain hasn't
   * reached (its list or the upgrade hasn't been seen). */
  private upgradePending(id: string): boolean {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (!chain?.settled || chain.authority !== null) return false;
    const metadata = this.metadata.get(id);
    if (!metadata || !metadataMembershipAuthority(metadata)) return false;
    const pinned = chain.metadata;
    return (
      !pinned ||
      (pinned.id !== metadata.id && newer(pinned, metadata) === metadata)
    );
  }
  /** NIP-MA: a list from an earlier step of its channel's chain, such as a
   * handoff the relay keeps serving, that a newer list from another key has
   * replaced. It says whom that step listed, not who is listed now, so it
   * can't keep a channel the current list dropped the viewer from. */
  superseded(event: RelayEvent): boolean {
    if (!this.membershipAuthority || event.kind !== 39002) return false;
    const id = tag(event, "d");
    const held = id ? this.rosters.get(id) : undefined;
    return (
      !!held &&
      held.pubkey !== event.pubkey &&
      newer(held, event) === held &&
      held.id !== event.id
    );
  }
  /** A 39002 from a key whose list can count for its channel
   * (`rosterAuthors`). Taking it still checks the chain. */
  rosterSignedBy(event: RelayEvent): boolean {
    const id = event.kind === 39002 ? tag(event, "d") : undefined;
    return !!id && this.rosterAuthors(id).includes(event.pubkey);
  }
  /** Roster authors for these channels, for a read's `authors`. */
  rosterSigners(ids: Iterable<string>): string[] {
    return [...new Set([...ids].flatMap((id) => this.rosterAuthors(id)))];
  }
  /** How many lists a read of these channels' `rosterSigners` can return:
   * the relay serves the latest list of each author for each channel, and
   * handoffs stay served, so a key shared across channels (a service
   * authority) can have a list in several. One per channel off NIP-MA.
   * Callers drop lists whose signer isn't one of their own channel's
   * `rosterAuthors` (`rosterSignedBy`). */
  rosterCapacity(ids: Iterable<string>): number {
    const channels = [...new Set(ids)];
    return this.rosterSigners(channels).length * channels.length;
  }
  /** Whether a roster is held for metadata that may name its signer. */
  holds(id: string): boolean {
    return this.held.has(id);
  }
  /** Whether a viewer-scoped 39002 read, once applied, counts as listing its
   * channel, for keeping it when a complete scan omits others: it is the
   * roster discovery took, one held until the channel's metadata says whether
   * its key signs the roster, or an older list naming the viewer from the held
   * roster's signer (or one the chain would take) while the held roster names
   * them too. Any other list (another key's, or an upgrade the chain didn't
   * take) lists nothing. */
  listed(event: RelayEvent): boolean {
    const id = event.kind === 39002 ? tag(event, "d") : undefined;
    if (!id) return false;
    const taken = this.rosters.get(id)?.id === event.id;
    // A list that names another key says who was a member before that key
    // took over, not who is now: counting the viewer from it alone confirms
    // nothing, so the next signer's latest list is owed a read (`recheck`),
    // even from a settled chain and a duplicate.
    if (taken && this.handoff(event)) {
      const seen = this.verifiedHandoffs.get(id);
      if (
        !seen ||
        seen.id !== event.id ||
        performance.now() - seen.at > HANDOFF_RECHECK_MS
      )
        this.recheck(id);
    }
    if (taken || this.held.get(id)?.has(event.pubkey)) return true;
    // A lagging replica can return an older list that still names the viewer
    // while a newer one is held. It must keep the channel (omission from the
    // complete set revokes it), but only for as long as the held list names
    // the viewer too, and it is never the roster: what discovery takes is
    // unchanged. An older list of another key, or one the chain wouldn't take
    // from, is a stale step and keeps nothing (`superseded`).
    const held = this.rosters.get(id);
    return (
      !!held &&
      hasTag(held, "p", this.viewer) &&
      hasTag(event, "p", this.viewer) &&
      newer(held, event) === held &&
      (event.pubkey === held.pubkey ||
        this.rosterAuthors(id).includes(event.pubkey))
    );
  }
  /** Whether a list hands its channel to another key, or back to the relay. */
  private handoff(list: RelayEvent): boolean {
    if (!this.membershipAuthority || list.pubkey === this.relayAuthor)
      return false;
    const named = listMembershipAuthority(list);
    return named === null || (!!named && named !== list.pubkey);
  }
  /** Returns whether visible state changed. Events from other authors are ignored, not trusted. */
  accept(
    event: RelayEvent,
    cached = false,
    observedAt?: number,
    receivedAt = observedAt,
    scanObservations?: Set<string>,
  ): boolean {
    let changed = this.acceptSigned(
      event,
      cached,
      observedAt,
      receivedAt,
      scanObservations,
    );
    if (event.kind !== 39000) return changed;
    const id = tag(event, "d");
    if (!id || !this.metadata.has(id)) return changed;
    // Until a list settles the chain, metadata names the authority. After
    // that, metadata never moves it (NIP-MA: "an update to kind:39000 never
    // moves a reader's pin"); metadata naming another authority only marks
    // the chain `behind`, for the store to follow the signed steps.
    const chain = this.chains.get(id);
    if (this.membershipAuthority && !chain?.settled) {
      const named = metadataMembershipAuthority(this.metadata.get(id)) ?? null;
      if (chain?.authority !== named) {
        this.chains.set(id, { authority: named, settled: false });
        // The writer's cleanup is judging a channel it knew nothing of: its
        // signer is now known to be a key, whose latest list it must read,
        // unfiltered, before anything is concluded.
        if (named !== null && this.writerWait.has(id)) this.owe(id, true);
        this.invalidateSummary(id);
      }
    }
    // A roster taken before the chain settled counts only if the chain the
    // metadata names would take it. A settled chain took its roster itself.
    const roster = this.rosters.get(id);
    if (roster && !this.chains.get(id)?.settled) {
      const restored = this.cached.has(id) && this.restores(id, roster);
      if (restored || this.counts(id, roster))
        this.advance(id, roster, !restored);
      else {
        const accessible = this.canAccess(id);
        this.invalidateSummary(id);
        this.retainedBytes -= cachedByteSize(roster);
        this.rosters.delete(id);
        this.rosterObservations.delete(id);
        this.cached.delete(id);
        if (accessible && !this.canAccess(id)) this.accessRevision++;
        changed = true;
      }
    }
    // Oldest first, since each list taken can move the chain to the next.
    const released = this.release(id).sort(
      (a, b) =>
        a.event.created_at - b.event.created_at ||
        (a.event.id < b.event.id ? 1 : -1),
    );
    for (const held of released)
      changed =
        this.acceptSigned(
          held.event,
          held.cached,
          held.observedAt,
          held.receivedAt,
          scanObservations,
        ) || changed;
    return changed;
  }
  private acceptSigned(
    event: RelayEvent,
    cached = false,
    observedAt?: number,
    receivedAt = observedAt,
    scanObservations?: Set<string>,
  ): boolean {
    if (event.kind === 9007) {
      const id = tag(event, "h");
      const metadata = id && this.metadata.get(id);
      if (!id || !metadata || !huddleCreation(event, metadata)) return false;
      if (this.creations.get(id)?.id === event.id) return false;
      const stored = this.store(this.creations, id, event);
      if (stored && !cached) this.changedSavedChannels.add(id);
      return stored;
    }
    if (event.kind !== 39000 && event.kind !== 39002) return false;
    const id = tag(event, "d");
    if (!id || !this.signedBy(event, id, cached, observedAt, receivedAt))
      return false;
    const map = event.kind === 39002 ? this.rosters : this.metadata;
    const previous = map.get(id);
    const coordinate = `${event.kind}:${id}`;
    if (this.olderThanRejected(event, id)) return false;
    const next = newer(previous, event);
    const accessible = this.canAccess(id);
    if (next !== previous && !this.store(map, id, next)) {
      this.refuse(id, event);
      // Keep the version when its full body cannot fit. Older evidence cannot regrant access.
      if (previous)
        this.rejectedVersions.set(coordinate, {
          id: event.id,
          created_at: event.created_at,
        });
      if (
        previous &&
        (event.kind === 39002 || (!this.authorized(id) && !openMetadata(event)))
      )
        this.deny(id);
      return false;
    }
    if (next !== previous) this.rejectedVersions.delete(coordinate);
    if (next.id === event.id) this.accepted(id, event);
    // Only this version or a newer one confirms saved membership. An older
    // response must not promote a newer disk roster into write authority.
    const confirmed =
      event.kind === 39002 &&
      !cached &&
      (next !== previous || event.id === previous?.id) &&
      this.cached.delete(id);
    if (
      event.kind === 39002 &&
      !cached &&
      next.id === event.id &&
      observedAt !== undefined
    ) {
      if (hasTag(event, "p", this.viewer)) {
        const prior =
          next === previous ? (this.rosterObservations.get(id) ?? 0) : 0;
        const observed =
          receivedAt !== undefined && prior > receivedAt
            ? observedAt
            : Math.max(prior, observedAt);
        if (observed !== prior || confirmed) {
          if (next === previous && scanObservations) scanObservations.add(id);
          else this.changedSavedChannels.add(id);
        }
        this.rosterObservations.set(id, observed);
      } else this.rosterObservations.delete(id);
    }
    if (next === previous) return confirmed;
    if (!cached) this.changedSavedChannels.add(id);
    if (event.kind === 39000 && !this.open(id))
      this.confirmedPreviews.delete(id);
    if (event.kind === 39002) {
      this.advance(id, event, !cached);
      this.absent.delete(id);
      if (cached) this.cached.add(id);
      if (
        previous &&
        hasTag(previous, "p", this.viewer) &&
        !hasTag(event, "p", this.viewer)
      ) {
        this.denied.add(id);
        this.revokedIds.add(id);
      } else if (hasTag(event, "p", this.viewer)) this.regrant(id);
      // A signed roster without the viewer ends the start it stood in for.
      if (!hasTag(event, "p", this.viewer)) this.starting.delete(id);
    } else if (previous && !this.rosters.has(id) && this.open(id))
      this.regrant(id);
    if (this.authorized(id) || (event.kind === 39000 && this.open(id)))
      this.suspended.delete(id);
    if (this.metadata.has(id) && this.authorized(id)) this.starting.delete(id);
    if (accessible && !this.canAccess(id)) this.accessRevision++;
    return true;
  }
  /** Lists a Solo chat this device is creating until the relay confirms it. */
  start(channel: ChannelSummary) {
    if (this.metadata.has(channel.id) || this.rosters.has(channel.id)) return;
    this.starting.set(channel.id, Object.freeze({ ...channel, pending: true }));
  }
  /** Returns whether a started chat was still awaiting confirmation. */
  abandon(id: string): boolean {
    return this.starting.delete(id);
  }
  isPending(id: string): boolean {
    return this.starting.has(id);
  }
  /** A started chat no signed roster has decided yet. */
  private undecided(id: string) {
    return this.starting.has(id) && !this.rosters.has(id);
  }
  deny(id: string) {
    // A read can race the chat's own creation; only abandon() or a signed
    // roster ends a start.
    if (this.undecided(id)) return;
    // A relay denial outranks an omission that a later read could undo.
    this.absent.delete(id);
    if (!this.canAccess(id) && !this.suspended.has(id)) return;
    this.accessRevision++;
    this.suspended.delete(id);
    this.confirmedPreviews.delete(id);
    this.denied.add(id);
  }
  private regrant(id: string) {
    this.denied.delete(id);
    this.revokedIds.delete(id);
  }
  /** `deny`, on the relay's answer for this channel itself: a denied read of
   * it, or a removal. */
  revoke(id: string) {
    this.deny(id);
    if (this.denied.has(id)) this.revokedIds.add(id);
  }
  /** The relay ended the viewer's access to this channel itself: it denied a
   * read of the channel, or its roster dropped the viewer. That settles the
   * channel without a complete roster read. Not a channel a roster read only
   * omitted, nor one denied with every other when the roster was refused. */
  revoked(id: string): boolean {
    return this.revokedIds.has(id) && this.denied.has(id);
  }
  /** A CLOSED preview is unreadable pending fresh evidence, not permanently denied. */
  suspend(id: string): boolean {
    if (this.authorized(id) || !this.get(id)?.readOnly) return false;
    this.suspended.add(id);
    this.accessRevision++;
    return true;
  }
  suspendedChannels(): string[] {
    return [...this.suspended];
  }
  /** A CLOSED preview comes back only on evidence discovery took from this
   * response, read after applying it: the public metadata it now holds (not
   * an older version a lagging replica returned, and only if it is public), or
   * a roster it holds that lists the viewer. Anything else leaves it
   * suspended. */
  resumeAccepted(id: string, returned: readonly RelayEvent[]): boolean {
    // Newer evidence refused for this channel (a private version that didn't
    // fit) makes what is held stale, however public it says it is.
    if (this.refused.has(id)) return false;
    const metadata = this.metadata.get(id);
    const roster = this.rosters.get(id);
    const publicNow =
      !!metadata &&
      openMetadata(metadata) &&
      returned.some((event) => event.id === metadata.id);
    const granted =
      !!roster &&
      this.authorized(id) &&
      returned.some((event) => event.id === roster.id);
    if (!publicNow && !granted) return false;
    const resumed = this.suspended.delete(id);
    if (publicNow && this.denied.has(id)) {
      const changed = !this.confirmedPreviews.has(id);
      this.confirmedPreviews.add(id);
      return resumed || changed;
    }
    return resumed;
  }
  /** A complete viewer-scoped roster read proves absence: rosters it omitted no longer include the viewer. */
  rosterVersions(): ReadonlyMap<string, RelayEvent> {
    return new RosterVersions(
      this.rosters,
      new Set(
        [...this.held.values()].flatMap((signers) => [...signers.values()]),
      ),
    );
  }
  /** Channels whose signed metadata is retained, joined or not. */
  metadataIds(): string[] {
    return [...this.metadata.keys()];
  }
  retain(
    ids: ReadonlySet<string>,
    started: ReadonlyMap<string, RelayEvent>,
    /** A read complete only for these ids: it judges none of the others. */
    scope?: ReadonlySet<string>,
  ): boolean {
    const inScope = (id: string) => !scope || scope.has(id);
    let changed = !scope && !this.complete;
    if (!scope) this.complete = true;
    // Keep the last signed version: an old replay cannot undo authoritative loss.
    // A NIP-CL pass reads system channels through their own opt-in filter
    // into the same complete set, so one absence rule covers them too.
    for (const [id, roster] of this.rosters) {
      if (
        !inScope(id) ||
        !hasTag(roster, "p", this.viewer) ||
        started.get(id) !== roster
      )
        continue;
      // A lagging read replica can omit a roster; a later complete read that
      // lists the same version again restores what omission alone revoked.
      if (ids.has(id)) {
        if (this.absent.delete(id)) {
          this.denied.delete(id);
          this.changedSavedChannels.add(id);
        }
      } else if (this.membership(id).status === "transition") {
        // The chain is between signed steps: omitted by a list the session
        // can't judge yet is not removed. A later read decides it.
        this.kept.add(id);
      } else if (!this.denied.has(id)) {
        this.denied.add(id);
        this.absent.add(id);
        changed = true;
      }
    }
    // A held list the scan could have seen and omitted lists the viewer no
    // longer: metadata alone must not release it as membership. Lists that
    // arrived since the scan began are newer than it, and stay.
    if (started instanceof RosterVersions)
      for (const id of [...this.held.keys()])
        if (!ids.has(id) && inScope(id))
          this.release(
            id,
            (held) =>
              !started.held.has(held) || !hasTag(held.event, "p", this.viewer),
          );
    if (changed) this.accessRevision++;
    return changed;
  }
  denyAll() {
    for (const id of [...this.held.keys()]) this.release(id);
    this.accessRevision++;
    this.complete = true;
    this.starting.clear();
    this.changedSavedChannels.clear();
    this.absent.clear();
    this.confirmedPreviews.clear();
    for (const id of [...this.rosters.keys(), ...this.metadata.keys()])
      this.denied.add(id);
  }
  /** A restored snapshot grants local display only for known signed channels.
   * Close the unknown-access boundary before hydrating content. Fresh exact
   * resolution still grants omitted/capped channels; cache is not roster completeness. */
  restrictToKnown() {
    if (this.complete) return;
    this.complete = true;
    this.accessRevision++;
  }
  /** Unknown is not denied until a complete roster or local snapshot closes that boundary. */
  canAccess(id: string): boolean {
    if (this.undecided(id)) return true;
    if (this.suspended.has(id)) return false;
    if (this.denied.has(id))
      return this.confirmedPreviews.has(id) && this.open(id);
    const roster = this.rosters.get(id);
    if (roster && this.parse(roster).member) return true;
    return (
      this.open(id) || (!roster && !this.metadata.has(id) && !this.complete)
    );
  }
  /** Explicit signed public metadata grants reading, never membership. */
  private open(id: string): boolean {
    const event = this.metadata.get(id);
    return !!event && openMetadata(event);
  }
  canParticipate(id: string): boolean {
    if (this.undecided(id)) return true;
    const roster = this.rosters.get(id);
    return (
      this.canAccess(id) &&
      !this.denied.has(id) &&
      !this.cached.has(id) &&
      (roster ? this.parse(roster).member : !this.complete && !this.open(id))
    );
  }
  canWrite(id: string): boolean {
    return this.canParticipate(id) && this.viewerRole(id) !== "guest";
  }
  // Per signed roster event, so a large roster is not parsed, sorted and
  // scanned for the (fixed) viewer again on every `get` or access check.
  private readonly parsed = new WeakMap<
    RelayEvent,
    {
      member: boolean;
      members: readonly string[];
      owners: readonly string[];
      viewerRole: ChannelSummary["viewerRole"];
    }
  >();
  private parse(roster: RelayEvent) {
    let parsed = this.parsed.get(roster);
    if (!parsed) {
      parsed = {
        member: hasViewerEntry(roster, this.viewer),
        members: rosterKeys(roster),
        owners: rosterKeys(roster, "owner"),
        viewerRole: rosterViewerRole(roster, this.viewer),
      };
      this.parsed.set(roster, parsed);
    }
    return parsed;
  }
  private viewerRole(id: string): ChannelSummary["viewerRole"] {
    const roster = this.rosters.get(id);
    return roster && this.parse(roster).viewerRole;
  }
  authorized(id: string): boolean {
    const roster = this.rosters.get(id);
    return !this.denied.has(id) && !!roster && this.parse(roster).member;
  }
  rosterVersion(id: string): RelayEvent | undefined {
    return this.rosters.get(id);
  }
  metadataVersion(id: string): RelayEvent | undefined {
    return this.metadata.get(id);
  }
  named(id: string): boolean {
    return this.metadata.has(id);
  }
  byteHeadroom(): number {
    return this.maxBytes - this.retainedBytes;
  }
  name(id: string): string {
    const event = this.metadata.get(id);
    return (event && metadataName(event)) || id.slice(0, 8);
  }
  /** NIP-29 `hidden` marks channels (DMs) that are members-only and absent from channel directories. */
  hidden(id: string): boolean {
    const event = this.metadata.get(id);
    return !!event && event.tags.some((entry) => entry[0] === "hidden");
  }
  isPrivate(id: string): boolean {
    const event = this.metadata.get(id);
    return !!event && event.tags.some(([name]) => name === "private");
  }
  /** Bare `auto_join` flag: present only while the relay actually auto-adds (open, unarchived). */
  autoJoin(id: string): boolean {
    const event = this.metadata.get(id);
    return !!event && event.tags.some(([name]) => name === "auto_join");
  }
  isSolo(id: string): boolean {
    if (this.starting.has(id)) return true;
    const event = this.metadata.get(id);
    return !!event && soloChannelMetadata(event);
  }
  // The summary last built from a channel's signed events, keyed by its
  // roster or else its metadata, with the access it was built for. Callers
  // read summaries on every event batch, so an unchanged channel is not
  // parsed again and keeps its identity.
  private readonly summaries = new WeakMap<
    RelayEvent,
    {
      joined: boolean;
      cached: boolean;
      summary: ChannelSummary;
    }
  >();
  private invalidateSummary(id: string) {
    // The old key can survive a metadata change or a roster omission.
    const key = this.rosters.get(id) ?? this.metadata.get(id);
    if (key) this.summaries.delete(key);
  }
  get(id: string): ChannelSummary | undefined {
    const starting = this.starting.get(id);
    if (starting) return starting;
    if (!this.canAccess(id)) return;
    const joined = this.authorized(id);
    if (!joined && !this.open(id)) return;
    const key = this.rosters.get(id) ?? this.metadata.get(id);
    if (!key) return;
    const cached = this.cached.has(id);
    const last = this.summaries.get(key);
    if (last && last.joined === joined && last.cached === cached)
      return last.summary;
    // Shared by every caller from now on, so no caller may change it.
    const summary = Object.freeze(this.summarize(id));
    this.summaries.set(key, { joined, cached, summary });
    return summary;
  }
  private summarize(id: string): ChannelSummary {
    const event = this.metadata.get(id);
    // The relay tags system and group rosters too, so a roster that arrives before its
    // metadata (the full pass reads names later) never lists as a channel.
    const roster = this.rosters.get(id);
    const parsed = roster && this.parse(roster);
    const viewerRole = this.authorized(id) ? parsed?.viewerRole : undefined;
    const type = this.isSolo(id)
      ? "solo"
      : event
        ? tag(event, "t")
        : roster && hasTag(roster, "t", "system")
          ? "system"
          : roster && tag(roster, "t") === "group"
            ? "group"
            : undefined;
    const channelType =
      type === "stream" ||
      type === "forum" ||
      type === "dm" ||
      type === "system" ||
      type === "group" ||
      (type === "solo" && this.isSolo(id))
        ? type
        : undefined;
    const creation = this.creations.get(id);
    const huddle =
      event && creation && huddleCreation(creation, event)
        ? huddleParent(tag(creation, "about"))
        : undefined;
    const identity = event && channelIdentity(event);
    const authority = this.membershipAuthority
      ? this.chains.get(id)?.authority
      : undefined;
    const ttlSeconds = event && channelTtl(event);
    const ttlDeadline =
      ttlSeconds !== undefined && event ? channelTtlDeadline(event) : undefined;
    // Legacy generated rooms lack creation proof. This is presentation only;
    // their parent still needs independent signed lifecycle evidence.
    const legacyHuddle =
      event &&
      channelType === "stream" &&
      channelVisibility(event) === "private" &&
      ttlSeconds !== undefined &&
      metadataName(event) === `huddle-${id.slice(0, 8)}`;
    return {
      id,
      ...(huddle || legacyHuddle ? { huddle: true as const } : {}),
      ...(huddle ? { parentChannelId: huddle } : {}),
      ...(!this.authorized(id) || this.cached.has(id) || viewerRole === "guest"
        ? { readOnly: true as const }
        : {}),
      viewerMembership: { pubkey: this.viewer, joined: this.authorized(id) },
      ...(viewerRole ? { viewerRole } : {}),
      ...(this.cached.has(id) ? { cached: true as const } : {}),
      name: this.name(id),
      ...(event
        ? {
            visibility: channelVisibility(event),
            joinRole: channelJoinRole(event),
            description: tag(event, "about") ?? "",
          }
        : {}),
      members: parsed?.members ?? noMembers,
      ...(parsed ? { owners: parsed.owners } : {}),
      ...(this.hidden(id) ? { hidden: true } : {}),
      ...(this.isPrivate(id) ? { private: true } : {}),
      ...(this.autoJoin(id) ? { autoJoin: true } : {}),
      ...(channelType ? { channelType } : {}),
      ...(channelType === "solo" && event
        ? { updatedAt: event.created_at }
        : {}),
      ...(event && hasTag(event, "archived", "true") ? { archived: true } : {}),
      ...(channelType === "group" && event ? groupMention(event) : {}),
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      ...(ttlDeadline !== undefined ? { ttlDeadline } : {}),
      ...(identity?.labels.length ? { labels: identity.labels } : {}),
      ...(identity?.creator ? { creator: identity.creator } : {}),
      ...(authority ? { membershipAuthority: authority } : {}),
      ...(identity?.createdAt !== undefined
        ? { createdAt: identity.createdAt }
        : {}),
      ...(channelType === "dm"
        ? {
            participants: [
              ...new Set(
                roster?.tags.flatMap(([name, value]) =>
                  name === "p" &&
                  typeof value === "string" &&
                  value !== this.viewer &&
                  /^[0-9a-f]{64}$/.test(value)
                    ? [value]
                    : [],
                ),
              ),
            ].sort(),
          }
        : {}),
    };
  }
  clearCached() {
    for (const id of [...this.held.keys()])
      this.release(id, (held) => !held.cached);
    for (const id of this.cached) {
      this.deny(id);
      this.invalidateSummary(id);
      this.rosterObservations.delete(id);
      // Clearing must allow a fresh identical signed roster to regrant access.
      this.chains.delete(id);
      this.owed.delete(id);
      this.refused.delete(id);
      this.examined.delete(id);
      this.verifiedHandoffs.delete(id);
      this.kept.delete(id);
      for (const map of [this.rosters, this.metadata, this.creations]) {
        const event = map.get(id);
        if (event) this.retainedBytes -= cachedByteSize(event);
        map.delete(id);
      }
    }
    this.cached.clear();
    this.changedSavedChannels.clear();
  }
  /** The startup roster's rows. Groups stay out: a build from before groups
   * restores these rows too, types a group as nothing and would list it as
   * a chat. */
  savedChannels(
    ids: Iterable<string> = this.rosters.keys(),
  ): ReadonlyMap<string, ConfirmedRoster> {
    const channels = new Map<string, ConfirmedRoster>();
    for (const id of ids) {
      const roster = this.rosters.get(id);
      if (!roster || !this.authorized(id) || this.cached.has(id)) continue;
      const metadata = this.metadata.get(id);
      if (
        tag(roster, "t") === "group" ||
        (metadata && tag(metadata, "t") === "group")
      )
        continue;
      const events = [roster];
      const creation = this.creations.get(id);
      if (metadata) {
        events.push(metadata);
        if (creation) events.push(creation);
      }
      const observedAt = this.rosterObservations.get(id) ?? 0;
      channels.set(id, { events, observedAt });
    }
    return channels;
  }
  takeSavedChannelChanges(): ReadonlyMap<string, ConfirmedRoster> {
    const changes = this.savedChannels(this.changedSavedChannels);
    this.changedSavedChannels.clear();
    return changes;
  }
  retrySavedChannels(ids: Iterable<string>) {
    for (const id of ids) this.changedSavedChannels.add(id);
  }
  /** Every roster channel get() serves, system channels included. Membership,
   * not listing, decides what the device may keep.
   *
   * Invariant: every entry is a channel whose roster names the viewer, or one
   * the viewer is starting. An open channel the viewer has not joined is
   * served by get() alone and never enters this list or channels(). Thread
   * tabs read any confirmed (not `cached`) listed channel on that basis, a
   * Solo chat included, without checking its members again. */
  readable(): readonly ChannelSummary[] {
    if (this.lastReadable?.changes === this.changes)
      return this.lastReadable.channels;
    const channels = freezeArray(
      [
        ...new Set([
          ...[...this.rosters.keys()].filter((id) => this.authorized(id)),
          ...this.starting.keys(),
        ]),
      ].flatMap((id) => {
        const channel = this.get(id);
        return channel ? [channel] : [];
      }),
    );
    this.lastReadable = { changes: this.changes, channels };
    return channels;
  }
  /** The channel list. System channels (NIP-CL) hold app data and groups
   * hold people, not conversation: they stay readable through get() but never
   * list here. */
  /** Groups the viewer is in: readable, never listed. */
  viewerGroups(readable: readonly ChannelSummary[] = this.readable()) {
    return readable.filter(
      (channel) =>
        channel.channelType === "group" && !!channel.viewerMembership?.joined,
    );
  }
  channels(
    readable: readonly ChannelSummary[] = this.readable(),
  ): ChannelSummary[] {
    return readable
      .filter(
        (channel) =>
          channel.channelType !== "system" && channel.channelType !== "group",
      )
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
}

/** A group's mention handle and whether anyone may mention it, from its
 * relay-signed metadata (Mentionable groups). */
function groupMention(event: RelayEvent) {
  const handle = groupHandle(event);
  return {
    ...(handle ? { handle } : {}),
    ...(groupMentionable(event) ? { mentionable: true as const } : {}),
  };
}

/** A signed creation receipt must agree with the relay's immutable identity facts. */
export function huddleCreation(
  creation: RelayEvent,
  metadata: RelayEvent,
): boolean {
  const identity = channelIdentity(metadata);
  const coordinates = creation.tags.filter(([name]) => name === "h");
  return (
    creation.kind === 9007 &&
    coordinates.length === 1 &&
    coordinates[0]?.length === 2 &&
    coordinates[0]?.[1] === tag(metadata, "d") &&
    creation.pubkey === identity.creator &&
    tag(creation, "visibility") === "private" &&
    tag(creation, "channel_type") === "stream" &&
    !!huddleParent(tag(creation, "about"))
  );
}
