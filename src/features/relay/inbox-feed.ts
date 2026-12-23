import { createInboxReactions } from "./inbox-reactions";
import { viewerMember } from "./membership";
import { listByteSize } from "./budget";
import type { ChannelQueries } from "./contracts";
import type { RelayEvent, ReadFilter } from "./events";
import type { Priority, RelayReader } from "./reader";
import { freezeArray } from "../../shared/freeze-array.ts";
import { isTransientFailure } from "./errors";

const mentionKinds = [9, 40002];
/** The relay's mentions-of-me read with its group opt-in (NIP-11
 * `live_mentions.reader_groups`): it also returns events that `g`-tag a group
 * the reader is in, resolved by the relay when it reads. */
const MENTIONS_OF_ME = ["buzz:mentions", "buzz:mentions-groups"];
/** Group reads always carry a window: their cost grows with how many group
 * mentions it holds. */
const GROUP_MENTIONS_WINDOW_SECONDS = 30 * 24 * 60 * 60;
const cursorOf = (event: RelayEvent) => ({
  until: event.created_at,
  before_id: event.id,
});
const older = (event: RelayEvent, cursor: ReturnType<typeof cursorOf>) =>
  event.created_at < cursor.until ||
  (event.created_at === cursor.until && event.id > cursor.before_id);
export type InboxFeedSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  error?: string | undefined;
  /** The error is one session recovery retries (see loadState). */
  transient?: true | undefined;
  /** Exact addressed targets whose stored edits/deletions are not settled. */
  incomplete: readonly string[];
}>;

/** The session owns finite, verified, viewer-addressed history. No new live route,
 * polling, or parallel channel store. Current membership gates completeness targets. */
