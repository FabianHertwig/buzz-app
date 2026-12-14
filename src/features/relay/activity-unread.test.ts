import { afterEach, expect, test, vi } from "vitest";
import type { ReadIntent } from "./activity-api";
import { createActivityStore } from "./activity-store";
import { createActivityUnread, liveMessage } from "./activity-unread";
import {
  CHANNEL,
  conversationRow,
  DM,
  hex,
  holdRequests,
  memoryStorage,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";
import type { RelayEvent } from "./events";
import { hasUnread, type InboxItem, type InboxSnapshot } from "./inbox";
import { ordinaryUnread } from "../../bundled/channels/UnreadBadge";
import { keypair, message } from "./testing";
import {
  rowUnread,
  type UnreadCapability,
  type UnreadSnapshot,
} from "./unread";

const me = keypair();
const peer = keypair();
const ROOT_A = hex("1");
const ROOT_B = hex("2");

const inboxItem = (channelId: string, rootId?: string) =>
  ({
    id: rootId ?? channelId,
    channelId,
    target: rootId
      ? { kind: "thread", channelId, rootId }
      : { kind: "channel", channelId },
    messageIds: [hex("e")],
    unreadCount: 1,
    manual: false,
  }) as unknown as InboxItem;

/** The Inbox items Activity counts as unread. */
const unreadIds = (unread: UnreadCapability) =>
  unread
    .inbox()
    .items.filter(hasUnread)
    .map((item) => item.id);

/** NIP-RS with one unread channel, two threads and an Inbox of three. */
function nipRs() {
  const inbox: InboxSnapshot = {
    status: "ready",
    freshness: "observed",
    items: [inboxItem(CHANNEL), inboxItem(CHANNEL, ROOT_A), inboxItem(DM)],
  };
  const snapshots = new Map<string, UnreadSnapshot>();
  const ok = async () => ({
    operationId: "op",
    durability: "saved",
    sync: "pending",
  });
  return {
    inbox: () => inbox,
    subscribeInbox: () => () => {},
    snapshot: (target: { channelId: string }) => {
      let snapshot = snapshots.get(target.channelId);
      if (!snapshot) {
        snapshot = {
          target: { kind: "channel", channelId: target.channelId },
          observedCount: 3,
          attentionCount: 1,
          coverage: "observed",
          freshness: "observed",
          manual: "none",
          latestMessage: { id: hex("f"), createdAt: 9 },
        };
        snapshots.set(target.channelId, snapshot);
      }
      return snapshot;
    },
    subscribe: () => () => {},
    activity: (channelId: string) => ({
      channelId,
      coverage: "observed",
      freshness: "observed",
      items: [ROOT_A, ROOT_B].map((rootId) => ({
        channelId,
        rootId,
        unreadCount: 1,
      })),
      mentions: [
        {
          channelId,
          messageId: hex("e"),
          authorId: peer.pubkey,
          createdAt: 8,
          preview: "hi",
        },
      ],
    }),
    subscribeActivity: () => () => {},
    reading: () => ({
      view() {},
      observe: async () => {},
      catchUp: async () => {},
      dispose() {},
    }),
    markChannelRead: vi.fn(ok),
    markTimelineRead: vi.fn(ok),
    markAllChannelsRead: vi.fn(async () => []),
    markUnreadLocal: vi.fn(ok),
    clearUnreadLocal: vi.fn(ok),
    markThrough: vi.fn(ok),
    enterChannel: vi.fn(async () => {}),
  } as unknown as UnreadCapability;
}

const ROWS = [
  conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
  conversationRow(DM, { kind: "dm", unread: true, preview: hex("c") }),
  threadRow(ROOT_A, CHANNEL, { unread: false }),
  threadRow(ROOT_B, CHANNEL, { unread: true, preview: hex("b") }),
];

async function setup(
  events: RelayEvent[] = [],
  rows: unknown[] = ROWS,
  savedFlags?: unknown,
) {
  const relay = scriptedRelay();
  relay.read({
    rows,
    totals: totals({ dm: 1, thread: 1 }),
    next: null,
    marker: "1.0",
  });
  const store = createActivityStore({
    host: relay.host,
    storage: memoryStorage(undefined, savedFlags),
  });
  const sent: ReadIntent[][] = [];
  const send = store.send;
  store.send = async (intents, timeOf) => {
    sent.push([...intents]);
    return send(intents, timeOf);
  };
  const base = nipRs();
  const byId = new Map(events.map((event) => [event.id, event]));
  const unread = createActivityUnread({
    base,
    store,
    viewer: me.pubkey,
    event: (id) => byId.get(id),
  });
  return {
    relay,
    store,
    base,
    unread,
    sent,
    byId,
    loaded: () => store.sync(),
  };
}

test("reading an older message while scrolled up leaves the row's newer message unread", async () => {
  // The unread row shows hex("a") at 1796742805; the reader reads an earlier
  // message, held behind the carryover.
  const older = message(peer, CHANNEL, "earlier", 1796742700);
  const h = await setup(
    [older],
    [conversationRow(CHANNEL, { unread: true, preview: hex("a") })],
  );
  await h.loaded();
  await h.unread.markTimelineRead(CHANNEL, [older.id]);
  expect(h.sent).toEqual([
    [
      {
        type: "mark_through",
        target: { channelId: CHANNEL },
        messageId: older.id,
      },
    ],
  ]);
  expect(h.store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(true);
});

test("before the list loads, NIP-RS answers unchanged", async () => {
  const h = await setup();
  expect(h.unread.inbox()).toBe(h.base.inbox());
  expect(h.unread.snapshot({ kind: "channel", channelId: CHANNEL })).toBe(
    h.base.snapshot({ kind: "channel", channelId: CHANNEL }),
  );
});

test("rows read on the relay show read in the Inbox and leave the thread list", async () => {
  const h = await setup();
  await h.loaded();
  // Read conversations stay, so Activity → All lists them and its own filter
  // decides what Unread only shows.
  expect(h.unread.inbox().items.map((item) => item.id)).toEqual([
    CHANNEL,
    ROOT_A,
    DM,
  ]);
  expect(unreadIds(h.unread)).toEqual([DM]);
  expect(h.unread.activity(CHANNEL).items?.map((item) => item.rootId)).toEqual([
    ROOT_B,
  ]);
  // Top-level mentions go with their channel's row: read here, unread in
  // the DM.
  expect(h.unread.activity(CHANNEL).mentions).toEqual([]);
  expect(h.unread.activity(DM).mentions).toHaveLength(1);
  // The same snapshot until something changes.
  expect(h.unread.inbox()).toBe(h.unread.inbox());
  const channel = { kind: "channel", channelId: CHANNEL } as const;
  expect(h.unread.snapshot(channel)).toBe(h.unread.snapshot(channel));
  // The timeline is read; the one unread thread is the channel's attention.
  expect(h.unread.snapshot(channel).row).toEqual({
    observedCount: 1,
    attentionCount: 1,
    threadCount: 1,
    markedCount: 0,
  });
});

test("a DM reply unread on its thread row stays unread in the Inbox", async () => {
  const ROOT_C = hex("3");
  const ROOT_D = hex("4");
  const h = await setup(
    [],
    [
      conversationRow(DM, { kind: "dm", unread: false }),
      threadRow(ROOT_C, DM, { unread: true }),
      threadRow(ROOT_D, DM, { unread: false }),
    ],
  );
  const dmItem = (id: string, rootId: string, threadOnly: boolean) =>
    ({
      ...inboxItem(DM),
      id,
      rootId,
      ...(threadOnly ? { threadOnly: true } : {}),
    }) as InboxItem;
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    items: [
      dmItem("unread-thread", ROOT_C, true),
      dmItem("read-thread", ROOT_D, true),
      dmItem("mixed", ROOT_C, false),
    ],
  });
  await h.loaded();
  // The DM timeline is read on the relay, but ROOT_C's reply is not.
  expect(unreadIds(h.unread)).toEqual(["unread-thread", "mixed"]);
});

