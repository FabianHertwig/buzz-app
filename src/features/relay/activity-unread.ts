/**
 * The relay's `/buzz/v1` rows on top of the NIP-RS unread capability. Row
 * state (a sidebar row bold, a thread listed, an Activity row) comes from the
 * relay once its list has loaded; message display (the "new" divider, which
 * messages are unread) still comes from local evidence, since the relay's rows
 * carry no per-message read position. Every mark is saved locally as before
 * and also sent to the relay as an intent.
 *
 * Opening a channel is not reading it: entering a channel sends no intent,
 * and a channel's row shows the relay's `unread`, never the local `seen:` cut.
 */

import {
  ACTIVITY_ELIGIBLE_KINDS,
  type ActivityRow,
  type ActivityTarget,
  type ReadIntent,
} from "./activity-api";
import type { ActivityState, ActivityStore } from "./activity-store";
import { agentAudience } from "./audience";
import type { RelayEvent } from "./events";
import type { InboxItem, InboxSnapshot } from "./inbox";
import { compareIds } from "./message-order";
import type { ReadMutationResult } from "./read-state";
import type { ReadTarget } from "./read-state-model";
import { threadReference } from "./thread-reference";
import type {
  ReadingHandle,
  ThreadActivitySnapshot,
  UnreadCapability,
  UnreadSnapshot,
} from "./unread";

type EventLookup = (id: string) => RelayEvent | undefined;

const tag = (event: RelayEvent, name: string) =>
  event.tags.find((entry) => entry[0] === name)?.[1];
const channelOf = (event: RelayEvent) => tag(event, "h");
const tagsViewer = (event: RelayEvent, viewer: string) =>
  event.tags.some(([name, value]) => name === "p" && value === viewer);
/** The relay's rule, so a live message changes a row only when the relay's
 * own list would. */
const isContent = (event: RelayEvent) =>
  ACTIVITY_ELIGIBLE_KINDS.includes(event.kind);

/** A live event as the store's rule reads it, or undefined when it is not a
 * channel message. */
export function liveMessage(event: RelayEvent, viewer: string) {
  const channelId = channelOf(event);
  if (!isContent(event) || !channelId) return;
  return {
    channelId,
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    rootId: threadReference(event)?.rootId,
    broadcast: event.tags.some(
      ([name, value]) => name === "broadcast" && value === "1",
    ),
    agents: agentAudience(event),
    own: event.pubkey === viewer,
    /** Only the tag: whether it is a mention is the unread owner's call
     * (`attention`), as a DM's recipient tag is not. */
    mentionsViewer: event.pubkey !== viewer && tagsViewer(event, viewer),
  };
}

/** The local target a relay row stands for. */
const rowTarget = (row: ActivityRow): ReadTarget =>
  row.kind === "thread"
    ? { kind: "thread", channelId: row.channelId, rootId: row.id }
    : { kind: "channel", channelId: row.channelId };

const activityTarget = (target: ReadTarget): ActivityTarget =>
  target.kind === "thread"
    ? { channelId: target.channelId, rootId: target.rootId }
    : { channelId: target.channelId };

/** One relay view of the rows, indexed per channel, rebuilt only when the
 * store's state changes. */
type RowIndex = Readonly<{
  conversation: ReadonlyMap<string, ActivityRow>;
  threads: ReadonlyMap<string, readonly ActivityRow[]>;
  thread: ReadonlyMap<string, ActivityRow>;
}>;
function indexRows(rows: ReadonlyMap<string, ActivityRow>): RowIndex {
  const conversation = new Map<string, ActivityRow>();
  const threads = new Map<string, ActivityRow[]>();
  const thread = new Map<string, ActivityRow>();
  for (const row of rows.values()) {
    if (row.kind !== "thread") {
      conversation.set(row.channelId, row);
      continue;
    }
    thread.set(row.id, row);
    const list = threads.get(row.channelId) ?? [];
    list.push(row);
    threads.set(row.channelId, list);
  }
  return { conversation, threads, thread };
}