export function createInboxFeed({
  viewer,
  reactionReader,
  relayAuthor,
  signingAuthority,
  channels,
  reader,
  addressedRead,
  retainedEvent,
  retainedEditIds,
  recoverable = () => true,
  groupMentions,
  notify = (listener) => listener(),
}: {
  viewer: string;
  reactionReader?: RelayReader;
  relayAuthor?: string | undefined;
  signingAuthority?: string | undefined;
  channels: ChannelQueries;
  reader: RelayReader;
  /** Private lookups in the existing bounded unread evidence owner. */
  retainedEvent: (id: string) => RelayEvent | undefined;
  retainedEditIds: (ids: readonly string[]) => readonly string[];
  /** Verified session admission calls prepare before publishing unread evidence. */
  addressedRead: (
    filter: ReadFilter,
    signal: AbortSignal,
    prepare: (events: readonly RelayEvent[]) => void,
    priority?: Priority,
  ) => Promise<readonly RelayEvent[]>;
  /** Whether a failure now may be left to session recovery; one before the
   * first reconnect refresh is left to that refresh. */
  recoverable?: () => boolean;
  /** Where the relay advertises `live_mentions.reader_groups`: `read` is
   * `addressedRead` for the group read, undefined when the relay refuses the
   * request itself, as a server with group mentions off does, and leaving
   * out the events in `settled` before unread sees them; `mark`
   * records events its mentions-of-me read returned, which mention the viewer
   * by construction, before unread classifies them; `reclassify` has unread
   * classify rows it already held again; `has` asks. */
  groupMentions?: Readonly<{
    read: (
      filter: ReadFilter,
      signal: AbortSignal,
      prepare: (events: readonly RelayEvent[]) => void,
      settled: ReadonlySet<string>,
      priority?: Priority,
    ) => Promise<readonly RelayEvent[] | undefined>;
    mark: (ids: readonly string[]) => void;
    reclassify: (ids: readonly string[]) => void;
    has: (id: string) => boolean;
  }>;
  notify?: (listener: () => void) => void;
}) {
  const reactions = createInboxReactions({
    reader: reactionReader ?? reader,
    viewer,
    channels,
    relayAuthor,
    signingAuthority,
    recoverable,
    notify,
  });
  let closed = false;
  let epoch = 0;
  let work: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let requested = false;
  /** Incomplete targets that mention the viewer only through a group. They
   * are retried after the viewer's own mentions, never with them. */
  const groupOnly = new Set<string>();
  /** The refused group read is logged once per connection. */
  let refusalLogged = false;
  let snapshot: InboxFeedSnapshot = Object.freeze({
    status: "idle",
    incomplete: [],
  });
  const listeners = new Set<() => void>();
  const direct = (event: RelayEvent) =>
    event.tags.some(([name, value]) => name === "p" && value === viewer);
  // Metadata can hide a row without revoking access. Settle its overlays before
  // later ordinary metadata can reveal the retained mention.
  const admitted = (event: RelayEvent) => {
    if (!direct(event) && !groupMentions?.has(event.id)) return false;
    const hs = event.tags.filter(([name]) => name === "h");
    return (
      hs.length === 0 ||
      (hs.length === 1 &&
        channels
          .list()
          .channels.some(
            (channel) =>
              channel.id === hs[0]?.[1] &&
              !channel.huddle &&
              !channel.cached &&
              viewerMember(channel, viewer),
          ))
    );
  };
  function project(events: readonly RelayEvent[]) {
    return freezeArray(
      events.filter(
        (event) => mentionKinds.includes(event.kind) && admitted(event),
      ),
    );
  }
  function publish(patch: Partial<InboxFeedSnapshot>) {
    if (closed) return;
    snapshot = Object.freeze({
      ...snapshot,
      ...patch,
    });
    for (const listener of listeners) notify(listener);
  }
  async function overlays(
    ids: readonly string[],
    kinds: readonly number[],
    signal: AbortSignal,
    priority: Priority,
  ) {
    if (!ids.length) return [];
    const collected: RelayEvent[] = [];
    let cursor: ReturnType<typeof cursorOf> | undefined;
    for (;;) {
      const page = [
        ...(await reader.read(
          [
            {
              kinds,
              "#e": ids,
              limit: 500,
              ...(cursor ?? {}),
            },
          ],
          { signal, priority },
        )),
      ].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
      const previous = cursor;
      if (previous && page.some((event) => !older(event, previous)))
        throw new Error("Inbox message updates did not advance. Retry inbox.");
      collected.push(...page);
      if (collected.length > 2000 || listByteSize(collected) > 4 * 1024 * 1024)
        throw new Error(
          "Inbox message updates exceed the read budget. Retry inbox.",
        );
      const last = page.at(-1);
      if (!last) return collected;
      cursor = cursorOf(last);
      // Authorized responses can have short pages. Only empty ends the walk.
    }
  }
  /** Reads the stored edits and deletions of `targets`. */
  async function settle(
    targets: readonly string[],
    signal: AbortSignal,
    priority: Priority,
  ) {
    const updates = await overlays(targets, [40003, 5, 9005], signal, priority);
    const edits = updates.filter((event) => event.kind === 40003);
    await overlays(
      [
        ...new Set([
          ...retainedEditIds(targets),
          ...edits.map((event) => event.id),
        ]),
      ],
      [5, 9005],
      signal,
      priority,
    );
  }
  /** Mentions of the groups the viewer is in, at parity with `#p`: the relay
   * resolves which groups are theirs when it reads, so every event it returns
   * mentions them. Like `#p`, only channels the viewer has joined are
   * admitted (see admitted). A refused read adds none and keeps those already
   * marked; the next refresh asks again. Settles what it returned, with
   * group mentions an earlier refresh left incomplete. */
  async function readGroupMentions(
    groups: NonNullable<typeof groupMentions>,
    settled: ReadonlySet<string>,
    pending: (events: readonly RelayEvent[]) => void,
    signal: AbortSignal,
    priority: Priority,
  ) {
    const mentions = await groups.read(
      {
        kinds: mentionKinds,
        "#p": [viewer],
        "#t": MENTIONS_OF_ME,
        since: Math.floor(Date.now() / 1000) - GROUP_MENTIONS_WINDOW_SECONDS,
        limit: 50,
      },
      signal,
      (events) => {
        // Marked first, so these rows are admitted and marked incomplete;
        // then unread classifies held rows again, with their previews
        // already guarded.
        const marked = events.flatMap((event) =>
          event.tags.some(([name]) => name === "g") ? [event.id] : [],
        );
        // Only rows not marked before need classifying again.
        const added = marked.filter((id) => !groups.has(id));
        groups.mark(marked);
        for (const event of project(events))
          if (!direct(event)) groupOnly.add(event.id);
        pending(events);
        groups.reclassify(added);
      },
      // Admitting this read can evict a settled mention with its edits. Its
      // copy here would then return without them, and nothing reads them again.
      settled,
      priority,
    );
    if (signal.aborted) return;
    if (!mentions) {
      if (!refusalLogged)
        console.warn("The relay refused the group mentions read.");
      refusalLogged = true;
    }
    await settle(
      [
        ...new Set([
          ...snapshot.incomplete,
          ...project(mentions ?? []).map((event) => event.id),
        ]),
      ].filter((id) => !settled.has(id)),
      signal,
      priority,
    );
  }
  async function refresh(priority: Priority = "foreground") {
    if (closed) return;
    if (work) return work;
    requested = true;
    const generation = epoch;
    const owned = new AbortController();
    controller = owned;
    // Do not clear incomplete targets on retry: the new first read can re-admit
    // the old body before its stored overlays are checked again.
    let initial = true;
    work = (async () => {
      try {
        // Bounded addressed chat history; nonchat and approvals belong elsewhere.
        const mentionFilter: ReadFilter = {
          kinds: mentionKinds,
          "#p": [viewer],
          limit: 50,
        };
        const settled = new Set<string>();
        const pending = (events: readonly RelayEvent[]) => {
          if (closed || generation !== epoch || owned.signal.aborted) return;
          const ids = project(events).flatMap((event) =>
            settled.has(event.id) ? [] : [event.id],
          );
          if (ids.length)
            publish({
              incomplete: freezeArray([
                ...new Set([...snapshot.incomplete, ...ids]),
              ]),
            });
        };
        const mentions = await addressedRead(
          mentionFilter,
          owned.signal,
          pending,
          priority,
        );
        if (closed || generation !== epoch) return;
        initial = false;
        // Retry older failed targets even when newer addressed rows pushed them
        // beyond the latest page; never clear an unchecked exact ID.
        const targets = [
          ...new Set([
            ...snapshot.incomplete.filter((id) => !groupOnly.has(id)),
            ...project(mentions).map((event) => event.id),
          ]),
        ];
        await settle(targets, owned.signal, priority);
        if (closed || generation !== epoch) return;
        if (groupMentions) {
          // The viewer's own mentions are settled first, so no failure or
          // retry of the group read holds them back.
          for (const id of targets) settled.add(id);
          publish({
            incomplete: freezeArray(
              snapshot.incomplete.filter((id) => !settled.has(id)),
            ),
          });
          await readGroupMentions(
            groupMentions,
            settled,
            pending,
            owned.signal,
            priority,
          );
          if (closed || generation !== epoch) return;
        }
        groupOnly.clear();
        publish({
          status: "ready",
          incomplete: [],
          error: undefined,
          transient: undefined,
        });
      } catch (error) {
        if (closed || generation !== epoch || owned.signal.aborted) return;
        publish({
          status: "error",
          error:
            error instanceof Error
              ? error.message
              : "Inbox history unavailable",
          // Asked when it fails: a read that outlasts the first reconnect
          // refresh, which joined it, is recovery's to retry.
          transient:
            (initial && isTransientFailure(error) && recoverable()) ||
            undefined,
        });
      }
    })().finally(() => {
      if (controller === owned) {
        controller = undefined;
        work = undefined;
      }
    });
    if (generation === epoch && controller === owned)
      publish({
        status: "loading",
        ...(priority === "foreground" && {
          error: undefined,
          transient: undefined,
        }),
      });
    return work;
  }
  function clear(incomplete: readonly string[] = []) {
    reactions.clear();
    epoch++;
    controller?.abort();
    controller = undefined;
    work = undefined;
    // Previously demanded data recovers explicitly or through reconnect.
    publish({
      status: "idle",
      incomplete,
      error: undefined,
      transient: undefined,
    });
  }
  const retainedIncomplete = () =>
    freezeArray(snapshot.incomplete.filter((id) => retainedEvent(id)));
  return Object.freeze({
    reactions,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ensure: () =>
      work ?? (snapshot.status === "idle" ? refresh() : Promise.resolve()),
    refresh: () => refresh(),
    /** Session recovery's retry: demanded work that failed transiently reads
     * again once, in the background; recovery owns the backoff. */
    recover() {
      // The scheduler retries only transient errors, but a credential change
      // retries refusals too.
      if (requested && snapshot.status === "error") void refresh("background");
    },
    stale() {
      reactions.stale();
      epoch++;
      controller?.abort();
      controller = undefined;
      work = undefined;
      publish({
        status: "idle",
        incomplete: retainedIncomplete(),
        error: undefined,
        transient: undefined,
      });
    },
    reconnect() {
      reactions.reconnect();
      refusalLogged = false;
      if (requested) void refresh();
    },
    clear: () => clear(),
    purge: () => clear(retainedIncomplete()),
    dispose() {
      reactions.dispose();
      closed = true;
      epoch++;
      controller?.abort();
      controller = undefined;
      work = undefined;
      // Retained capabilities expose no retired content; do not notify dead consumers.
      snapshot = Object.freeze({
        status: "idle",
        incomplete: [],
      });
      listeners.clear();
    },
  });
}