test("reading a selected DM keeps it in the Inbox, shown read, with Mark as unread to offer", async () => {
  const h = await setup(
    [],
    [conversationRow(DM, { kind: "dm", unread: true, preview: hex("c") })],
  );
  const dmItem = { ...inboxItem(DM), messageIds: [hex("c")], unreadCount: 2 };
  const unreadDm = {
    ...dmItem,
    manual: true,
    moreUnread: { count: 1, senders: [] },
    mention: { ...dmItem, unreadCount: 1 },
  } as unknown as InboxItem;
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    items: [unreadDm],
  });
  await h.loaded();
  expect(unreadIds(h.unread)).toEqual([DM]);
  await h.unread.markChannelRead(DM);
  // The relay lists it read: it stays in Activity, shown read with its
  // mention projection, so the page's selection and Mark as unread still
  // find it and its Unread-only filter keeps only what is unread.
  const [item] = h.unread.inbox().items;
  expect(item).toMatchObject({
    id: DM,
    unreadCount: 0,
    manual: false,
    mention: { unreadCount: 0 },
  });
  expect(item).not.toHaveProperty("moreUnread");
  expect(unreadIds(h.unread)).toEqual([]);
});

test("a DM the relay lists unread shows unread, and one it lists read shows read, whatever local evidence says", async () => {
  const OTHER_DM = "5b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
  const h = await setup(
    [],
    [
      conversationRow(DM, { kind: "dm", unread: true }),
      conversationRow(OTHER_DM, { kind: "dm", unread: false }),
    ],
  );
  const dmItem = (channelId: string, unreadCount: number, manual = false) =>
    ({ ...inboxItem(channelId), unreadCount, manual }) as InboxItem;
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    // Flagged on another device: this one has it read, and no mark.
    items: [dmItem(DM, 0), dmItem(OTHER_DM, 2, true)],
  });
  await h.loaded();
  expect(unreadIds(h.unread)).toEqual([DM]);
  expect(h.unread.inbox().items.map((item) => item.id)).toEqual([DM, OTHER_DM]);
});