/** A channel's unread from its relay row, in its top-level fields and its
 * sidebar row alike, so every caller (the row, Mark as read or unread,
 * Escape, archived DMs) agrees. Message counts stay local; the relay decides
 * whether the channel is unread. A muted row keeps local attention, since a
 * mention gets through a mute. */
function channelSnapshot(
  base: UnreadSnapshot,
  row: ActivityRow,
  threads: readonly ActivityRow[],
): UnreadSnapshot {
  const unreadThreads = threads.filter((thread) => thread.unread).length;
  const timeline = row.unread || row.muted ? (base.attentionCount ?? 0) : 0;
  // An unread thread is attention, as an unread reply is on the NIP-RS path.
  const attention = Math.max(timeline, unreadThreads);
  // A muted row's mention still shows, as it does on the NIP-RS path. With
  // the timeline read, observed is the attention alone, so a channel is not
  // bold for a thread's reply. An unread timeline keeps its own contribution
  // beside the threads' attention, so it stays bold for its ordinary backlog.
  const timelineObserved =
    row.unread || timeline > 0
      ? Math.max(1, base.observedCount ?? 0, timeline)
      : 0;
  const observed = timelineObserved + (attention - timeline);
  return Object.freeze({
    ...base,
    observedCount: observed,
    attentionCount: attention,
    // The relay never lists a muted row as unread, so a mark on it is local
    // alone: keep it, or Mark as unread would do nothing.
    manual: row.muted ? base.manual : "none",
    row: Object.freeze({
      observedCount: observed,
      attentionCount: attention,
      threadCount: unreadThreads,
      markedCount: row.muted ? (base.row?.markedCount ?? 0) : 0,
    }),
  });
}

/** Whether the relay says this target was read: its row is listed, not
 * unread and not muted (a muted row's mentions still count locally). */
const readOnRelay = (row: ActivityRow | undefined) =>
  !!row && !row.unread && !row.muted;

/** The relay rows an Inbox item's messages are unread on. Only a DM item
 * targets its channel, and a reply in a DM is unread on its thread's row, not
 * the DM's: a `threadOnly` item is that thread alone, and one that mixes
 * timeline messages with a reply needs both rows read. A thread item that
 * holds its own root (a mention of you that has replies) also needs the
 * timeline row read, since the root is a timeline message. A reply whose
 * root isn't known here is unread on its thread's row when the relay lists
 * it, as replies never make the timeline row unread; any other messages the
 * item holds may be timeline messages, so then the timeline row must be read
 * too. */
function itemRows(item: InboxItem, index: RowIndex, event: EventLookup) {
  const rows = leadRows(item, index, event);
  return item.target.kind === "channel"
    ? [...rows, ...replyRows(item, index, event)]
    : rows;
}

function leadRows(item: InboxItem, index: RowIndex, event: EventLookup) {
  const { target } = item;
  const conversation = index.conversation.get(item.channelId);
  if (target.kind === "thread") return threadItemRows(item, target, index);
  if (item.rootUnknown) {
    const thread = unknownRootRow(item, index, event);
    if (!thread) return [conversation];
    const others = item.messageIds.some((id) => id !== item.messageId);
    return others ? [conversation, thread] : [thread];
  }
  if (target.kind !== "channel" || !item.rootId) return [conversation];
  const thread = index.thread.get(item.rootId);
  return item.threadOnly ? [thread] : [conversation, thread];
}

/** The thread rows of every reply a DM item holds. The item groups the whole
 * conversation, so its first message names only one scope: with a timeline
 * message first, or one thread read already, a later unread reply would go
 * unchecked. */
function replyRows(item: InboxItem, index: RowIndex, event: EventLookup) {
  const roots = new Set<string>();
  for (const id of item.messageIds) {
    const found = event(id);
    const root = found && threadReference(found)?.rootId;
    if (root) roots.add(root);
  }
  return [...roots].map((root) => index.thread.get(root));
}

/** A thread item's rows: its thread, and the timeline when it holds the root. */
function threadItemRows(
  item: InboxItem,
  target: Extract<ReadTarget, { kind: "thread" }>,
  index: RowIndex,
) {
  const thread = index.thread.get(target.rootId);
  return item.messageIds.includes(target.rootId)
    ? [index.conversation.get(item.channelId), thread]
    : [thread];
}

