import { createInboxReactions } from "./inbox-reactions";
import { viewerMember } from "./membership";
import { listByteSize } from "./budget";
import type { ChannelQueries } from "./contracts";
import type { RelayEvent, ReadFilter } from "./events";
import {
  LARGE_READ_DEADLINE_MS,
  type Priority,
  type RelayReader,
} from "./reader";
import { freezeArray } from "../../shared/freeze-array.ts";
import { isTransientFailure, RelayReadTooLarge } from "./errors";

const mentionKinds = [9, 40002];
/** DMs and agents' replies tag the viewer too, so a small page fills with them
 * and an older mention never reaches Activity. */
const MENTION_LIMIT = 500;
/** Ids per updates walk, so its filter fits the request budget. */
const UPDATE_IDS = 250;
/** Reads over a size budget are halved until they ask for this few. */
const SMALLEST_READ = 50;
class UpdatesTooLarge extends Error {
  constructor() {
    super("Inbox message updates exceed the read budget. Retry inbox.");
  }
}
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
  // Kept once reduced, so a reconnect does not fetch an oversized page again.
  let mentionLimit = MENTION_LIMIT;
  let snapshot: InboxFeedSnapshot = Object.freeze({
    status: "idle",
    incomplete: [],
  });
  const listeners = new Set<() => void>();
  // Metadata can hide a row without revoking access. Settle its overlays before
  // later ordinary metadata can reveal the retained mention.
  const admitted = (event: RelayEvent) => {
    if (!event.tags.some(([name, value]) => name === "p" && value === viewer))
      return false;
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
  /** Admits every stored update of `ids`; resolves to the edits' ids. */
  async function overlays(
    ids: readonly string[],
    kinds: readonly number[],
    signal: AbortSignal,
    priority: Priority,
  ): Promise<readonly string[]> {
    if (!ids.length) return [];
    if (ids.length <= UPDATE_IDS)
      try {
        return await walk(ids, kinds, signal, priority);
      } catch (error) {
        if (
          ids.length <= SMALLEST_READ ||
          !(
            error instanceof UpdatesTooLarge ||
            error instanceof RelayReadTooLarge
          )
        )
          throw error;
      }
    const middle = Math.ceil(ids.length / 2);
    return [
      ...(await overlays(ids.slice(0, middle), kinds, signal, priority)),
      ...(await overlays(ids.slice(middle), kinds, signal, priority)),
    ];
  }
  async function walk(
    ids: readonly string[],
    kinds: readonly number[],
    signal: AbortSignal,
    priority: Priority,
  ) {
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
          { signal, priority, deadlineMs: LARGE_READ_DEADLINE_MS },
        )),
      ].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
      const previous = cursor;
      if (previous && page.some((event) => !older(event, previous)))
        throw new Error("Inbox message updates did not advance. Retry inbox.");
      collected.push(...page);
      if (collected.length > 2000 || listByteSize(collected) > 4 * 1024 * 1024)
        throw new UpdatesTooLarge();
      const last = page.at(-1);
      if (!last)
        return collected
          .filter((event) => event.kind === 40003)
          .map((event) => event.id);
      cursor = cursorOf(last);
      // Authorized responses can have short pages. Only empty ends the walk.
    }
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
        const readMentions = (limit: number) =>
          addressedRead(
            { kinds: mentionKinds, "#p": [viewer], limit },
            owned.signal,
            (events) => {
              if (closed || generation !== epoch || owned.signal.aborted)
                return;
              const ids = project(events).map((event) => event.id);
              if (ids.length)
                publish({
                  incomplete: freezeArray([
                    ...new Set([...snapshot.incomplete, ...ids]),
                  ]),
                });
            },
            priority,
          );
        let mentions: readonly RelayEvent[] | undefined;
        while (!mentions)
          try {
            mentions = await readMentions(mentionLimit);
          } catch (error) {
            if (
              !(error instanceof RelayReadTooLarge) ||
              mentionLimit <= SMALLEST_READ ||
              generation !== epoch
            )
              throw error;
            mentionLimit = Math.floor(mentionLimit / 2);
          }
        if (closed || generation !== epoch) return;
        initial = false;
        // Retry older failed targets even when newer addressed rows pushed them
        // beyond the latest page; never clear an unchecked exact ID.
        const targets = [
          ...new Set([
            ...snapshot.incomplete,
            ...project(mentions).map((event) => event.id),
          ]),
        ];
        const edits = await overlays(
          targets,
          [40003, 5, 9005],
          owned.signal,
          priority,
        );
        await overlays(
          [...new Set([...retainedEditIds(targets), ...edits])],
          [5, 9005],
          owned.signal,
          priority,
        );
        if (closed || generation !== epoch) return;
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