test("a DM item read locally shows unread when only a reply's thread row is unread on the relay", async () => {
  const h = await setup(
    [],
    [
      conversationRow(DM, { kind: "dm", unread: false }),
      threadRow(ROOT_A, DM, { unread: true }),
    ],
  );
  const reply = message(peer, DM, "reply", 5, [
    ["e", ROOT_A, "", "root"],
    ["e", ROOT_A, "", "reply"],
  ]);
  h.byId.set(reply.id, reply);
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    items: [
      {
        ...inboxItem(DM),
        messageIds: [reply.id],
        unreadCount: 0,
      } as InboxItem,
    ],
  });
  await h.loaded();
  expect(unreadIds(h.unread)).toEqual([DM]);
});

test("a DM with an unread reply stays unread when its timeline or another thread is read", async () => {
  const top = message(peer, DM, "top", 4);
  const replyA = message(peer, DM, "a", 5, [
    ["e", ROOT_A, "", "root"],
    ["e", ROOT_A, "", "reply"],
  ]);
  const replyB = message(peer, DM, "b", 6, [
    ["e", ROOT_B, "", "root"],
    ["e", ROOT_B, "", "reply"],
  ]);
  const h = await setup(
    [top, replyA, replyB],
    [
      conversationRow(DM, { kind: "dm", unread: false }),
      threadRow(ROOT_A, DM, { unread: false }),
      threadRow(ROOT_B, DM, { unread: true }),
    ],
  );
  const dmItem = (id: string, messageIds: string[], rootId?: string) =>
    ({
      ...inboxItem(DM),
      id,
      messageIds,
      ...(rootId ? { rootId } : {}),
    }) as InboxItem;
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    items: [
      // The first unread message is on the timeline, read on the relay.
      dmItem("timeline-first", [top.id, replyB.id]),
      // The first unread thread is read; the second is not.
      dmItem("thread-first", [replyA.id, replyB.id], ROOT_A),
      dmItem("all-read", [top.id, replyA.id], ROOT_A),
    ],
  });
  await h.loaded();
  expect(unreadIds(h.unread)).toEqual(["timeline-first", "thread-first"]);
});

test("a DM flagged unread on its timeline from another device shows unread and opens the DM, even when its last message was a reply", async () => {
  const h = await setup(
    [],
    [
      conversationRow(DM, { kind: "dm", unread: true }),
      threadRow(ROOT_A, DM, { unread: false }),
    ],
  );
  // Read here, so no unread message: the item shows its latest reply's thread.
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    items: [
      {
        ...inboxItem(DM),
        rootId: ROOT_A,
        threadOnly: true,
        unreadCount: 0,
      } as InboxItem,
    ],
  });
  await h.loaded();
  expect(unreadIds(h.unread)).toEqual([DM]);
  expect(h.unread.inbox().items[0]).not.toHaveProperty("threadOnly");
});

test("live messages count only the relay's eligible kinds", () => {
  const event = message(peer, CHANNEL, "hello", 5);
  expect(liveMessage(event, me.pubkey)?.channelId).toBe(CHANNEL);
  for (const kind of [40002, 45001, 45003])
    expect(liveMessage({ ...event, kind }, me.pubkey)).toBeDefined();
  // A diff message (40008) is not activity on the relay.
  expect(liveMessage({ ...event, kind: 40008 }, me.pubkey)).toBeUndefined();
});

test("a muted channel with a mention for you stays bold", async () => {
  const h = await setup(
    [],
    [conversationRow(CHANNEL, { unread: false, muted: true })],
  );
  await h.loaded();
  const channel = { kind: "channel", channelId: CHANNEL } as const;
  const snapshot = h.unread.snapshot(channel);
  expect(snapshot.row).toMatchObject({ observedCount: 3, attentionCount: 1 });
  expect(rowUnread(snapshot, false, true)).toBe(true);
});

test("a channel read marks its timeline and its unread threads", async () => {
  const h = await setup();
  await h.loaded();
  await h.unread.markChannelRead(CHANNEL);
  expect(h.sent).toEqual([
    [
      {
        type: "mark_through",
        target: { channelId: CHANNEL },
        messageId: hex("a"),
      },
      {
        type: "mark_through",
        target: { channelId: CHANNEL, rootId: ROOT_B },
        messageId: hex("b"),
      },
    ],
  ]);
});

test("mark all read sends one mark per unread row", async () => {
  const h = await setup();
  await h.loaded();
  await h.unread.markAllChannelsRead();
  expect(h.sent[0]?.map((intent) => intent.target)).toEqual([
    { channelId: DM },
    { channelId: CHANNEL, rootId: ROOT_B },
  ]);
});