/** The listed thread row of a reply whose root isn't known here, found from
 * the reply's own tags. */
function unknownRootRow(item: InboxItem, index: RowIndex, event: EventLookup) {
  const found = event(item.messageId);
  const root = found && threadReference(found)?.rootId;
  return root ? index.thread.get(root) : undefined;
}

const locallyUnread = (item: InboxItem) =>
  item.unreadCount > 0 || item.manual || !!item.moreUnread;

/** A DM item shown unread once the relay lists one of its rows as unread, as
 * when another device flagged it: local evidence alone has it read. Only a
 * DM item targets its channel, and a mention projection is explicit mention
 * evidence, which a relay row says nothing about. */
function relayUnread(
  item: InboxItem,
  index: RowIndex,
  event: EventLookup,
): InboxItem {
  if (item.target.kind !== "channel" || locallyUnread(item)) return item;
  // A `threadOnly` item holds no unread message, so it names its latest
  // reply's thread alone; a flag on the DM's own timeline is not that thread's,
  // and opening it should target the DM.
  const { threadOnly, ...whole } = item;
  const timeline = threadOnly && index.conversation.get(item.channelId)?.unread;
  if (timeline) return Object.freeze({ ...whole, unreadCount: 1 });
  const flagged = itemRows(item, index, event).some((row) => row?.unread);
  return flagged ? Object.freeze({ ...item, unreadCount: 1 }) : item;
}

/** An item, and its mention projection, shown read once the relay lists all
 * its rows as read. It stays in the Inbox, as the NIP-RS path keeps recent
 * read conversations: Activity's own filter decides whether a read one shows. */
function relayRead(
  item: InboxItem,
  index: RowIndex,
  event: EventLookup,
): InboxItem {
  const mention = item.mention && relayRead(item.mention, index, event);
  const read = itemRows(item, index, event).every(readOnRelay);
  if (!read || !locallyUnread(item))
    return mention === item.mention
      ? item
      : Object.freeze({ ...item, mention });
  const { moreUnread: _, ...rest } = item;
  return Object.freeze({ ...rest, unreadCount: 0, manual: false, mention });
}

/** Memoises `derive(input)` by the identity of every input, so a consumer
 * of `useSyncExternalStore` gets the same snapshot until something changed. */
function memo<K, I extends readonly unknown[], O>(derive: (...input: I) => O) {
  const cache = new Map<K, { input: I; output: O }>();
  return (key: K, ...input: I): O => {
    const hit = cache.get(key);
    if (hit?.input.every((value, index) => value === input[index]))
      return hit.output;
    const output = derive(...input);
    cache.set(key, { input, output });
    return output;
  };
}

export type ActivityUnreadOptions = Readonly<{
  base: UnreadCapability;
  store: ActivityStore;
  viewer: string;
  event: EventLookup;
}>;

/** The store's rows, indexed per channel once per change. */
class RelayRows {
  private indexed: { rows: ActivityState["rows"]; index: RowIndex } | undefined;
  constructor(private readonly store: ActivityStore) {}

  index() {
    const { rows } = this.store.snapshot();
    if (this.indexed?.rows !== rows)
      this.indexed = { rows, index: indexRows(rows) };
    return this.indexed.index;
  }

  /** The list has loaded at least once; a stale one still answers. */
  loaded() {
    const { status } = this.store.snapshot();
    return status === "ready" || status === "stale";
  }

  row(target: ReadTarget) {
    const rows = this.index();
    return target.kind === "thread"
      ? rows.thread.get(target.rootId)
      : rows.conversation.get(target.channelId);
  }

  all() {
    return [...this.store.snapshot().rows.values()];
  }
}

/** The preview of a row the relay lists read, when that read is the relay's
 * own: not one a live message here changed (`local`). */
const relayReadPreview = (row: ActivityRow | undefined) =>
  readOnRelay(row) && !row?.local ? row?.preview : undefined;

