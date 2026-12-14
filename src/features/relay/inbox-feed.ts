import { createInboxReactions } from "./inbox-reactions";
import { viewerMember } from "./membership";
import { listByteSize } from "./budget";
import type { ChannelQueries } from "./contracts";
import type { RelayEvent, ReadFilter } from "./events";
import type { RelayReader } from "./reader";
import { freezeArray } from "../../shared/freeze-array.ts";

const mentionKinds = [9, 40002];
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
  moreAvailable?: boolean;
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
  channelEvidence,
  channelRecipient,
  notify = (listener) => listener(),
}: {
  viewer: string;
  channelEvidence?:
    | {
        read(
          reset: boolean,
          signal: AbortSignal,
          prepare: (ids: readonly string[]) => void,
        ): Promise<{ events: readonly RelayEvent[]; more: boolean }>;
      }
    | undefined;
  channelRecipient?: ((id: string) => boolean) | undefined;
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
  ) => Promise<readonly RelayEvent[]>;
  notify?: (listener: () => void) => void;
}) {
  const reactions = createInboxReactions({
    reader: reactionReader ?? reader,
    viewer,
    channels,
    relayAuthor,
    signingAuthority,
    notify,
  });
  let closed = false;
  let epoch = 0;
  let work: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let requested = false;
  let snapshot: InboxFeedSnapshot = Object.freeze({
    status: "idle",
    incomplete: [],
  });
  const listeners = new Set<() => void>();
  // Metadata can hide a row without revoking access. Settle its overlays before
  // later ordinary metadata can reveal the retained mention.
  const admitted = (event: RelayEvent) => {
    if (
      !event.tags.some(([name, value]) => name === "p" && value === viewer) &&
      !channelRecipient?.(event.id)
    )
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
  async function overlays(
    ids: readonly string[],
    kinds: readonly number[],
    signal: AbortSignal,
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
          { signal },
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
  async function refresh(reset = true) {
    if (closed) return;
    if (work) return work;
    requested = true;
    const generation = epoch;
    const owned = new AbortController();
    controller = owned;
    // Do not clear incomplete targets on retry: the new first read can re-admit
    // the old body before its stored overlays are checked again.
    work = (async () => {
      try {
        // Bounded addressed chat history; nonchat and approvals belong elsewhere.
        const mentionFilter: ReadFilter = {
          kinds: mentionKinds,
          "#p": [viewer],
          limit: 50,
        };
        const mentions = await addressedRead(
          mentionFilter,
          owned.signal,
          (events) => {
            if (closed || generation !== epoch || owned.signal.aborted) return;
            const ids = project(events).map((event) => event.id);
            if (ids.length)
              publish({
                incomplete: freezeArray([
                  ...new Set([...snapshot.incomplete, ...ids]),
                ]),
              });
          },
        );
        if (closed || generation !== epoch) return;
        let evidenceError: unknown;
        const derived = await channelEvidence
          ?.read(reset, owned.signal, (ids) => {
            if (closed || generation !== epoch || owned.signal.aborted) return;
            publish({
              incomplete: freezeArray([
                ...new Set([...snapshot.incomplete, ...ids]),
              ]),
            });
          })
          .catch((error: unknown) => {
            // Optional history must not prevent settling successful personal reads.
            evidenceError = error;
            return undefined;
          });
        if (closed || generation !== epoch || owned.signal.aborted) return;
        // Retry older failed targets even when newer addressed rows pushed them
        // beyond the latest page; never clear an unchecked exact ID.
        const targets = [
          ...new Set([
            ...snapshot.incomplete,
            ...project([...mentions, ...(derived?.events ?? [])]).map(
              (event) => event.id,
            ),
          ]),
        ];
        const updates = await overlays(targets, [40003, 5, 9005], owned.signal);
        const edits = updates.filter((event) => event.kind === 40003);
        await overlays(
          [
            ...new Set([
              ...retainedEditIds(targets),
              ...edits.map((event) => event.id),
            ]),
          ],
          [5, 9005],
          owned.signal,
        );
        if (closed || generation !== epoch) return;
        publish({
          status: evidenceError ? "error" : "ready",
          incomplete: snapshot.incomplete.filter((id) => !targets.includes(id)),
          moreAvailable: derived?.more ?? false,
          error: evidenceError
            ? evidenceError instanceof Error
              ? evidenceError.message
              : "Inbox history unavailable"
            : undefined,
        });
      } catch (error) {
        if (closed || generation !== epoch || owned.signal.aborted) return;
        publish({
          status: "error",
          error:
            error instanceof Error
              ? error.message
              : "Inbox history unavailable",
        });
      }
    })().finally(() => {
      if (controller === owned) {
        controller = undefined;
        work = undefined;
      }
    });
    if (generation === epoch && controller === owned)
      publish({ status: "loading", error: undefined });
    return work;
  }
  function clear(incomplete: readonly string[] = [], clearReactions = true) {
    if (clearReactions) reactions.clear();
    epoch++;
    controller?.abort();
    controller = undefined;
    work = undefined;
    // Previously demanded data recovers explicitly or through reconnect.
    publish({ status: "idle", incomplete, error: undefined });
  }
  const retainedIncomplete = () =>
    freezeArray(snapshot.incomplete.filter((id) => retainedEvent(id)));
  // Restart mention history without treating the independent reaction feed as
  // disconnected. Confirmed membership and mute changes invalidate its cursor.
  const restart = () => {
    clear(retainedIncomplete(), false);
    return refresh();
  };
  return Object.freeze({
    reactions,
    restart,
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
    more: () => refresh(false),
    muteChanged() {
      if (requested) void restart();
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