test("mark all read in one workspace leaves the other workspaces unread and unwritten", async () => {
  const h = await setup();
  await h.loaded();
  const workspace = new Set([CHANNEL]);
  await h.unread.markAllChannelsRead(workspace);
  // The DM is unread on the relay but outside the workspace: no mark, and
  // the local sweep is told to leave it.
  expect(h.base.markAllChannelsRead).toHaveBeenCalledWith(workspace);
  expect(h.sent[0]?.map((intent) => intent.target)).toEqual([
    { channelId: CHANNEL, rootId: ROOT_B },
  ]);
});

test("mark unread from a reply flags its thread from that message", async () => {
  const reply = message(peer, CHANNEL, "reply", 5, [
    ["e", ROOT_A, "", "root"],
    ["e", ROOT_A, "", "reply"],
  ]);
  const h = await setup([reply]);
  await h.loaded();
  await h.unread.markUnreadLocal({
    kind: "message",
    channelId: CHANNEL,
    messageId: reply.id,
  });
  expect(h.sent).toEqual([
    [
      {
        type: "mark_unread",
        target: { channelId: CHANNEL, rootId: ROOT_A },
        messageId: reply.id,
      },
    ],
  ]);
});

test("dwell reads only messages that tag you; bottom dwell marks through", async () => {
  const plain = message(peer, CHANNEL, "hello", 5);
  const mention = message(peer, CHANNEL, "hi", 6, [["p", me.pubkey]]);
  const h = await setup(
    [plain, mention],
    [conversationRow(CHANNEL, { unread: true, preview: mention.id })],
  );
  await h.loaded();
  const reading = h.unread.reading(CHANNEL);
  await reading.observe([plain.id, mention.id]);
  await reading.catchUp(mention.id);
  expect(h.sent).toEqual([
    [
      {
        type: "mark_read",
        target: { channelId: CHANNEL },
        messageId: mention.id,
      },
    ],
    [
      {
        type: "mark_through",
        target: { channelId: CHANNEL },
        messageId: mention.id,
      },
    ],
  ]);
});

test("dwelling again at the bottom of a conversation the relay lists read sends no mark, until it is marked unread", async () => {
  const older = message(peer, CHANNEL, "earlier", 6);
  const latest = message(peer, CHANNEL, "latest", 7);
  const h = await setup(
    [older, latest],
    [
      conversationRow(CHANNEL, {
        unread: false,
        preview: latest.id,
        createdAt: 7,
      }),
    ],
  );
  await h.loaded();
  const reading = h.unread.reading(CHANNEL);
  // Clicks and keys at the read bottom reschedule the dwell each time.
  await reading.catchUp(latest.id);
  await reading.catchUp(latest.id);
  await reading.catchUp(older.id);
  expect(h.sent).toEqual([]);
  // Marked unread (still pending), the next dwell reads it again.
  await h.unread.markUnreadLocal({ kind: "channel", channelId: CHANNEL });
  await reading.catchUp(latest.id);
  expect(h.sent.at(-1)).toEqual([
    {
      type: "mark_through",
      target: { channelId: CHANNEL },
      messageId: latest.id,
    },
  ]);
});

test("entering a channel sends nothing", async () => {
  const h = await setup();
  await h.loaded();
  await h.unread.enterChannel(CHANNEL, true);
  expect(h.sent).toEqual([]);
});

test("a dwell the lease declined sends nothing to the relay", async () => {
  const mention = message(peer, CHANNEL, "hi", 6, [["p", me.pubkey]]);
  const h = await setup([mention]);
  await h.loaded();
  // A Mark as unread during the dwell timer invalidated the lease.
  vi.spyOn(h.base, "reading").mockReturnValue({
    view() {},
    observe: async () => [],
    catchUp: async () => false,
    dispose() {},
  });
  const reading = h.unread.reading(CHANNEL);
  await reading.observe([mention.id]);
  await reading.catchUp(mention.id);
  expect(h.sent).toEqual([]);
});

test("a channel's top-level fields follow its relay row too", async () => {
  const h = await setup();
  const local = h.base.snapshot.bind(h.base);
  // No local evidence for the DM, which the relay shows unread.
  vi.spyOn(h.base, "snapshot").mockImplementation((target) =>
    target.channelId === DM
      ? {
          ...local(target),
          observedCount: null,
          attentionCount: null,
          coverage: "unknown",
        }
      : local(target),
  );
  await h.loaded();
  // The timeline is read on the relay, though local evidence shows 3: only
  // the unread thread counts, not the local backlog.
  expect(
    h.unread.snapshot({ kind: "channel", channelId: CHANNEL }),
  ).toMatchObject({ observedCount: 1, attentionCount: 1, manual: "none" });
  // Unread on the relay with no local evidence: Mark as read shows, Escape
  // stops there, and an archived DM appears.
  // Coverage stays local: the timeline's reading gate and the community
  // `known` check still wait for evidence of their own.
  expect(h.unread.snapshot({ kind: "channel", channelId: DM })).toMatchObject({
    observedCount: 1,
    coverage: "unknown",
  });
  // A thread's own snapshot (its reply badge, Mark as read or unread)
  // follows its thread row the same way.
  const thread = (rootId: string) =>
    ({ kind: "thread", channelId: CHANNEL, rootId }) as const;
  expect(h.unread.snapshot(thread(ROOT_A))).toMatchObject({
    observedCount: 0,
    attentionCount: 0,
    manual: "none",
  });
  expect(h.unread.snapshot(thread(ROOT_B))).toMatchObject({
    observedCount: 3,
    attentionCount: 1,
  });
});