/** Which intents each local mark becomes. */
class ActivityIntents {
  constructor(
    private readonly rows: RelayRows,
    private readonly base: UnreadCapability,
    private readonly event: EventLookup,
  ) {}

  /** The newest of these messages by their own time, for a prefix mark. */
  newest(ids: readonly string[]) {
    return ids
      .map((id) => this.event(id))
      .filter((found): found is RelayEvent => !!found)
      .sort((a, b) => b.created_at - a.created_at || compareIds(b.id, a.id))[0]
      ?.id;
  }

  /** A row read through what it shows: the relay's preview, otherwise the
   * newest message local evidence holds. */
  throughRow(target: ReadTarget): ReadIntent[] {
    const messageId =
      this.rows.row(target)?.preview?.id ??
      this.base.snapshot(target).latestMessage?.id;
    return messageId
      ? [{ type: "mark_through", target: activityTarget(target), messageId }]
      : [];
  }

  /** Whether a mark clears this row: it is unread on the relay, or it is
   * muted and local evidence still shows attention or a mark, as a mention
   * gets through a mute and a mark stays local, but a muted row is never
   * `unread`. */
  private attending(row: ActivityRow) {
    if (row.unread) return true;
    if (!row.muted) return false;
    const local = this.base.snapshot(rowTarget(row));
    return (
      (local.attentionCount ?? 0) > 0 ||
      local.manual !== "none" ||
      !!local.row?.markedCount
    );
  }

  /** A whole channel: its timeline and each of its threads that are unread,
   * as the local channel read covers its replies. */
  channel(channelId: string): ReadIntent[] {
    const threads = this.rows.index().threads.get(channelId) ?? [];
    return [
      ...this.throughRow({ kind: "channel", channelId }),
      ...threads
        .filter((row) => this.attending(row))
        .flatMap((row) => this.throughRow(rowTarget(row))),
    ];
  }

  /** Every row Mark all as read clears, read through its preview: those in
   * `channelIds` when given, otherwise the whole community. */
  all(channelIds?: ReadonlySet<string>): ReadIntent[] {
    return this.rows
      .all()
      .filter((row) => !channelIds || channelIds.has(row.channelId))
      .filter((row) => this.attending(row))
      .flatMap((row) => this.throughRow(rowTarget(row)));
  }

  /** Whether the relay already lists this target read through the message:
   * the row is read and shows that message or a later one, so a mark would
   * change nothing. A pending Mark as unread shows as an unread row, and a
   * muted or unlisted row is never taken as read, so those still get theirs.
   * Nor is one a live message here changed (`local`): your own post shows the
   * row read, but the relay keeps a manual flag across it, so only a read the
   * relay has answered, or one of this client's own still pending, counts. */
  covered(target: ReadTarget, messageId: string) {
    const preview = relayReadPreview(this.rows.row(target));
    if (!preview) return false;
    if (preview.id === messageId) return true;
    const at = this.event(messageId)?.created_at;
    return at !== undefined && preview.createdAt > at;
  }

  /** A message's scope: its thread when it is a reply. */
  scope(id: string): ActivityTarget | undefined {
    const found = this.event(id);
    const channelId = found && channelOf(found);
    if (!found || !channelId) return;
    const rootId = threadReference(found)?.rootId;
    return rootId ? { channelId, rootId } : { channelId };
  }

  /** Messages read on their own, each in its scope. */
  messages(ids: readonly string[]): ReadIntent[] {
    return ids.flatMap((messageId) => {
      const target = this.scope(messageId);
      return target ? [{ type: "mark_read" as const, target, messageId }] : [];
    });
  }

  through(target: ReadTarget, messageId: string): ReadIntent[] {
    return target.kind === "message"
      ? this.messages([target.messageId])
      : [{ type: "mark_through", target: activityTarget(target), messageId }];
  }

  /** Mark as unread; from a message, "mark unread from here" in its scope. */
  unread(target: ReadTarget): ReadIntent {
    if (target.kind !== "message")
      return { type: "mark_unread", target: activityTarget(target) };
    return {
      type: "mark_unread",
      target: this.scope(target.messageId) ?? { channelId: target.channelId },
      messageId: target.messageId,
    };
  }
}