/** Marked unread here on every target, with the overlay loaded. */
/** ROOT_B's root, loaded unless a test says otherwise. */
const ROOT_B_EVENT = { ...message(peer, CHANNEL, "root", 4), id: ROOT_B };

async function marked(
  carried = true,
  { rows = ROWS, events = [ROOT_B_EVENT] } = {},
) {
  const h = await setup(events, rows, { v: 1, carried, mutesMoved: carried });
  const local = h.base.snapshot.bind(h.base);
  const manual = vi.spyOn(h.base, "snapshot");
  manual.mockImplementation((target) => ({
    ...local(target),
    manual: "local-only",
  }));
  await h.loaded();
  return { ...h, manual, local };
}

/** The relay's next `since` page, holding `rows`. */
async function relayPage(
  h: Awaited<ReturnType<typeof setup>>,
  rows: unknown[],
) {
  nextPage(h, rows);
  await h.store.sync();
}

/** Queues the relay's answer to the next list read. */
const nextPage = (h: Awaited<ReturnType<typeof setup>>, rows: unknown[]) =>
  h.relay.read({ rows, totals: totals({}), next: null, marker: "2.0" });

const dmRow = (unread: boolean) =>
  conversationRow(DM, { kind: "dm", unread, preview: hex("c") });
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test.each([
  {
    carried: true,
    cleared: [
      { kind: "channel", channelId: DM },
      { kind: "thread", channelId: CHANNEL, rootId: ROOT_B },
    ],
  },
  // Before the carryover, NIP-RS still merges the other device's read.
  { carried: false, cleared: [] },
])(
  "a row another device reads clears this device's Mark as unread on it once carried: $carried",
  async ({ carried, cleared }) => {
    const h = await marked(carried);
    // CHANNEL's row is already read when the list loads, as it is while its
    // mark waits to reach the relay: only a row seen going read clears.
    expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
    // Another device reads the DM and ROOT_B's thread.
    await relayPage(h, [
      dmRow(false),
      threadRow(ROOT_B, CHANNEL, { unread: false, preview: hex("b") }),
    ]);
    expect(vi.mocked(h.base.clearUnreadLocal).mock.calls).toEqual(
      cleared.map((target) => [target]),
    );
  },
);

test("a clear that keeps failing is tried on later updates, three times in all", async () => {
  const h = await marked();
  const clear = vi.mocked(h.base.clearUnreadLocal);
  clear.mockRejectedValue(new Error("Unread target unavailable"));
  await relayPage(h, [dmRow(false)]);
  await settled();
  for (const preview of ["d", "e", "1", "2"]) {
    await relayPage(h, [
      conversationRow(CHANNEL, { unread: false, preview: hex(preview) }),
    ]);
    await settled();
  }
  expect(clear.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [{ kind: "channel", channelId: DM }]),
  );
});

test("a failed clear gives way once the row is unread again", async () => {
  const h = await marked();
  const clear = vi.mocked(h.base.clearUnreadLocal);
  clear.mockRejectedValueOnce(new Error("Unread target unavailable"));
  await relayPage(h, [dmRow(false)]);
  await settled();
  // A new message makes the DM unread again: the mark stands.
  const live = liveMessage(message(peer, DM, "again", 60), me.pubkey);
  if (live) h.store.observe(live);
  expect(h.store.snapshot().rows.get(`dm:${DM}`)?.unread).toBe(true);
  await relayPage(h, [
    conversationRow(CHANNEL, { unread: false, preview: hex("d") }),
  ]);
  expect(clear).toHaveBeenCalledTimes(1);
});

const DM_TARGET = { kind: "channel", channelId: DM } as const;
/** ROWS with the DM already read. */
const READ_ROWS = [
  conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
  dmRow(false),
  threadRow(ROOT_A, CHANNEL, { unread: false }),
  threadRow(ROOT_B, CHANNEL, { unread: true, preview: hex("b") }),
];
const dmUnread = (h: Awaited<ReturnType<typeof marked>>) =>
  h.store.snapshot().rows.get(`dm:${DM}`)?.unread;
afterEach(() => {
  vi.useRealTimers();
});

/** Lets a mark's write and the reads after it run out; with fake timers,
 * past the moment the read after a write waits. */
const quiet = async () => {
  for (let turn = 0; turn < 5; turn++)
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(250);
    else await settled();
};

test.each([
  // No answer: the mark and its owed retry both come back unknown, and the
  // mark stops showing.
  { outcome: "unknown", writes: 2 },
  { outcome: "blocked", writes: 1 },
])(
  "a Mark as unread whose write comes back $outcome is not cleared when the row reads read",
  async ({ outcome, writes }) => {
    const h = await marked(true, { rows: READ_ROWS });
    vi.useFakeTimers();
    if (outcome === "blocked") h.relay.write({ outcomes: ["blocked"] });
    nextPage(h, [dmRow(false)]);
    await h.unread.markUnreadLocal(DM_TARGET);
    await quiet();
    expect(h.relay.writes()).toHaveLength(writes);
    expect(dmUnread(h)).toBe(false);
    await relayPage(h, [dmRow(false)]);
    await quiet();
    expect(h.relay.reads()).toHaveLength(3);
    expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
  },
);

/** Marks the DM unread while a list read is in flight, then lets that read
 * answer from before the mark, with the DM read, and the read after it
 * answer `after`. */
async function markDuringRead(
  h: Awaited<ReturnType<typeof marked>>,
  after: unknown,
) {
  const reads = holdRequests(h.relay, "read");
  nextPage(h, [dmRow(false)]);
  const reading = h.store.sync();
  h.relay.write({ outcomes: ["applied"], rows: [dmRow(true)] });
  await h.unread.markUnreadLocal(DM_TARGET);
  await quiet();
  nextPage(h, [after]);
  for (let read = 0; read < 2; read++) {
    reads.release();
    await quiet();
  }
  await reading;
  expect(h.relay.reads()).toHaveLength(3);
}

test("a list read begun before this device's Mark as unread doesn't clear it", async () => {
  const h = await marked(true, { rows: READ_ROWS });
  await markDuringRead(h, dmRow(true));
  expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
  expect(dmUnread(h)).toBe(true);
});

test("a row such a read showed read is cleared once a later read shows it read too", async () => {
  const h = await marked(true, { rows: READ_ROWS });
  // Another device read the DM after the mark.
  await markDuringRead(h, dmRow(false));
  expect(vi.mocked(h.base.clearUnreadLocal).mock.calls).toEqual([[DM_TARGET]]);
});

test("a row read elsewhere while this device's mark is in flight keeps the mark", async () => {
  const h = await marked();
  const writes = holdRequests(h.relay, "write");
  h.relay.write({ outcomes: ["applied"], rows: [dmRow(true)] });
  void h.unread.markUnreadLocal(DM_TARGET);
  await quiet();
  expect(writes.waiting()).toBe(true);
  nextPage(h, [dmRow(false)]);
  const reading = h.store.sync();
  await quiet();
  expect(h.relay.reads()).toHaveLength(2);
  expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
  writes.release();
  await reading;
  await quiet();
  expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
});

test("a row read elsewhere while this device's mark is owed a retry keeps the mark", async () => {
  const h = await marked();
  vi.useFakeTimers();
  // No write answers: the mark comes back unknown twice and is owed a retry,
  // no longer shown.
  nextPage(h, [dmRow(true)]);
  await h.unread.markUnreadLocal(DM_TARGET);
  await quiet();
  expect(h.relay.writes()).toHaveLength(2);
  await relayPage(h, [dmRow(false)]);
  await quiet();
  expect(h.relay.reads()).toHaveLength(3);
  expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
});

test("this device's Mark as unread is cleared when another device reads the row after it", async () => {
  const h = await marked(true, { rows: READ_ROWS });
  vi.useFakeTimers();
  h.relay.write({ outcomes: ["applied"], rows: [dmRow(true)] });
  nextPage(h, [dmRow(true)]);
  await h.unread.markUnreadLocal(DM_TARGET);
  await quiet();
  expect(h.relay.reads()).toHaveLength(2);
  expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
  await relayPage(h, [dmRow(false)]);
  await quiet();
  expect(vi.mocked(h.base.clearUnreadLocal).mock.calls).toEqual([[DM_TARGET]]);
});

test("a row reported again while its clear is in flight is cleared again", async () => {
  const h = await marked();
  const clear = vi.mocked(h.base.clearUnreadLocal);
  let finish: (() => void) | undefined;
  clear.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ changed: true } as never);
      }),
  );
  await relayPage(h, [dmRow(false)]);
  // Unread again, then read elsewhere again, while the first clear runs.
  await relayPage(h, [dmRow(true)]);
  await relayPage(h, [dmRow(false)]);
  finish?.();
  await settled();
  await relayPage(h, [
    conversationRow(CHANNEL, { unread: false, preview: hex("d") }),
  ]);
  expect(clear.mock.calls).toEqual([[DM_TARGET], [DM_TARGET]]);
});