type Send = (intents: readonly ReadIntent[]) => void;

/** Row state from the relay once it has loaded, `base` before then and for
 * any target the relay does not list. Snapshots keep their identity until
 * something they read changes. */
function rowViews(
  base: UnreadCapability,
  rows: RelayRows,
  store: ActivityStore,
  event: EventLookup,
) {
  const channelView = memo(
    (
      snapshot: UnreadSnapshot,
      row: ActivityRow,
      threads: readonly ActivityRow[] | undefined,
    ) => channelSnapshot(snapshot, row, threads ?? []),
  );
  const inboxView = memo((inbox: InboxSnapshot, index: RowIndex) =>
    Object.freeze({
      ...inbox,
      items: inbox.items.map((item) =>
        relayUnread(relayRead(item, index, event), index, event),
      ),
    }),
  );
  // A read conversation row leaves no top-level mention unread, as a read
  // thread row leaves none of its replies.
  const activityView = memo(
    (activity: ThreadActivitySnapshot, index: RowIndex) => {
      const read = readOnRelay(index.conversation.get(activity.channelId));
      return Object.freeze({
        ...activity,
        items:
          activity.items?.filter(
            (item) => !readOnRelay(index.thread.get(item.rootId)),
          ) ?? activity.items,
        ...(read && activity.mentions ? { mentions: [] } : {}),
      });
    },
  );
  // Each subscription owns its store listener: callers pass one callback
  // for many targets, and the store's set would hold it once for all.
  const both = (stop: () => void, listener: () => void) => {
    const stopStore = store.subscribe(() => listener());
    return () => {
      stop();
      stopStore();
    };
  };
  return {
    snapshot(target: ReadTarget) {
      const snapshot = base.snapshot(target);
      const row =
        target.kind === "channel" && rows.loaded() && rows.row(target);
      if (!row) return snapshot;
      const threads = rows.index().threads.get(target.channelId);
      return channelView(target.channelId, snapshot, row, threads);
    },
    subscribe: (target: ReadTarget, listener: () => void) =>
      both(base.subscribe(target, listener), listener),
    inbox() {
      const inbox = base.inbox();
      return rows.loaded() ? inboxView("inbox", inbox, rows.index()) : inbox;
    },
    subscribeInbox: (listener: () => void) =>
      both(base.subscribeInbox(listener), listener),
    activity(channelId: string) {
      const activity = base.activity(channelId);
      if (!rows.loaded()) return activity;
      return activityView(channelId, activity, rows.index());
    },
    subscribeActivity: (channelId: string, listener: () => void) =>
      both(base.subscribeActivity(channelId, listener), listener),
  };
}

/** Dwell reads a mention, or a reply that tags you; bottom dwell reads its
 * scope through the message. */
function relayReading(
  base: UnreadCapability,
  intents: ActivityIntents,
  send: Send,
  tagsYou: (id: string) => boolean,
) {
  return (
    channelId: string,
    rootId?: string,
    visit?: object,
  ): ReadingHandle => {
    const handle = base.reading(channelId, rootId, visit);
    return Object.freeze({
      view: handle.view,
      dispose: handle.dispose,
      // Only what the lease read goes to the relay: a dwell a newer Mark as
      // unread invalidated must not clear it on every device.
      async observe(messageIds: readonly string[]) {
        const read = (await handle.observe(messageIds)) ?? messageIds;
        send(intents.messages(read.filter(tagsYou)));
        return read;
      },
      async catchUp(messageId: string, replyRoot?: string) {
        const read = (await handle.catchUp(messageId, replyRoot)) ?? true;
        if (!read) return false;
        const root = replyRoot ?? rootId;
        const target: ReadTarget = root
          ? { kind: "thread", channelId, rootId: root }
          : { kind: "channel", channelId };
        // Dwelling again at an already-read bottom sends nothing.
        if (!intents.covered(target, messageId))
          send(intents.through(target, messageId));
        return true;
      },
    });
  };
}

/** Prefix and single-message reads: saved locally first, then sent. */
function readMarks(
  base: UnreadCapability,
  intents: ActivityIntents,
  send: Send,
) {
  const captured = base.markCapturedMessagesRead?.bind(base);
  return {
    async markThrough(target: ReadTarget, messageId: string) {
      const result = await base.markThrough(target, messageId);
      send(intents.through(target, messageId));
      return result;
    },
    async markReadThrough(
      steps: Parameters<UnreadCapability["markReadThrough"]>[0],
    ) {
      const results = await base.markReadThrough(steps);
      const done = steps.slice(0, results.length);
      send(
        done.flatMap((step) => intents.through(step.target, step.messageId)),
      );
      return results;
    },
    prepareReadThrough(
      steps: Parameters<UnreadCapability["prepareReadThrough"]>[0],
    ) {
      const runs = base.prepareReadThrough(steps);
      return steps.slice(0, runs.length).map((step, at) => async () => {
        const result = await (runs[at] as (typeof runs)[number])();
        send(intents.through(step.target, step.messageId));
        return result;
      });
    },
    async markTimelineRead(channelId: string, messageIds: readonly string[]) {
      const result = await base.markTimelineRead(channelId, messageIds);
      const messageId = intents.newest(messageIds);
      if (messageId)
        send([{ type: "mark_through", target: { channelId }, messageId }]);
      return result;
    },
    async markMessageRead(channelId: string, messageId: string) {
      const result = await base.markMessageRead(channelId, messageId);
      send(intents.messages([messageId]));
      return result;
    },
    ...(captured && {
      async markCapturedMessagesRead(messageIds: readonly string[]) {
        const result = await captured(messageIds);
        send(intents.messages(messageIds));
        return result;
      },
    }),
  };
}

/** Whole-row reads and unread marks. A channel's intents are taken when the
 * call is made, as its local cut is. */
function rowMarks(
  base: UnreadCapability,
  intents: ActivityIntents,
  send: Send,
) {
  const after =
    (run: () => Promise<ReadMutationResult>, sent: readonly ReadIntent[]) =>
    async () => {
      const result = await run();
      send(sent);
      return result;
    };
  return {
    markChannelRead: (channelId: string) =>
      after(
        () => base.markChannelRead(channelId),
        intents.channel(channelId),
      )(),
    prepareChannelRead: (channelId: string, rootId?: string) =>
      after(
        base.prepareChannelRead(channelId, rootId),
        rootId
          ? intents.throughRow({ kind: "thread", channelId, rootId })
          : intents.channel(channelId),
      ),
    prepareThreadRead: (channelId: string, rootId: string) =>
      after(
        base.prepareThreadRead(channelId, rootId),
        intents.throughRow({ kind: "thread", channelId, rootId }),
      ),
    async markAllChannelsRead(channelIds?: ReadonlySet<string>) {
      const all = intents.all(channelIds);
      try {
        return await base.markAllChannelsRead(channelIds);
      } finally {
        send(all);
      }
    },
    async markUnreadLocal(target: ReadTarget) {
      const result = await base.markUnreadLocal(target);
      send([intents.unread(target)]);
      return result;
    },
    async clearUnreadLocal(target: ReadTarget) {
      const result = await base.clearUnreadLocal(target);
      if (target.kind !== "message") send(intents.throughRow(target));
      return result;
    },
  };
}

/** `base` with the relay's row state, once the store has loaded. Until then,
 * and for any target the relay does not list, `base` answers unchanged. */
export function createActivityUnread({
  base,
  store,
  viewer,
  event,
}: ActivityUnreadOptions): UnreadCapability {
  const rows = new RelayRows(store);
  const intents = new ActivityIntents(rows, base, event);
  const send: Send = (sent) => {
    if (sent.length)
      void store.send(sent, (id) => event(id)?.created_at).catch(() => {});
  };
  const tagsYou = (id: string) => {
    const found = event(id);
    return !!found && tagsViewer(found, viewer);
  };
  return Object.freeze<UnreadCapability>({
    ...base,
    ...rowViews(base, rows, store, event),
    reading: relayReading(base, intents, send, tagsYou),
    ...readMarks(base, intents, send),
    ...rowMarks(base, intents, send),
  });
}