test("a read begun before this device's read answers keeps its answer, not the read's", async () => {
  const h = await marked();
  const reads = holdRequests(h.relay, "read");
  // The read in flight answers from before this device read the DM.
  nextPage(h, [dmRow(true)]);
  const reading = h.store.sync();
  h.relay.write({ outcomes: ["applied"], rows: [dmRow(false)] });
  // Its answer lands once the read in flight has installed.
  const sending = h.store.send([
    { type: "mark_through", target: { channelId: DM }, messageId: hex("c") },
  ]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  nextPage(h, [dmRow(false)]);
  for (let read = 0; read < 2; read++) {
    reads.release();
    await quiet();
  }
  await sending;
  await reading;
  expect(h.relay.reads()).toHaveLength(3);
  expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
});

test("a thread whose root isn't loaded waits for it without using a try", async () => {
  const h = await marked(true, { events: [] });
  const target = { kind: "thread", channelId: CHANNEL, rootId: ROOT_B };
  await relayPage(h, [
    threadRow(ROOT_B, CHANNEL, { unread: false, preview: hex("b") }),
  ]);
  for (const preview of ["d", "e", "1"]) {
    await relayPage(h, [
      conversationRow(CHANNEL, { unread: false, preview: hex(preview) }),
    ]);
    await settled();
  }
  expect(h.base.clearUnreadLocal).not.toHaveBeenCalled();
  h.byId.set(ROOT_B, ROOT_B_EVENT);
  await relayPage(h, [
    conversationRow(CHANNEL, { unread: false, preview: hex("f") }),
  ]);
  expect(vi.mocked(h.base.clearUnreadLocal).mock.calls).toEqual([[target]]);
});

test("one unsubscribe leaves the same listener on its other targets", async () => {
  const h = await setup();
  await h.loaded();
  const listener = vi.fn();
  const stop = h.unread.subscribe(
    { kind: "channel", channelId: CHANNEL },
    listener,
  );
  h.unread.subscribe({ kind: "channel", channelId: DM }, listener);
  stop();
  const live = liveMessage(message(peer, CHANNEL, "hello", 50), me.pubkey);
  if (live) h.store.observe(live);
  expect(listener).toHaveBeenCalled();
});

const threadItem = (id: string, rootId: string, messageIds: string[]) =>
  ({
    ...inboxItem(CHANNEL, rootId),
    id,
    messageIds,
  }) as InboxItem;

test("a mention that roots a read thread stays in the Inbox while its timeline row is unread", async () => {
  const h = await setup(
    [],
    [
      conversationRow(CHANNEL, { unread: true }),
      threadRow(ROOT_A, CHANNEL, { unread: false }),
    ],
  );
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    items: [
      // The root itself mentions you, so it is a timeline message too.
      threadItem("root-mention", ROOT_A, [ROOT_A, hex("e")]),
      // Replies alone are read with their thread.
      threadItem("replies", ROOT_A, [hex("e")]),
    ],
  });
  await h.loaded();
  expect(unreadIds(h.unread)).toEqual(["root-mention"]);
});

test("a reply whose root is unknown follows its thread row, not the timeline's", async () => {
  const reply = message(peer, CHANNEL, "reply", 5, [
    ["p", me.pubkey],
    ["e", ROOT_A, "", "root"],
    ["e", ROOT_A, "", "reply"],
  ]);
  const gone = message(peer, CHANNEL, "reply", 6, [
    ["p", me.pubkey],
    ["e", ROOT_B, "", "root"],
    ["e", ROOT_B, "", "reply"],
  ]);
  const h = await setup(
    [reply, gone],
    [
      conversationRow(CHANNEL, { unread: true }),
      threadRow(ROOT_A, CHANNEL, { unread: true }),
      threadRow(ROOT_B, CHANNEL, { unread: false }),
    ],
  );
  const unknownRoot = (id: string, messageId: string) =>
    ({
      ...inboxItem(CHANNEL),
      id,
      target: { kind: "message", channelId: CHANNEL, messageId },
      messageId,
      messageIds: [messageId],
      rootUnknown: true,
    }) as InboxItem;
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    items: [unknownRoot("unread", reply.id), unknownRoot("read", gone.id)],
  });
  await h.loaded();
  expect(unreadIds(h.unread)).toEqual(["unread"]);
});

test("an item led by a reply whose root is unknown stays while its timeline row is unread", async () => {
  // A DM item holds an unread top-level message and a reply in a thread the
  // relay lists as read; the reply leads the item.
  const top = message(peer, DM, "top", 4);
  const reply = message(peer, DM, "reply", 5, [
    ["e", ROOT_B, "", "root"],
    ["e", ROOT_B, "", "reply"],
  ]);
  const h = await setup(
    [top, reply],
    [
      conversationRow(DM, { kind: "dm", unread: true }),
      threadRow(ROOT_B, DM, { unread: false }),
    ],
  );
  vi.spyOn(h.base, "inbox").mockReturnValue({
    status: "ready",
    freshness: "observed",
    items: [
      {
        ...inboxItem(DM),
        target: { kind: "channel", channelId: DM },
        messageId: reply.id,
        messageIds: [reply.id, top.id],
        rootUnknown: true,
      } as InboxItem,
    ],
  });
  await h.loaded();
  expect(unreadIds(h.unread)).toEqual([DM]);
});

test("mark all read also clears muted rows whose mention still counts", async () => {
  const h = await setup(
    [],
    [
      conversationRow(CHANNEL, { unread: false, muted: true }),
      conversationRow(DM, { kind: "dm", unread: false, muted: true }),
      threadRow(ROOT_B, CHANNEL, { unread: true, preview: hex("b") }),
    ],
  );
  const local = h.base.snapshot.bind(h.base);
  // The muted DM has no attention locally; the muted channel has one mention.
  vi.spyOn(h.base, "snapshot").mockImplementation((target) =>
    target.channelId === DM
      ? { ...local(target), attentionCount: 0 }
      : local(target),
  );
  await h.loaded();
  await h.unread.markAllChannelsRead();
  expect(h.sent[0]?.map((intent) => intent.target)).toEqual([
    { channelId: CHANNEL },
    { channelId: CHANNEL, rootId: ROOT_B },
  ]);
});

test("mark all read also clears a muted row that holds only a local mark", async () => {
  const h = await setup(
    [],
    [conversationRow(CHANNEL, { unread: false, muted: true })],
  );
  const local = h.base.snapshot.bind(h.base);
  // Marked unread while muted: no attention, only the flag, which the relay
  // keeps for when the row is unmuted.
  vi.spyOn(h.base, "snapshot").mockImplementation((target) => ({
    ...local(target),
    attentionCount: 0,
    manual: "local-only",
  }));
  await h.loaded();
  await h.unread.markAllChannelsRead();
  expect(h.sent[0]?.map((intent) => intent.target)).toEqual([
    { channelId: CHANNEL },
  ]);
});

test("a channel read also clears its muted threads whose mention still counts", async () => {
  const h = await setup(
    [],
    [
      conversationRow(CHANNEL, { unread: false }),
      { ...threadRow(ROOT_A, CHANNEL, { unread: false }), state: "muted" },
    ],
  );
  await h.loaded();
  await h.unread.markChannelRead(CHANNEL);
  expect(h.sent[0]?.map((intent) => intent.target)).toEqual([
    { channelId: CHANNEL },
    { channelId: CHANNEL, rootId: ROOT_A },
  ]);
});

test("an unread thread counts for its channel while the timeline is read", async () => {
  const h = await setup(
    [],
    [
      conversationRow(CHANNEL, { unread: false }),
      threadRow(ROOT_A, CHANNEL, { unread: true }),
      threadRow(ROOT_B, CHANNEL, { unread: true }),
      conversationRow(DM, { kind: "dm", unread: false }),
      threadRow(hex("5"), DM, { unread: false }),
    ],
  );
  await h.loaded();
  const channel = h.unread.snapshot({ kind: "channel", channelId: CHANNEL });
  // Observed equals attention, so a channel is not bold for thread attention
  // alone, and Mark as read, Escape and an archived DM see the thread.
  expect(channel).toMatchObject({ observedCount: 2, attentionCount: 2 });
  expect(channel.row).toMatchObject({ observedCount: 2, attentionCount: 2 });
  expect(h.unread.snapshot({ kind: "channel", channelId: DM })).toMatchObject({
    observedCount: 0,
    attentionCount: 0,
  });
});

test("an unread thread does not hide an unread timeline before local evidence arrives", async () => {
  const h = await setup(
    [],
    [
      conversationRow(CHANNEL, { unread: true }),
      threadRow(ROOT_A, CHANNEL, { unread: true }),
    ],
  );
  const local = h.base.snapshot.bind(h.base);
  vi.spyOn(h.base, "snapshot").mockImplementation((target) => ({
    ...local(target),
    observedCount: null,
    attentionCount: null,
    coverage: "unknown",
  }));
  await h.loaded();
  const channel = h.unread.snapshot({ kind: "channel", channelId: CHANNEL });
  // The thread is attention; the timeline is ordinary unread beside it.
  expect(channel.attentionCount).toBe(1);
  expect(ordinaryUnread(channel, false)).toBe(true);
});

test("mentions leave a channel's activity once its timeline is read on the relay", async () => {
  const mention = {
    channelId: CHANNEL,
    messageId: hex("e"),
    authorId: peer.pubkey,
    createdAt: 5,
    preview: "hi",
  };
  const h = await setup();
  const local = h.base.activity.bind(h.base);
  vi.spyOn(h.base, "activity").mockImplementation((channelId) => ({
    ...local(channelId),
    mentions: [{ ...mention, channelId }],
  }));
  await h.loaded();
  // CHANNEL is read on the relay; the DM is unread.
  expect(h.unread.activity(CHANNEL).mentions).toEqual([]);
  expect(h.unread.activity(DM).mentions).toHaveLength(1);
});
