import { afterEach, expect, test, vi } from "vitest";
import { FOCUS_SYNC_FLOOR_MS } from "./activity-binding";
import {
  type ActivityStore,
  LIST_MAX_ROWS,
  MAX_HELD_INTENTS,
  MAX_SEND_ATTEMPTS,
  POST_WRITE_SYNC_DEBOUNCE_MS,
} from "./activity-store";
import {
  activityCacheUsage,
  browserActivityStorage,
  forgetActivityList,
  purgeActivityStorage,
} from "./activity-storage";
import { relayPartition } from "./partition";
import { purgeRelayCache, purgeRelayPartition } from "./partition-purge";
import {
  applied,
  CHANNEL,
  conversationRow,
  createTestStore,
  disposeStores,
  DM,
  firstPage,
  hex,
  holdWrites,
  markUnread,
  loaded,
  memoryStorage,
  OTHER,
  ME,
  ROOT,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";

afterEach(() => {
  disposeStores();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a first page fills the list, and a restart reads since its saved marker", async () => {
  const { relay, storage, store } = loaded();
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
  ]);
  expect(store.snapshot().status).toBe("ready");
  expect(store.snapshot().rows.size).toBe(2);

  const again = scriptedRelay();
  again.read({ rows: [], totals: null, marker: "101.0" });
  const restarted = createTestStore({ host: again.host, storage });
  // Cold start shows the saved rows before any read.
  expect(restarted.snapshot().status).toBe("ready");
  expect(restarted.snapshot().totals).toEqual(
    totals({ channel: 1, thread: 1 }),
  );
  await restarted.sync();
  expect(again.reads().map((request) => request.path)).toEqual([
    "/me/activity?since=100.5",
  ]);
  // Null totals keep the last ones.
  expect(restarted.snapshot().totals).toEqual(
    totals({ channel: 1, thread: 1 }),
  );
});

test("the first-page fill follows next and keeps the first page's marker and totals", async () => {
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL)], { next: "cursor1" }));
  relay.read({
    rows: [conversationRow(DM, { kind: "dm" })],
    next: null,
    marker: "200.0",
  });
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
    "/me/activity?limit=500&before=cursor1",
  ]);
  expect(store.snapshot().rows.size).toBe(2);
  expect(store.snapshot().totals?.channel).toBe(1);
});

test("reset discards the list and reads page one again", async () => {
  const { relay, store } = loaded();
  await store.sync();
  relay.read({ rows: [], reset: true, marker: null });
  relay.read(
    firstPage([conversationRow(DM, { kind: "dm" })], { marker: "300.0" }),
  );
  await store.sync();
  expect([...store.snapshot().rows.keys()]).toEqual([`dm:${DM}`]);
});

test("a reset read records one timing sample per GET", async () => {
  const { relay, store } = loaded();
  await store.sync();
  const before = store.healthSnapshot().readSamples?.length ?? 0;
  relay.read({ rows: [], reset: true, marker: null });
  relay.read(firstPage([conversationRow(CHANNEL)], { next: "cursor1" }));
  relay.read({
    ...firstPage([conversationRow(DM, { kind: "dm" })]),
    next: null,
  });
  await store.sync();
  expect(store.healthSnapshot().readSamples).toHaveLength(before + 3);
});

test("a removed conversation drops its threads with it", async () => {
  const { relay, store } = loaded();
  await store.sync();
  relay.read({
    rows: [],
    removed: [{ kind: "channel", id: CHANNEL }],
    totals: totals(),
    marker: "101.0",
  });
  await store.sync();
  expect(store.snapshot().rows.size).toBe(0);
  expect(store.snapshot().totals).toEqual(totals());
});

test("a failed read keeps the last rows, marks them stale and waits out Retry-After", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const { relay, store } = loaded();
  await store.sync();
  relay.read({}, { status: 429, headers: { "retry-after": "30" } });
  await store.sync();
  expect(store.snapshot().status).toBe("stale");
  expect(store.snapshot().rows.size).toBe(2);
  // Inside the window nothing is read.
  await store.sync();
  expect(relay.reads()).toHaveLength(2);
  relay.read({ rows: [], marker: "102.0" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(relay.reads()).toHaveLength(3);
  expect(store.snapshot().status).toBe("ready");
});

test("a retry timer that fires before the clock reaches its time still reads", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    // The clock never moves, so the retry always lands "early".
    now: () => 0,
    random: () => 1,
  });
  await store.sync();
  expect(store.snapshot().status).toBe("empty");
  relay.read(firstPage([conversationRow(CHANNEL)]));
  await vi.advanceTimersByTimeAsync(1000);
  expect(store.snapshot().status).toBe("ready");
});

test("a malformed page fails the read rather than moving the marker", async () => {
  const { relay, store, storage } = loaded();
  await store.sync();
  relay.read({ rows: [{ kind: "channel", id: CHANNEL }], marker: "999.0" });
  await store.sync();
  expect(store.snapshot().status).toBe("stale");
  expect((storage.value as { marker: string }).marker).toBe("100.5");
});

test("a huge Retry-After waits at most an hour", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const { relay, store } = loaded();
  await store.sync();
  relay.read({}, { status: 429, headers: { "retry-after": "3000000" } });
  await store.sync();
  await vi.advanceTimersByTimeAsync(1000);
  expect(relay.reads()).toHaveLength(2);
  relay.read({ rows: [], marker: "102.0" });
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(relay.reads()).toHaveLength(3);
});

const row = (
  store: { snapshot(): { rows: ReadonlyMap<string, unknown> } },
  key: string,
) =>
  store.snapshot().rows.get(key) as
    | { unread: boolean; muted: boolean }
    | undefined;

const through = (channelId: string, messageId = hex("a")) =>
  ({ type: "mark_through", target: { channelId }, messageId }) as const;

test("a mark shows at once, and the row the relay answers with stands", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  const held = holdWrites(relay);
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  const sending = store.send([through(CHANNEL)]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  held.release();
  await sending;
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
});

/** A store whose first read listed `rows`, with marks still held. */
async function holding(rows = [conversationRow(CHANNEL)]) {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  relay.read(firstPage(rows));
  const store = createTestStore({
    host: relay.host,
    storage,
    nipRsSettled: true,
  });
  await store.sync();
  return { relay, storage, store };
}

/** Each request's intent types, in the order sent. */
const intentTypes = (relay: ReturnType<typeof scriptedRelay>) =>
  relay
    .writes()
    .map((request) =>
      (request.body as { intents: { type: string }[] }).intents.map(
        (intent) => intent.type,
      ),
    );

test("marks wait until the carryover settles, then go out in the order asked", async () => {
  const { relay, store } = await holding();
  relay.write(applied(1));
  relay.write(applied(1));
  await store.send([through(CHANNEL)]);
  // Shown at once, but nothing reaches the relay: its first mark would close
  // the account's carryover.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
  await store.send([{ type: "mark_unread", target: { channelId: CHANNEL } }]);
  expect(relay.writes()).toEqual([]);
  store.settleCarryover();
  await vi.waitFor(() =>
    expect(intentTypes(relay)).toEqual([["mark_through"], ["mark_unread"]]),
  );
});

test("a held mark stays shown over a read, and only the relay's row is saved", async () => {
  const { relay, storage, store } = await holding();
  const saved = () =>
    (storage.value as { rows: { id: string; unread: boolean }[] }).rows.find(
      (entry) => entry.id === CHANNEL,
    )?.unread;
  await store.send([through(CHANNEL)]);
  // A read that leaves the row alone saves the relay's copy: a quit now
  // leaves nothing on disk the relay does not hold.
  relay.read({ rows: [], marker: "101.0" });
  await store.sync();
  expect(saved()).toBe(true);
  // A read that lists the row unread does not undo the mark.
  relay.read({ rows: [conversationRow(CHANNEL)], marker: "102.0" });
  await store.sync();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(saved()).toBe(true);
});

test("a held mark does not hide a newer message, live or from a read", async () => {
  const { relay, store } = await holding([
    conversationRow(CHANNEL),
    conversationRow(DM, { kind: "dm" }),
  ]);
  await store.send([through(CHANNEL), through(DM)]);
  store.observe({ ...message, id: hex("e") });
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  relay.read({
    rows: [conversationRow(DM, { kind: "dm", preview: hex("f") })],
    marker: "101.0",
  });
  await store.sync();
  expect(row(store, `dm:${DM}`)?.unread).toBe(true);
});

test("clear drops held marks, so the carryover sends none of them", async () => {
  const { relay, store } = await holding();
  await store.send([through(CHANNEL)]);
  store.clear();
  store.settleCarryover();
  relay.write(applied(1));
  await store.send([through(DM)]);
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        {
          type: "mark_through",
          target: { channel_id: DM },
          message_id: hex("a"),
        },
      ],
    },
  ]);
});

test("marks go out one request at a time, in the order asked", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL),
    conversationRow(DM, { kind: "dm" }),
  ]);
  await store.sync();
  const held = holdWrites(relay);
  relay.write(applied(1));
  relay.write(applied(1));
  const first = store.send([through(CHANNEL)]);
  const second = store.send([
    { type: "mark_unread", target: { channelId: CHANNEL } },
  ]);
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  // Only the first has been sent: the second waits for its answer.
  held.release();
  await vi.waitFor(() => expect(relay.writes()).toHaveLength(1));
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  expect(relay.writes()).toHaveLength(1);
  held.release();
  await Promise.all([first, second]);
  expect(
    relay
      .writes()
      .map(
        (request) =>
          (request.body as { intents: { type: string }[] }).intents[0]?.type,
      ),
  ).toEqual(["mark_through", "mark_unread"]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
});

test.each([
  ["blocked", { outcomes: ["blocked"] }],
  ["invalid", { outcomes: ["invalid"] }],
])(
  "a mark the relay terminally rejected (%s) puts its row and totals back",
  async (_, answer) => {
    const { relay, store } = loaded([conversationRow(CHANNEL)]);
    await store.sync();
    relay.write(answer);
    await store.send([through(CHANNEL)]);
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
    expect(store.snapshot().totals?.channel).toBe(1);
    expect(store.heldCount).toBe(0);
  },
);

test("a write is followed by a since read for the totals it changed", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  relay.write(applied(1));
  relay.read({ rows: [], totals: totals({ thread: 1 }), marker: "101.0" });
  await store.send([through(CHANNEL)]);
  await vi.waitFor(() => expect(relay.reads()).toHaveLength(2));
  expect(relay.reads()[1]?.path).toBe("/me/activity?since=100.5");
});

test("more than 100 intents go in requests of 100", async () => {
  const { relay, store } = loaded();
  await store.sync();
  const intents = Array.from({ length: 150 }, () => through(CHANNEL));
  relay.write(applied(100));
  relay.write(applied(50));
  await store.send(intents);
  expect(
    relay
      .writes()
      .map(
        (request) => (request.body as { intents: unknown[] }).intents.length,
      ),
  ).toEqual([100, 50]);
});

test("a mark asked for before clear sends nothing after it", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  const held = holdWrites(relay);
  relay.write(applied(1));
  const first = store.send([through(CHANNEL)]);
  const second = store.send([through(DM)]);
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  store.clear();
  held.release();
  await Promise.all([first, second]);
  expect(relay.writes()).toHaveLength(1);
  expect(store.snapshot().rows.size).toBe(0);
});

test("a mark for a row the list does not have is still sent", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  relay.write(applied(1));
  await store.send([through(DM)]);
  expect(relay.writes()).toHaveLength(1);
});

const message = {
  channelId: CHANNEL,
  id: hex("c"),
  pubkey: OTHER,
  createdAt: 1796742900,
  broadcast: false,
  agents: false,
  own: false,
};

test("a live message follows the contract's rule for each row", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  relay.read({ rows: [], totals: null, marker: "100.6" });
  // An agents-only reply moves neither its thread nor its conversation.
  store.observe({ ...message, rootId: ROOT, agents: true });
  expect(row(store, `thread:${ROOT}`)?.unread).toBe(false);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  // A top-level message makes the conversation unread; one you send reads it.
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  const mine = { ...message, id: hex("e"), pubkey: ME, own: true };
  store.observe({ ...mine, sentHere: true });
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  await store.whenRead();
  expect(relay.reads()).toHaveLength(2);
});

test("a message you send leaves a row marked unread from a message unread until the relay says", async () => {
  const mine = {
    ...message,
    id: hex("e"),
    pubkey: ME,
    own: true,
    sentHere: true,
  };
  const marked = { ...conversationRow(CHANNEL), unread_from: message.id };
  const page = (unread: boolean) => ({
    rows: [
      {
        ...conversationRow(CHANNEL, { unread, preview: mine.id, author: ME }),
        unread_from: unread ? message.id : null,
      },
    ],
    totals: totals({ channel: unread ? 1 : 0 }),
    marker: "100.6",
  });
  const unread = (store: ActivityStore) =>
    row(store, `channel:${CHANNEL}`)?.unread;
  // The relay can clear the mark and still name its message: then your
  // message read the row.
  for (const kept of [true, false]) {
    const { relay, store } = loaded([marked]);
    await store.sync();
    relay.read(page(kept));
    store.observe(mine);
    expect(unread(store)).toBe(true);
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    expect(unread(store)).toBe(kept);
  }
  // Sent while the read that brings another device's mark is under way.
  vi.useFakeTimers();
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
    postWriteSyncDebounceMs: POST_WRITE_SYNC_DEBOUNCE_MS,
  });
  await store.sync();
  const request = relay.host.request;
  const gate = holdReads(relay);
  relay.read({
    rows: [marked],
    totals: totals({ channel: 1 }),
    marker: "100.6",
  });
  relay.read(page(false));
  const reading = store.sync();
  await gate.arrived();
  store.observe(mine);
  // The post's check is queued before the older response arrives.
  await vi.advanceTimersByTimeAsync(POST_WRITE_SYNC_DEBOUNCE_MS + 1);
  gate.release();
  await gate.arrived();
  expect(unread(store)).toBe(true);
  relay.host.request = request;
  gate.release();
  await reading;
  // Answer a redundant GET so a fixture error cannot add retries.
  relay.read({ rows: [], totals: null, marker: "100.7" });
  await vi.advanceTimersByTimeAsync(2 * POST_WRITE_SYNC_DEBOUNCE_MS);
  expect(relay.reads().map((read) => read.path)).toEqual([
    "/me/activity?limit=500",
    "/me/activity?since=100.5",
    "/me/activity?since=100.6",
  ]);
  expect(unread(store)).toBe(false);
});

test.each([
  { sentHere: false, delay: 750 },
  { sentHere: true, delay: 750 },
  { sentHere: false, delay: POST_WRITE_SYNC_DEBOUNCE_MS + 1 },
  { sentHere: true, delay: POST_WRITE_SYNC_DEBOUNCE_MS + 1 },
])(
  "an unlisted thread reply needs one refresh when the older page arrives after $delay ms (sentHere=$sentHere)",
  async ({ sentHere, delay }) => {
    vi.useFakeTimers();
    const relay = scriptedRelay();
    relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: POST_WRITE_SYNC_DEBOUNCE_MS,
    });
    await store.sync();
    const mine = { ...message, rootId: ROOT, pubkey: ME, own: true, sentHere };
    relay.read({
      rows: [threadRow(ROOT, CHANNEL)],
      totals: totals({ thread: 1 }),
      marker: "100.6",
    });
    relay.read({
      rows: [
        {
          ...threadRow(ROOT, CHANNEL, { unread: false, preview: mine.id }),
          preview: { id: mine.id, pubkey: ME, created_at: mine.createdAt },
        },
      ],
      totals: totals(),
      marker: "100.7",
    });
    // Let a redundant request succeed so retries cannot affect the count.
    relay.read({ rows: [], totals: null, marker: "100.8" });
    const request = relay.host.request;
    const gate = holdReads(relay);
    const reading = store.sync();
    await gate.arrived();
    store.observe(mine);
    await vi.advanceTimersByTimeAsync(delay);
    relay.host.request = request;
    gate.release();
    await reading;
    // A queued check runs immediately. A pending one keeps its original deadline.
    await vi.advanceTimersByTimeAsync(
      Math.max(0, POST_WRITE_SYNC_DEBOUNCE_MS - delay),
    );
    expect(relay.reads().at(-1)?.path).toBe("/me/activity?since=100.6");
    await vi.advanceTimersByTimeAsync(2 * POST_WRITE_SYNC_DEBOUNCE_MS);
    expect(row(store, `thread:${ROOT}`)).toMatchObject({
      unread: false,
      preview: { id: mine.id },
    });
    expect(relay.reads().map((read) => read.path)).toEqual([
      "/me/activity?limit=500",
      "/me/activity?since=100.5",
      "/me/activity?since=100.6",
    ]);
  },
);

test("your own message from elsewhere leaves its rows as they were, and the relay says whether it read them", async () => {
  const mine = { ...message, id: hex("e"), pubkey: ME, own: true };
  const rows = (unread: boolean) => [
    conversationRow(CHANNEL, { unread, preview: mine.id, author: ME }),
    threadRow(ROOT, CHANNEL, { unread, preview: mine.id }),
  ];
  // Unread messages before it: the relay sent it at its scheduled time, so
  // they stay unread, or it was posted on another device, so they are read.
  for (const unread of [true, false]) {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: true }),
      threadRow(ROOT, CHANNEL, { unread: true }),
    ]);
    await store.sync();
    relay.read({ rows: rows(unread), totals: totals(), marker: "100.6" });
    store.observe({ ...mine, rootId: ROOT, broadcast: true });
    for (const key of [`channel:${CHANNEL}`, `thread:${ROOT}`])
      expect(row(store, key)).toMatchObject({
        unread: true,
        preview: { id: mine.id },
      });
    await vi.waitFor(() => expect(relay.reads()).toHaveLength(2));
    await vi.waitFor(() =>
      expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(unread),
    );
    expect(row(store, `thread:${ROOT}`)?.unread).toBe(unread);
  }
  // The preview can move locally without asking for another count.
  const { store, relay } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.observe(mine);
  await store.whenRead();
  expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
    unread: false,
    preview: { id: mine.id },
  });
  expect(relay.reads().map((read) => read.path)).toEqual([
    "/me/activity?limit=500",
  ]);
});

test("your reply skips the check only when both rows are listed, read and unmuted", async () => {
  const channel = conversationRow(CHANNEL, { unread: false });
  const thread = threadRow(ROOT, CHANNEL, { unread: false });
  for (const rows of [
    [channel],
    [thread],
    [channel, threadRow(ROOT, CHANNEL)],
    [conversationRow(CHANNEL, { unread: false, muted: true }), thread],
  ]) {
    const { relay, store } = loaded(rows);
    await store.sync();
    relay.read({ rows: [channel, thread], totals: totals(), marker: "100.6" });
    store.observe({ ...message, rootId: ROOT, pubkey: ME, own: true });
    await store.whenRead();
    expect(relay.reads()).toHaveLength(2);
    store.observe({
      ...message,
      id: hex("f"),
      rootId: ROOT,
      pubkey: ME,
      own: true,
    });
    await store.whenRead();
    expect(relay.reads()).toHaveLength(2);
  }
});

test("a post corrects an older mention count arriving during a read", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  relay.read({ rows: [], totals: totals({ mention: 1 }), marker: "100.6" });
  relay.read({ rows: [], totals: totals(), marker: "100.7" });
  const reading = store.sync();
  store.observe({ ...message, pubkey: ME, own: true });
  await reading;
  expect(relay.reads()).toHaveLength(3);
  expect(store.snapshot().totals?.mention).toBe(0);
});

test.each([true, false])(
  "your own message clears what else the relay reads with it (sent here: %s)",
  async (sentHere) => {
    const mine = { ...message, id: hex("e"), pubkey: ME, own: true, sentHere };
    // Reading the latest broadcast in its thread can leave an earlier
    // channel mention counted even on an unmuted, read row.
    for (const muted of [true, false]) {
      const tagged = scriptedRelay();
      tagged.read({
        ...firstPage([conversationRow(CHANNEL, { unread: false, muted })]),
        totals: totals({ mention: 1 }),
      });
      tagged.read({ rows: [], totals: totals(), marker: "100.6" });
      const store = createTestStore({
        host: tagged.host,
        storage: memoryStorage(),
        carried: true,
        nipRsSettled: true,
      });
      await store.sync();
      expect(store.snapshot().totals?.mention).toBe(1);
      store.observe(mine);
      await vi.waitFor(() => expect(store.snapshot().totals?.mention).toBe(0));
    }
    // A reply also sent to the channel made it unread; its thread is unlisted.
    const bold = loaded([conversationRow(CHANNEL, { unread: true })]);
    bold.relay.read({
      rows: [conversationRow(CHANNEL, { unread: false })],
      totals: totals(),
      marker: "100.6",
    });
    await bold.store.sync();
    bold.store.observe({ ...mine, rootId: ROOT });
    await vi.waitFor(() =>
      expect(row(bold.store, `channel:${CHANNEL}`)?.unread).toBe(false),
    );
  },
);

test("a reply for people that lists its thread asks the relay only while it is unlisted", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  const reply = { ...message, rootId: ROOT, listsThread: true };
  relay.read({
    rows: [threadRow(ROOT, CHANNEL, { unread: true })],
    totals: totals({ thread: 1 }),
    marker: "100.6",
  });
  await store.sync();
  store.observe({ ...reply, listsThread: false });
  store.observe({ ...reply, agents: true });
  await Promise.resolve();
  expect(relay.reads()).toHaveLength(1);
  store.observe(reply);
  await vi.waitFor(() =>
    expect(row(store, `thread:${ROOT}`)?.unread).toBe(true),
  );
  // Now that it is listed, the next reply asks nothing.
  store.observe({ ...reply, id: hex("d") });
  await store.whenRead();
  expect(relay.reads()).toHaveLength(2);
});

test("a message sent here reads an unread row at once, then checks with the relay in case it was manually unread", async () => {
  const mine = {
    ...message,
    id: hex("e"),
    pubkey: ME,
    own: true,
    sentHere: true,
  };
  // Unread row: clears optimistically, then adopts the relay's answer (e.g.
  // still unread when the row was manually marked unread).
  for (const relayUnread of [true, false]) {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: true }),
    ]);
    await store.sync();
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: relayUnread,
          preview: mine.id,
          author: ME,
        }),
      ],
      totals: totals({ channel: relayUnread ? 1 : 0 }),
      marker: "100.6",
    });
    store.observe(mine);
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
    await vi.waitFor(() => expect(relay.reads()).toHaveLength(2));
    await vi.waitFor(() =>
      expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(relayUnread),
    );
  }
  // Already read row: no check needed for ordinary chatting.
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.observe(mine);
  await Promise.resolve();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(relay.reads()).toHaveLength(1);
});

test("a live deletion of a row's preview asks the relay, while non-preview deletions do not", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: true, preview: hex("a") }),
  ]);
  await store.sync();
  // Unrelated deletion (e.g. older message in a moderation sweep): no read.
  store.observeDeletions(new Set([hex("9")]));
  await Promise.resolve();
  expect(relay.reads()).toHaveLength(1);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);

  // Deleting the row's current preview triggers a since read and adopts the
  // relay's fallback preview and unread state.
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, preview: hex("0") })],
    totals: totals(),
    marker: "100.6",
  });
  store.observeDeletions(new Set([hex("a")]));
  await vi.waitFor(() => expect(relay.reads()).toHaveLength(2));
  await vi.waitFor(() =>
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: false,
      preview: { id: hex("0") },
    }),
  );
  expect(store.snapshot().totals?.channel).toBe(0);
});

test("a live deletion of a non-preview mention asks the relay only while totals.mention > 0", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: true, preview: hex("b") }),
  ]);
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
    totals: totals({ channel: 1, mention: 1 }),
    marker: "100.6",
  });
  await store.sync();
  await store.sync();
  expect(store.snapshot().totals?.mention).toBe(1);
  expect(relay.reads()).toHaveLength(2);

  // A known non-mention deletion that is not any row's preview schedules no read.
  store.observeDeletions(new Set([hex("9")]), false);
  await Promise.resolve();
  expect(relay.reads()).toHaveLength(2);

  // Deleting a non-preview message that could be an unread mention schedules a
  // check and drops totals.mention (no limit=1 fallback when since includes
  // fresh totals).
  relay.read({
    rows: [],
    totals: totals({ channel: 1, mention: 0 }),
    marker: "100.7",
  });
  store.observeDeletions(new Set([hex("a")]), true);
  await vi.waitFor(() => expect(relay.reads()).toHaveLength(3));
  await vi.waitFor(() => expect(store.snapshot().totals?.mention).toBe(0));

  // With totals.mention back at 0, another non-preview deletion schedules no read.
  store.observeDeletions(new Set([hex("8")]), true);
  await Promise.resolve();
  expect(relay.reads()).toHaveLength(3);

  // Quiet-account case: when the mention deletion's since read returns
  // totals: null (past the relay's 30 s overlap with no other changes), one
  // page-one limit=1 read refreshes only totals.mention without adopting its
  // marker or overwriting other totals. That page names no mentions, so only
  // the deleted id leaves the cached ones.
  relay.read({
    rows: [],
    totals: totals({ channel: 1, mention: 2 }),
    unread_mentions: { ids: [hex("a"), hex("f")], after: 1 },
    marker: "100.8",
  });
  await store.sync();
  expect(store.snapshot().totals?.mention).toBe(2);

  // Deleting a message that is not one of them keeps them all.
  relay.read({
    rows: [],
    totals: null,
    unread_mentions: null,
    marker: "100.9",
  });
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, preview: hex("0") })],
    totals: totals({ channel: 9, mention: 2 }),
    unread_mentions: null,
    marker: "999.8",
  });
  store.observeDeletions(new Set([hex("b")]), true);
  await vi.waitFor(() => expect(relay.reads()).toHaveLength(6));
  expect(relay.reads()[4]?.path).toBe("/me/activity?since=100.8");
  expect(relay.reads()[5]?.path).toBe("/me/activity?limit=1");
  await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(4));
  expect(store.snapshot().totals?.mention).toBe(2);
  expect(store.snapshot().mentions).toEqual([hex("a"), hex("f")]);

  relay.read({
    rows: [],
    totals: null,
    unread_mentions: null,
    marker: "100.10",
  });
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, preview: hex("0") })],
    totals: totals({ channel: 9, mention: 1 }),
    unread_mentions: null,
    marker: "999.9",
  });
  store.observeDeletions(new Set([hex("a")]), true);
  await vi.waitFor(() => expect(relay.reads()).toHaveLength(8));
  expect(relay.reads()[6]?.path).toBe("/me/activity?since=100.9");
  expect(relay.reads()[7]?.path).toBe("/me/activity?limit=1");
  await vi.waitFor(() => expect(store.snapshot().totals?.mention).toBe(1));
  expect(store.snapshot().mentions).toEqual([hex("f")]);
  expect(store.snapshot().totals?.channel).toBe(1);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);

  // The next since read continues from the since marker (100.10), not the
  // limit=1 page-one marker (999.9), so no pending row updates are skipped.
  relay.read({ rows: [], totals: null, marker: "100.11" });
  await store.sync();
  expect(relay.reads()[8]?.path).toBe("/me/activity?since=100.10");
});

test("a live mention raises totals.mention via the relay, even in a muted channel or unlisted thread", async () => {
  // Muted channel: row stays read, but mention total updates from the relay.
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false, muted: true }),
  ]);
  await store.sync();
  relay.read({
    rows: [],
    totals: totals({ mention: 1 }),
    marker: "100.6",
  });
  store.observe({ ...message, mentionsViewer: true });
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  await vi.waitFor(() => expect(relay.reads()).toHaveLength(2));
  await vi.waitFor(() => expect(store.snapshot().totals?.mention).toBe(1));

  // Unlisted thread: no listed row changes, yet the check still runs.
  const unlisted = loaded([conversationRow(CHANNEL, { unread: false })]);
  await unlisted.store.sync();
  unlisted.relay.read({
    rows: [threadRow(hex("9"), CHANNEL, { unread: true, preview: hex("c") })],
    totals: totals({ thread: 1, mention: 2 }),
    marker: "100.6",
  });
  unlisted.store.observe({
    ...message,
    rootId: hex("9"),
    mentionsViewer: true,
  });
  await vi.waitFor(() => expect(unlisted.relay.reads()).toHaveLength(2));
  await vi.waitFor(() =>
    expect(unlisted.store.snapshot().totals?.mention).toBe(2),
  );

  // Agents-only or own mentions do not earn attention and trigger no check.
  const quiet = loaded([conversationRow(CHANNEL, { unread: false })]);
  await quiet.store.sync();
  quiet.store.observe({ ...message, agents: true, mentionsViewer: true });
  quiet.store.observe({
    ...message,
    id: hex("e"),
    pubkey: ME,
    own: true,
    mentionsViewer: true,
  });
  await Promise.resolve();
  expect(quiet.relay.reads()).toHaveLength(1);
});

test("a live message never makes a muted row unread, though it moves its preview", async () => {
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false, muted: true }),
  ]);
  await store.sync();
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  const preview = (
    store.snapshot().rows.get(`channel:${CHANNEL}`) as {
      preview: { id: string };
    }
  ).preview;
  expect(preview.id).toBe(hex("c"));
});

test("a broadcast reply makes its conversation unread, as well as its thread", async () => {
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.observe({ ...message, rootId: ROOT, broadcast: true });
  expect(row(store, `thread:${ROOT}`)?.unread).toBe(true);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
});

test("a plain reply leaves its conversation alone", async () => {
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.observe({ ...message, rootId: ROOT });
  expect(row(store, `thread:${ROOT}`)?.unread).toBe(true);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
});

test("an agents-only top-level message leaves its conversation alone", async () => {
  const { store } = loaded([conversationRow(CHANNEL, { unread: false })]);
  await store.sync();
  store.observe({ ...message, agents: true });
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
});

test("clear forgets the list, drops a read in flight, and the next read is page one", async () => {
  const { relay, store, storage } = loaded();
  await store.sync();
  // A `since` read from before the access change is still on its way.
  relay.read({ rows: [conversationRow(DM, { kind: "dm" })], marker: "101.0" });
  const inFlight = store.sync();
  store.clear();
  expect(store.snapshot().rows.size).toBe(0);
  expect(storage.value).toBeUndefined();
  await inFlight;
  expect(store.snapshot().rows.size).toBe(0);
  expect(storage.value).toBeUndefined();
  relay.read(firstPage([conversationRow(OTHER)], { marker: "200.0" }));
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
    "/me/activity?since=100.5",
    "/me/activity?limit=500",
  ]);
  expect([...store.snapshot().rows.values()].map((r) => r.channelId)).toEqual([
    OTHER,
  ]);
  expect(storage.value).toMatchObject({ marker: "200.0" });
});

test("a corrupt saved list starts empty and reads page one", async () => {
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL)]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage({
      v: 2,
      marker: "1.0",
      rows: [{ kind: "channel" }],
    }),
  });
  expect(store.snapshot().status).toBe("empty");
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
  ]);
});

test("a rule change keeps saved activity until a full refresh succeeds", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  const saved = {
    v: 1,
    marker: "100.5",
    rows: [conversationRow(CHANNEL)],
    totals: totals({ channel: 1 }),
  };
  const storage = memoryStorage(saved);
  const store = createTestStore({ host: relay.host, storage });
  expect(store.snapshot().rows.size).toBe(1);
  expect(store.isRefreshed).toBe(false);

  relay.read({}, { status: 429, headers: { "retry-after": "30" } });
  await store.sync();
  expect(store.snapshot().status).toBe("stale");
  expect(store.snapshot().totals).toEqual(saved.totals);
  expect(store.isRefreshed).toBe(false);
  expect(storage.value).toEqual(saved);

  relay.read(firstPage([], { marker: "101.0", totals: totals() }));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
    "/me/activity?limit=500",
  ]);
  expect(store.isRefreshed).toBe(true);
  expect(storage.value).toMatchObject({ v: 2, marker: "101.0", rows: [] });
});

test("a failed upgrade refresh keeps a known zero count stale", async () => {
  const relay = scriptedRelay();
  const storage = memoryStorage({
    v: 1,
    marker: "100.5",
    rows: [],
    totals: totals(),
  });
  const store = createTestStore({ host: relay.host, storage });
  await store.sync();
  expect(store.snapshot()).toMatchObject({ status: "stale", totals: totals() });
});

const stubStorage = (values: Map<string, string>) =>
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });

test("Clear cache and a partition erase forget the saved list", async () => {
  const values = new Map<string, string>();
  stubStorage(values);
  const origin = "wss://relay.example";
  const storage = browserActivityStorage(relayPartition(origin, ME));
  const save = () =>
    storage.save({
      v: 2,
      marker: "100.5",
      rows: [conversationRow(CHANNEL)],
      totals: totals({ channel: 1 }),
    });
  const only = (name: string) => (store: string, work: () => Promise<void>) =>
    store === name ? work() : Promise.resolve();
  save();
  expect(storage.load()).not.toBe(null);
  await purgeRelayCache(origin, ME, only("relay activity list"));
  expect(storage.load()).toBe(null);
  expect(values.size).toBe(0);
  // Signing out purges the cache stores too, this one among them.
  save();
  await purgeRelayPartition(origin, ME, only("relay activity list"));
  expect(values.size).toBe(0);
});

test("a full or blocked storage keeps the list in memory only", async () => {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("full");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
  });
  const storage = browserActivityStorage("partition");
  expect(storage.load()).toBeUndefined();
  expect(() => storage.save({ v: 1 })).not.toThrow();
  expect(() => storage.clear()).not.toThrow();
});

test("writes are held with optimistic rows until both carried and nipRsSettled open, then flush in order <=100 per request", async () => {
  const relay = scriptedRelay();
  relay.read(
    firstPage([conversationRow(CHANNEL), conversationRow(DM, { kind: "dm" })]),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  expect(store.writesOpen).toBe(false);

  // Queue 150 intents across two calls while held; send returns immediately without parking waiters.
  const firstBatch = Array.from({ length: 80 }, (_, index) =>
    through(CHANNEL, hex(index % 2 === 0 ? "a" : "b")),
  );
  const secondBatch = [
    ...Array.from({ length: 69 }, () => through(DM, hex("c"))),
    { type: "mark_unread" as const, target: { channelId: CHANNEL } },
  ];
  await store.send(firstBatch);
  await store.send(secondBatch);

  // Optimistic row state shows immediately while held.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);
  expect(store.heldCount).toBe(150);
  expect(relay.writes()).toEqual([]);

  // Opening only one gate still holds.
  store.setNipRsSettled(true);
  await Promise.resolve();
  expect(relay.writes()).toEqual([]);
  expect(store.heldCount).toBe(150);

  // Opening the second gate flushes in order, <=100 per request.
  relay.write(applied(100));
  relay.write(applied(50));
  relay.read({ rows: [], totals: null, marker: "101.0" });
  store.setCarried(true);
  await store.whenFlushed();

  expect(store.heldCount).toBe(0);
  expect(
    relay
      .writes()
      .map(
        (request) => (request.body as { intents: unknown[] }).intents.length,
      ),
  ).toEqual([100, 50]);
  const lastIntent = (
    relay.writes()[1]?.body as { intents: { type: string }[] } | undefined
  )?.intents.at(-1);
  expect(lastIntent?.type).toBe("mark_unread");
  store.dispose();
});

test("held queue caps at 1,000 intents, dropping the oldest and their optimistic overlay", async () => {
  const { relay, store } = loaded(
    [conversationRow(CHANNEL), conversationRow(DM, { kind: "dm" })],
    {
      carried: false,
      nipRsSettled: false,
    },
  );
  await store.sync();
  // First mark DM read, then queue 1,050 marks on CHANNEL so the DM mark is evicted.
  await store.send([through(DM)]);
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);

  const total = MAX_HELD_INTENTS + 49;
  for (let index = 0; index < total; index++) {
    await store.send([through(CHANNEL, index.toString(16).padStart(64, "0"))]);
  }
  expect(store.heldCount).toBe(MAX_HELD_INTENTS);
  expect(store.healthSnapshot().writes.dropped).toBe(50);
  // Evicted DM mark no longer overrides the confirmed unread DM row.
  expect(row(store, `dm:${DM}`)?.unread).toBe(true);

  for (let batch = 0; batch < MAX_HELD_INTENTS / 100; batch++)
    relay.write(applied(100));
  relay.read({ rows: [], totals: null, marker: "101.0" });
  store.setNipRsSettled(true);
  store.setCarried(true);
  await store.whenFlushed();

  const sentIds = relay
    .writes()
    .flatMap((request) =>
      (request.body as { intents: { message_id: string }[] }).intents.map(
        (intent) => intent.message_id,
      ),
    );
  expect(sentIds).toHaveLength(MAX_HELD_INTENTS);
  // First 49 CHANNEL intents (+ 1 DM intent = 50 total) were dropped; remaining 1,000 arrived in order.
  expect(sentIds[0]).toBe((49).toString(16).padStart(64, "0"));
  expect(sentIds.at(-1)).toBe((total - 1).toString(16).padStart(64, "0"));
  store.dispose();
});

test("a newer live message overrides a held mark_through in snapshot and during flush", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)], {
    carried: false,
    nipRsSettled: false,
  });
  await store.sync();
  await store.send([through(CHANNEL, hex("a"))]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);

  // A newer live message arrives while the mark is still held: row must show unread again.
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);

  // When gates open, the stale held mark still sends to the relay, but must not flip the newer row back to read mid-flush.
  const held = holdWrites(relay);
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "101.0" });
  store.setNipRsSettled(true);
  store.setCarried(true);
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  held.release();
  await store.whenFlushed();
  expect(relay.writes()).toHaveLength(1);
});

test("a held mark still covers its row when your own message from elsewhere follows", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)], {
    carried: false,
    nipRsSettled: false,
  });
  await store.sync();
  await store.send([through(CHANNEL, hex("a"))]);
  // The relay has not seen the mark, so it still answers unread.
  const mine = { ...message, id: hex("e"), pubkey: ME, own: true };
  relay.read({
    rows: [conversationRow(CHANNEL, { preview: mine.id, author: ME })],
    totals: totals({ channel: 1 }),
    marker: "100.6",
  });
  store.observe(mine);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  await store.whenRead();
  expect(relay.reads()).toHaveLength(2);
  expect(store.snapshot().status).toBe("ready");
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  // Someone else's message is new to read.
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
});

/** A relay that lists CHANNEL unread until a mark lands, and answers marks
 * only when released. Its preview is `latest`. */
function slowRelay() {
  const relay = {
    latest: hex("a"),
    marked: false,
    reads: [] as number[],
    release: () => {},
    host: {
      async request(_path: string, body?: unknown) {
        if (body !== undefined) {
          await new Promise<void>((go) => {
            relay.release = go;
          });
          relay.marked = true;
        } else relay.reads.push(Date.now());
        const rows = [
          conversationRow(CHANNEL, {
            unread: !relay.marked,
            preview: relay.latest,
          }),
        ];
        return Response.json(
          body === undefined
            ? { ...firstPage(rows), next: null }
            : applied(1, rows),
        );
      },
    },
  };
  return relay;
}

test.each(["before", "after"])(
  "a channel just read stays read while its mark is slow, when your own message from elsewhere arrives %s the mark",
  async (when) => {
    vi.useFakeTimers();
    const relay = slowRelay();
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: 1_000,
    });
    await store.sync();
    const arrive = () => {
      relay.latest = hex("e");
      store.observe({ ...message, id: hex("e"), pubkey: ME, own: true });
    };
    if (when === "before") {
      arrive();
      await vi.advanceTimersByTimeAsync(500);
    }
    void store.send([through(CHANNEL, relay.latest)]);
    const shown: (boolean | undefined)[] = [];
    store.subscribe(() => {
      shown.push(row(store, `channel:${CHANNEL}`)?.unread);
    });
    if (when === "after") {
      await vi.advanceTimersByTimeAsync(100);
      arrive();
    }
    // The mark outlasts the check's delay.
    await vi.advanceTimersByTimeAsync(2_500);
    relay.release();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(relay.marked).toBe(true);
    expect(new Set(shown)).toEqual(new Set([false]));
  },
);

test("a stream of your own messages from elsewhere never puts off asking the relay, and the last is asked about in time", async () => {
  vi.useFakeTimers();
  const relay = slowRelay();
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
    postWriteSyncDebounceMs: 1_000,
  });
  await store.sync();
  const started = Date.now();
  let last = 0;
  for (let n = 0; n < 10; n++) {
    last = Date.now();
    const id = n.toString(16).repeat(64);
    store.observe({ ...message, id, pubkey: ME, own: true });
    await vi.advanceTimersByTimeAsync(600);
  }
  const during = relay.reads.filter((at) => at > started && at < last);
  expect(during.length).toBeGreaterThanOrEqual(3);
  await vi.advanceTimersByTimeAsync(5_000);
  // The relay writes the read position a moment after the message, so the
  // answer that counts comes a full delay after it.
  expect(relay.reads.at(-1)).toBeGreaterThanOrEqual(last + 1_000);
  expect(relay.reads.at(-1)).toBeLessThanOrEqual(last + 2_000);
});

test("short bursts of your own messages from elsewhere coalesce into one read, and a completed mark clears any pending check", async () => {
  vi.useFakeTimers();
  // Two posts close together coalesce into a single delayed read.
  const burstRelay = slowRelay();
  const burstStore = createTestStore({
    host: burstRelay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
    postWriteSyncDebounceMs: 1_000,
  });
  await burstStore.sync();
  const t0 = Date.now();
  burstStore.observe({ ...message, id: hex("1"), pubkey: ME, own: true });
  await vi.advanceTimersByTimeAsync(200);
  burstStore.observe({ ...message, id: hex("2"), pubkey: ME, own: true });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(burstRelay.reads).toHaveLength(2);
  expect(burstRelay.reads[1]).toBe(t0 + 1_200);

  // A completed mark restarts the full delay and supersedes an earlier pending check.
  const markRelay = slowRelay();
  const markStore = createTestStore({
    host: markRelay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
    postWriteSyncDebounceMs: 1_000,
  });
  await markStore.sync();
  const m0 = Date.now();
  markStore.observe({ ...message, id: hex("1"), pubkey: ME, own: true });
  await vi.advanceTimersByTimeAsync(200);
  markStore.observe({ ...message, id: hex("2"), pubkey: ME, own: true });
  await vi.advanceTimersByTimeAsync(100);
  const sending = markStore.send([through(CHANNEL, hex("2"))]);
  await Promise.resolve();
  markRelay.release();
  await sending;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(markRelay.reads).toHaveLength(2);
  expect(markRelay.reads[1]).toBe(m0 + 1_300);
});

test("a jittered deletion check coalesces with an earlier mark, yields to an earlier own-message deadline, and retires on syncNow once settled", async () => {
  vi.useFakeTimers();

  // 1. Mark read at t=0, delete a preview at t=100 ms with 1.9 s jitter:
  // capped by the mark's max wait (1.5 s) and settles in one read, not three.
  {
    const relay = slowRelay();
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: POST_WRITE_SYNC_DEBOUNCE_MS,
      random: () => 0.95,
    });
    await store.sync();
    const t0 = Date.now();
    const sending = store.send([through(CHANNEL, hex("a"))]);
    await Promise.resolve();
    relay.release();
    await sending;
    await vi.advanceTimersByTimeAsync(100);
    store.observeDeletions(new Set([hex("a")]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(relay.reads).toHaveLength(2);
    expect(relay.reads[1]).toBe(t0 + 1_500);
  }

  // 2. A jittered deletion check yields to an earlier own-message deadline.
  {
    const relay = slowRelay();
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: POST_WRITE_SYNC_DEBOUNCE_MS,
      random: () => 0.95,
    });
    await store.sync();
    const t0 = Date.now();
    store.observeDeletions(new Set([hex("a")]));
    await vi.advanceTimersByTimeAsync(100);
    store.observe({ ...message, id: hex("1"), pubkey: ME, own: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(relay.reads).toHaveLength(2);
    expect(relay.reads[1]).toBe(t0 + 1_100);
  }

  // 3. syncNow() after the deletion's settle window retires the jittered timer.
  {
    const relay = slowRelay();
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: POST_WRITE_SYNC_DEBOUNCE_MS,
      random: () => 0.95,
    });
    await store.sync();
    const t0 = Date.now();
    store.observeDeletions(new Set([hex("a")]));
    await vi.advanceTimersByTimeAsync(1_200);
    await store.syncNow();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(relay.reads).toHaveLength(2);
    expect(relay.reads[1]).toBe(t0 + 1_200);
  }
});

/** Holds every read after this call until `release`. */
function holdReads(relay: ReturnType<typeof scriptedRelay>) {
  const request = relay.host.request;
  const held: (() => void)[] = [];
  const arrivals: (() => void)[] = [];
  relay.host.request = async (path, body, signal) => {
    if (body === undefined)
      await new Promise<void>((go) => {
        held.push(go);
        for (const arrived of arrivals.splice(0)) arrived();
      });
    return request(path, body, signal);
  };
  return {
    arrived: () =>
      held.length > 0
        ? Promise.resolve()
        : new Promise<void>((arrived) => arrivals.push(arrived)),
    release: () => {
      for (const go of held.splice(0)) go();
    },
  };
}

test("an older since response keeps a message that arrived during the read, and a later mark on it", async () => {
  const older = {
    rows: [conversationRow(CHANNEL, { unread: false })],
    totals: totals(),
    marker: "100.6",
  };
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  const gate = holdReads(relay);
  relay.read(older);
  const synced = store.sync();
  await gate.arrived();
  store.observe({ ...message, id: hex("f") });
  gate.release();
  await synced;
  expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
    unread: true,
    preview: { id: hex("f") },
  });
  expect(store.snapshot().totals?.channel).toBe(1);
  expect(relay.reads()).toHaveLength(2);

  relay.read(older);
  void store.sync();
  await gate.arrived();
  store.observe({ ...message, id: hex("9") });
  relay.write(applied(1));
  await store.send([through(CHANNEL, hex("9"))]);
  gate.release();
  // The read that follows the mark: the older response has been applied.
  await gate.arrived();
  expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
    unread: false,
    preview: { id: hex("9") },
  });
  expect(store.snapshot().totals?.channel).toBe(0);
});

test("a mark during a read counts from the row's state before it", async () => {
  // The answer omits the row, but its totals still count it as unread.
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  const gate = holdReads(relay);
  relay.read({ rows: [], totals: totals({ channel: 1 }), marker: "100.6" });
  void store.sync();
  await gate.arrived();
  relay.write(applied(1));
  await store.send([through(CHANNEL)]);
  store.observe({ ...message, id: hex("f") });
  gate.release();
  await gate.arrived();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);
});

test("a read answered before a mark does not undo it, and the next one asks from before both", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  const gate = holdReads(relay);
  relay.read({
    rows: [conversationRow(CHANNEL)],
    totals: totals({ channel: 1 }),
    marker: "100.6",
  });
  void store.sync();
  await gate.arrived();
  relay.write(applied(1));
  await store.send([through(CHANNEL)]);
  gate.release();
  await gate.arrived();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
  // The answer may instead have been newer than the mark.
  relay.read({ rows: [], totals: null, marker: "100.7" });
  gate.release();
  await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(2));
  const [, first, second] = relay.reads().map(({ path }) => path);
  expect(second).toBe(first);
});

test("a list read from page one replaces a mark made meanwhile, and the next read settles it", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  relay.read({ rows: [], reset: true, marker: null });
  const gate = holdReads(relay);
  void store.sync();
  await gate.arrived();
  gate.release();
  relay.read(firstPage([conversationRow(CHANNEL)], { marker: "300.0" }));
  await gate.arrived();
  relay.write(applied(1));
  await store.send([through(CHANNEL)]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  gate.release();
  await gate.arrived();
  // Another device may have marked it unread after this mark.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: false })],
    totals: totals(),
    marker: "300.1",
  });
  gate.release();
  await vi.waitFor(() =>
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false),
  );
  expect(relay.reads().at(-1)?.path).toContain("since=300.0");
});

test("a held since response preserves newer live updates and reconciles totals", async () => {
  const mine = { ...message, id: hex("e"), pubkey: ME, own: true };
  const otherChannel = "22222222-2222-2222-2222-222222222222";

  // 1. A reply arrives in the same channel while the since read is in flight.
  {
    const { relay, store } = loaded([conversationRow(CHANNEL)]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
      ],
      totals: totals(),
      marker: "100.6",
    });
    store.observe(mine);
    await gate.arrived();
    store.observe({ ...message, id: hex("f") });
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: true,
      preview: { id: hex("f") },
    });
    expect(store.snapshot().totals?.channel).toBe(1);
  }

  // 2. A desktop send arrives in the same channel while the since read is in flight.
  {
    const { relay, store } = loaded([conversationRow(CHANNEL)]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: true,
          preview: mine.id,
          author: ME,
        }),
      ],
      totals: totals({ channel: 1 }),
      marker: "100.6",
    });
    store.observe(mine);
    await gate.arrived();
    store.observe({
      ...message,
      id: hex("f"),
      pubkey: ME,
      own: true,
      sentHere: true,
    });
    relay.read({ rows: [], totals: null, marker: "100.7" });
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: false,
      preview: { id: hex("f") },
    });
    expect(store.snapshot().totals?.channel).toBe(0);
    gate.release();
    await store.whenRead();
  }

  // 3. A live message arrives in another channel omitted from the held response.
  {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: true }),
      conversationRow(otherChannel, { unread: false }),
    ]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
      ],
      totals: totals(),
      marker: "100.6",
    });
    store.observe(mine);
    await gate.arrived();
    store.observe({ ...message, channelId: otherChannel, id: hex("f") });
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
    expect(row(store, `channel:${otherChannel}`)).toMatchObject({
      unread: true,
      preview: { id: hex("f") },
    });
    expect(store.snapshot().totals?.channel).toBe(1);
  }

  // 4. When the held response already includes the live message, the relay's state wins.
  {
    const { relay, store } = loaded([conversationRow(CHANNEL)]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: hex("f"),
          author: OTHER,
        }),
      ],
      totals: totals(),
      marker: "100.6",
    });
    store.observe(mine);
    await gate.arrived();
    store.observe({ ...message, id: hex("f") });
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: false,
      preview: { id: hex("f") },
    });
    expect(store.snapshot().totals?.channel).toBe(0);
  }

  // 4b. A live message then its deletion arrive during a held since read whose
  // response already reflects the deletion: it must not put the deleted message
  // back as unread, and still reconciles in case an earlier live message survived.
  {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
    ]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [conversationRow(CHANNEL, { unread: false, preview: hex("a") })],
      totals: totals(),
      marker: "100.6",
    });
    relay.read({ rows: [], totals: null, marker: "100.7" });
    void store.sync();
    await gate.arrived();
    store.observe({ ...message, id: hex("f") });
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
    store.observeDeletions(new Set([hex("f")]));
    gate.release();
    await gate.arrived();
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: false,
      preview: { id: hex("a") },
    });
    expect(store.snapshot().totals?.channel).toBe(0);
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(2));
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: false,
      preview: { id: hex("a") },
    });
    expect(store.snapshot().totals?.channel).toBe(0);
  }

  // 4c. Two live messages arrive during a held since read (whose response
  // predates both) and the second is deleted: discarding the live override
  // triggers a follow-up check that restores the surviving first message.
  {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
    ]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [conversationRow(CHANNEL, { unread: false, preview: hex("a") })],
      totals: totals(),
      marker: "100.6",
    });
    relay.read({
      rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
      totals: totals({ channel: 1 }),
      marker: "100.7",
    });
    void store.sync();
    await gate.arrived();
    store.observe({ ...message, id: hex("b") });
    store.observe({ ...message, id: hex("c") });
    store.observeDeletions(new Set([hex("c")]));
    gate.release();
    await gate.arrived();
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(2));
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: true,
      preview: { id: hex("b") },
    });
    expect(store.snapshot().totals?.channel).toBe(1);
  }

  // 4d. A live deletion arrives during a held since read that predates the
  // deletion: the store schedules a follow-up check and clears the row.
  {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: true, preview: hex("a") }),
    ]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [conversationRow(CHANNEL, { unread: true, preview: hex("a") })],
      totals: totals({ channel: 1 }),
      marker: "100.6",
    });
    relay.read({
      rows: [conversationRow(CHANNEL, { unread: false, preview: hex("0") })],
      totals: totals(),
      marker: "100.7",
    });
    void store.sync();
    await gate.arrived();
    store.observeDeletions(new Set([hex("a")]));
    gate.release();
    await gate.arrived();
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(2));
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: false,
      preview: { id: hex("0") },
    });
    expect(store.snapshot().totals?.channel).toBe(0);
  }

  // 4e. A second sentHere message arrives while the first send's check is in
  // flight: overriding the relay's unread row schedules a follow-up check so a
  // manual unread is still restored.
  {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: true, preview: hex("a") }),
    ]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: true,
          preview: hex("1"),
          author: ME,
        }),
      ],
      totals: totals({ channel: 1 }),
      marker: "100.6",
    });
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: true,
          preview: hex("2"),
          author: ME,
        }),
      ],
      totals: totals({ channel: 1 }),
      marker: "100.7",
    });
    store.observe({
      ...message,
      id: hex("1"),
      pubkey: ME,
      own: true,
      sentHere: true,
    });
    await gate.arrived();
    store.observe({
      ...message,
      id: hex("2"),
      pubkey: ME,
      own: true,
      sentHere: true,
    });
    gate.release();
    await gate.arrived();
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(2));
    expect(row(store, `channel:${CHANNEL}`)).toMatchObject({
      unread: true,
      preview: { id: hex("2") },
    });
    expect(store.snapshot().totals?.channel).toBe(1);
  }

  // 4f. A non-preview mention deletion during an in-flight read schedules a
  // follow-up check if the completing read still reports totals.mention > 0;
  // a known non-mention deletion does not.
  {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: true, preview: hex("b") }),
    ]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
      totals: totals({ channel: 1, mention: 1 }),
      marker: "100.6",
    });
    void store.sync();
    await gate.arrived();
    store.observeDeletions(new Set([hex("9")]), false);
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    await Promise.resolve();
    expect(relay.reads()).toHaveLength(2);
    expect(store.snapshot().totals?.mention).toBe(1);

    // Now delete a possible mention while a stale read returning mention: 1 is
    // in flight; the follow-up check drops totals.mention to 0.
    relay.read({
      rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
      totals: totals({ channel: 1, mention: 1 }),
      marker: "100.7",
    });
    relay.read({
      rows: [],
      totals: totals({ channel: 1, mention: 0 }),
      marker: "100.8",
    });
    void store.sync();
    await gate.arrived();
    store.observeDeletions(new Set([hex("a")]), true);
    gate.release();
    await gate.arrived();
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(3));
    expect(store.snapshot().totals?.mention).toBe(0);

    // If a mention deletion arrives while a read is in flight and that read
    // fails, the backoff retry still falls back to limit=1 when since returns
    // totals: null.
    vi.useFakeTimers();
    try {
      const retryRelay = scriptedRelay();
      const retryStore = createTestStore({
        host: retryRelay.host,
        storage: memoryStorage({
          v: 2,
          marker: "100.5",
          rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
          totals: totals({ channel: 1, mention: 1 }),
        }),
      });
      const retryGate = holdReads(retryRelay);
      retryRelay.read({ error: {} }, { status: 500 });
      retryRelay.read({ rows: [], totals: null, marker: "100.6" });
      retryRelay.read({
        rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
        totals: totals({ channel: 1, mention: 0 }),
        marker: "999.9",
      });
      void retryStore.sync();
      await retryGate.arrived();
      retryStore.observeDeletions(new Set([hex("a")]), true);
      retryGate.release();
      // Backoff retry runs since=100.5 (totals: null) then limit=1.
      await vi.advanceTimersByTimeAsync(10_000);
      await retryGate.arrived();
      retryGate.release();
      await retryGate.arrived();
      retryGate.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(retryStore.snapshot().totals?.mention).toBe(0);
      expect(retryRelay.reads().map((r) => r.path)).toEqual([
        "/me/activity?since=100.5",
        "/me/activity?since=100.5",
        "/me/activity?limit=1",
      ]);

      // If another refresh (e.g. focus) is already queued while a quiet
      // mention-deletion `since` is in flight, carry the count check to that
      // queued pass instead of delaying it behind `limit=1`.
      const queuedRelay = scriptedRelay();
      const queuedStore = createTestStore({
        host: queuedRelay.host,
        storage: memoryStorage({
          v: 2,
          marker: "100.5",
          rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
          totals: totals({ channel: 1, mention: 1 }),
        }),
      });
      const queuedGate = holdReads(queuedRelay);
      queuedRelay.read({ rows: [], totals: null, marker: "100.6" });
      queuedRelay.read({
        rows: [conversationRow(CHANNEL, { unread: false, preview: hex("b") })],
        totals: totals({ channel: 0, mention: 0 }),
        marker: "100.7",
      });
      queuedStore.observeDeletions(new Set([hex("a")]), true);
      await vi.advanceTimersByTimeAsync(10_000);
      await queuedGate.arrived();
      const focusSync = queuedStore.sync();
      queuedGate.release();
      await queuedGate.arrived();
      queuedGate.release();
      await focusSync;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(queuedRelay.reads().map((r) => r.path)).toEqual([
        "/me/activity?since=100.5",
        "/me/activity?since=100.6",
      ]);
      expect(queuedStore.snapshot().totals).toEqual(totals());

      // With three unread mentions (A, B, C), deleting B while A's quiet
      // `since` is in flight is covered by the upcoming `limit=1` recount (no
      // redundant second delta/recount), while deleting C after `limit=1`
      // starts still triggers a follow-up check.
      const multiRelay = scriptedRelay();
      const multiStore = createTestStore({
        host: multiRelay.host,
        storage: memoryStorage({
          v: 2,
          marker: "100.5",
          rows: [conversationRow(CHANNEL, { unread: true, preview: hex("d") })],
          totals: totals({ channel: 1, mention: 3 }),
        }),
      });
      const multiGate = holdReads(multiRelay);
      multiRelay.read({ rows: [], totals: null, marker: "100.6" });
      multiRelay.read({
        rows: [conversationRow(CHANNEL, { unread: true, preview: hex("d") })],
        totals: totals({ channel: 1, mention: 1 }),
        marker: "999.9",
      });
      multiStore.observeDeletions(new Set([hex("a")]), true);
      await vi.advanceTimersByTimeAsync(10_000);
      await multiGate.arrived();
      multiStore.observeDeletions(new Set([hex("b")]), true);
      multiGate.release();
      await multiGate.arrived();
      multiGate.release();
      await vi.advanceTimersByTimeAsync(10_000);
      // A read held at the gate is not in `reads()` yet.
      multiGate.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(multiRelay.reads().map((r) => r.path)).toEqual([
        "/me/activity?since=100.5",
        "/me/activity?limit=1",
      ]);
      expect(multiStore.snapshot().totals?.mention).toBe(1);

      // Deleting C while `limit=1` is already in flight DOES schedule a
      // follow-up check once `limit=1` finishes with stale `mention: 1`.
      multiRelay.read({ rows: [], totals: null, marker: "100.7" });
      multiRelay.read({
        rows: [conversationRow(CHANNEL, { unread: true, preview: hex("d") })],
        totals: totals({ channel: 1, mention: 1 }),
        marker: "999.9",
      });
      multiRelay.read({ rows: [], totals: null, marker: "100.8" });
      multiRelay.read({
        rows: [conversationRow(CHANNEL, { unread: true, preview: hex("d") })],
        totals: totals({ channel: 1, mention: 0 }),
        marker: "999.9",
      });
      multiStore.observeDeletions(new Set([hex("9")]), true);
      await vi.advanceTimersByTimeAsync(10_000);
      await multiGate.arrived();
      multiGate.release();
      await multiGate.arrived();
      multiStore.observeDeletions(new Set([hex("c")]), true);
      multiGate.release();
      await vi.advanceTimersByTimeAsync(10_000);
      await multiGate.arrived();
      multiGate.release();
      await multiGate.arrived();
      multiGate.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(multiStore.snapshot().totals?.mention).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }

  // 5. A write starting during a held own-message check drops that stale check
  // reply and keeps the old marker for the post-write refresh (whether the
  // dropped page omitted the row or still reported it unread).
  for (const rowPresent of [false, true]) {
    vi.useFakeTimers();
    const relay = scriptedRelay();
    const storage = memoryStorage();
    relay.read(
      firstPage(
        [
          conversationRow(CHANNEL, { unread: true }),
          conversationRow(otherChannel, { unread: false }),
        ],
        { totals: totals({ channel: 1 }) },
      ),
    );
    const store = createTestStore({
      host: relay.host,
      storage,
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: 1_000,
    });
    await store.sync();
    const gate = holdReads(relay);
    // Stale check reply (dropped once the write starts).
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
        ...(rowPresent
          ? [conversationRow(otherChannel, { unread: true, preview: hex("f") })]
          : []),
      ],
      totals: totals(rowPresent ? { channel: 1 } : {}),
      marker: "100.6",
    });
    // Post-write refresh reading from the preserved old marker 100.5.
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
        conversationRow(otherChannel, { unread: false, preview: hex("f") }),
      ],
      totals: totals(),
      marker: "100.7",
    });
    relay.write(applied(1));
    store.observe(mine);
    await vi.advanceTimersByTimeAsync(1_000);
    await gate.arrived();
    store.observe({ ...message, channelId: otherChannel, id: hex("f") });
    await store.send([through(otherChannel, hex("f"))]);
    expect(row(store, `channel:${otherChannel}`)?.unread).toBe(false);
    // Release the stale check: dropped, marker stays 100.5, row/totals/storage stay read.
    gate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.sinceReadCompleted).toBe(0);
    expect(row(store, `channel:${otherChannel}`)).toMatchObject({
      unread: false,
      preview: { id: hex("f") },
    });
    expect(
      (
        storage.value as {
          marker: string;
          rows: { id: string; unread: boolean }[];
        }
      ).marker,
    ).toBe("100.5");
    // Post-write refresh fires from the old marker 100.5 and settles both rows.
    await vi.advanceTimersByTimeAsync(1_000);
    await gate.arrived();
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(2));
    expect(relay.reads().at(-1)?.path).toBe("/me/activity?since=100.5");
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
    expect(row(store, `channel:${otherChannel}`)?.unread).toBe(false);
    expect(store.snapshot().totals?.channel).toBe(0);
    expect(
      (storage.value as { rows: { id: string; unread: boolean }[] }).rows.find(
        (r) => r.id === otherChannel,
      )?.unread,
    ).toBe(false);
    vi.useRealTimers();
  }

  // 6. A newer live reply with an earlier sender timestamp is kept over a missed
  // preview returned by the held since response (event identity, not createdAt).
  {
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: true }),
      conversationRow(otherChannel, { unread: false }),
    ]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
        conversationRow(otherChannel, {
          unread: false,
          preview: hex("9"),
          createdAt: 1796743500,
        }),
      ],
      totals: totals(),
      marker: "100.6",
    });
    store.observe(mine);
    await gate.arrived();
    store.observe({
      ...message,
      channelId: otherChannel,
      id: hex("f"),
      createdAt: 1796742000,
    });
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    expect(row(store, `channel:${otherChannel}`)).toMatchObject({
      unread: true,
      preview: { id: hex("f") },
    });
    expect(store.snapshot().totals?.channel).toBe(1);
  }

  // 7. At LIST_MAX_ROWS, trimming runs after merging live updates so a row made
  // unread during a held own-message check cannot be evicted before merge.
  {
    const relay = scriptedRelay();
    for (let page = 0; page < 10; page++) {
      const rows = Array.from({ length: 500 }, (_, i) => {
        const idx = page * 500 + i;
        return {
          ...conversationRow(`ch-${idx}`, { unread: idx === 4999 }),
          at: 1000 + idx,
        };
      });
      relay.read({
        rows,
        totals: totals({ channel: 1 }),
        next: page < 9 ? `cursor-${page}` : null,
        marker: page === 0 ? "100.5" : null,
      });
    }
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
    });
    await store.sync();
    expect(store.snapshot().rows.size).toBe(LIST_MAX_ROWS);

    const gate = holdReads(relay);
    relay.read({
      rows: [
        {
          ...conversationRow("ch-4999", {
            unread: false,
            preview: mine.id,
            author: ME,
          }),
          at: 8999,
        },
        {
          ...conversationRow("ch-new", { unread: false }),
          at: 9000,
        },
      ],
      totals: totals(),
      marker: "100.6",
    });
    store.observe({ ...mine, channelId: "ch-4999" });
    await gate.arrived();
    // ch-0 was the oldest read row; a live message makes it unread before the
    // page arrives with ch-new.
    store.observe({ ...message, channelId: "ch-0", id: hex("f") });
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    expect(store.snapshot().rows.size).toBe(LIST_MAX_ROWS);
    expect(row(store, "channel:ch-0")).toMatchObject({
      unread: true,
      preview: { id: hex("f") },
    });
    expect(store.snapshot().rows.has("channel:ch-1")).toBe(false);
    expect(store.snapshot().rows.has("channel:ch-new")).toBe(true);
    expect(store.snapshot().totals?.channel).toBe(1);
  }

  // 8. Removals and mutes from the held since response win over live messages
  // observed while it was in flight.
  {
    const removedChannel = "33333333-3333-3333-3333-333333333333";
    const { relay, store } = loaded([
      conversationRow(CHANNEL, { unread: true }),
      conversationRow(otherChannel, { unread: false }),
      conversationRow(removedChannel, { unread: false }),
    ]);
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
        conversationRow(otherChannel, { unread: false, muted: true }),
      ],
      removed: [{ kind: "channel", id: removedChannel }],
      totals: totals(),
      marker: "100.6",
    });
    store.observe(mine);
    await gate.arrived();
    store.observe({ ...message, channelId: otherChannel, id: hex("f") });
    store.observe({ ...message, channelId: removedChannel, id: hex("9") });
    gate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(1));
    expect(row(store, `channel:${otherChannel}`)).toMatchObject({
      muted: true,
      unread: false,
      preview: { id: hex("f") },
    });
    expect(store.snapshot().rows.has(`channel:${removedChannel}`)).toBe(false);
    expect(store.snapshot().totals?.channel).toBe(0);
  }

  // 9. An ordinary focus refresh does not replay live messages over a
  // confirmed mark when the response omits that conversation.
  {
    const relay = scriptedRelay();
    relay.read(
      firstPage([
        conversationRow(CHANNEL, { unread: true }),
        conversationRow(otherChannel, { unread: false }),
      ]),
    );
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: 1_000,
    });
    await store.sync();
    const gate = holdReads(relay);
    relay.read({
      rows: [conversationRow(CHANNEL, { unread: false })],
      totals: totals(),
      marker: "100.6",
    });
    relay.write(applied(1));
    const focusSync = store.sync();
    await gate.arrived();
    store.observe({ ...message, channelId: otherChannel, id: hex("f") });
    await store.send([through(otherChannel, hex("f"))]);
    expect(row(store, `channel:${otherChannel}`)?.unread).toBe(false);
    gate.release();
    await focusSync;
    expect(row(store, `channel:${otherChannel}`)?.unread).toBe(false);
    expect(store.snapshot().totals?.channel).toBe(0);
  }
});

test("a mute while a check is queued lets its refresh cover both, and a failed write leaves the check due", async () => {
  vi.useFakeTimers();
  const mine = { ...message, id: hex("e"), pubkey: ME, own: true };
  const otherChannel = "22222222-2222-2222-2222-222222222222";
  const muteOther = {
    type: "set_state" as const,
    target: { channelId: otherChannel },
    state: "muted" as const,
  };

  // 1. Successful mute while a check is queued: mute refresh covers both (1 GET).
  {
    const relay = scriptedRelay();
    relay.read(
      firstPage([
        conversationRow(CHANNEL, { unread: true }),
        conversationRow(otherChannel, { unread: false }),
      ]),
    );
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: 1_000,
    });
    await store.sync();
    const writeGate = holdWrites(relay);
    relay.write(applied(1));
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
        conversationRow(otherChannel, { unread: false, muted: true }),
      ],
      totals: totals(),
      marker: "100.6",
    });
    store.observe(mine);
    await vi.advanceTimersByTimeAsync(200);
    const muting = store.carry([muteOther]);
    await writeGate.arrived();
    // Check timer fires while mute is still in flight: skipped.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(relay.reads()).toHaveLength(1);
    writeGate.release();
    await muting;
    // Mute's refresh runs once and cancels the queued check (no second fetch).
    await vi.advanceTimersByTimeAsync(5_000);
    expect(relay.reads()).toHaveLength(2);
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
    expect(row(store, `channel:${otherChannel}`)?.muted).toBe(true);

    // If a post from elsewhere arrives just before a mute finishes, keep the
    // check timer so the relay still gets its full settle window.
    relay.write(applied(1));
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: true,
          preview: hex("f"),
          author: ME,
        }),
      ],
      totals: totals({ channel: 1 }),
      marker: "100.7",
    });
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: hex("f"),
          author: ME,
        }),
      ],
      totals: totals(),
      marker: "100.8",
    });
    store.observe({ ...message, id: hex("c") });
    store.observe({ ...mine, id: hex("f") });
    await vi.advanceTimersByTimeAsync(100);
    const muting2 = store.carry([muteOther]);
    await writeGate.arrived();
    writeGate.release();
    await muting2;
    expect(relay.reads()).toHaveLength(3);
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(relay.reads()).toHaveLength(4);
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  }

  // 2. Failed write during a held check drops the stale reply and leaves the check due.
  {
    const relay = scriptedRelay();
    relay.read(
      firstPage([
        conversationRow(CHANNEL, { unread: true }),
        conversationRow(otherChannel, { unread: false }),
      ]),
    );
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: 1_000,
    });
    await store.sync();
    const readGate = holdReads(relay);
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: true,
          preview: mine.id,
          author: ME,
        }),
      ],
      totals: totals({ channel: 1 }),
      marker: "100.6",
    });
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
      ],
      totals: totals(),
      marker: "100.7",
    });
    relay.write({}, { status: 500 });
    store.observe(mine);
    await vi.advanceTimersByTimeAsync(1_000);
    await readGate.arrived();
    const failed = await store.carry([muteOther]);
    expect(failed.failed).toBe(true);
    // Release stale check: dropped because a write started during it; check stays due.
    readGate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.sinceReadCompleted).toBe(0);
    // Re-armed check fires from the preserved old marker 100.5.
    await vi.advanceTimersByTimeAsync(1_000);
    await readGate.arrived();
    readGate.release();
    await vi.waitFor(() => expect(store.sinceReadCompleted).toBe(2));
    expect(relay.reads().at(-1)?.path).toBe("/me/activity?since=100.5");
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  }

  // 3. A check queued behind an in-flight normal read is deferred if a mark
  // starts before that read finishes, so it never races the mark.
  {
    const relay = scriptedRelay();
    relay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
    const store = createTestStore({
      host: relay.host,
      storage: memoryStorage(),
      carried: true,
      nipRsSettled: true,
      postWriteSyncDebounceMs: 1_000,
    });
    await store.sync();
    const readGate = holdReads(relay);
    const writeGate = holdWrites(relay);
    relay.read({ rows: [], totals: null, marker: "100.6" });
    relay.write(applied(1));
    relay.read({
      rows: [
        conversationRow(CHANNEL, {
          unread: false,
          preview: mine.id,
          author: ME,
        }),
      ],
      totals: totals(),
      marker: "100.7",
    });
    const normalRead = store.sync();
    await readGate.arrived();
    // Queue the own-message check while the normal read is in flight.
    store.observe(mine);
    await vi.advanceTimersByTimeAsync(1_000);
    // Start a mark before the normal read completes.
    const marking = store.send([through(CHANNEL, mine.id)]);
    await writeGate.arrived();
    readGate.release();
    await normalRead;
    // Queued check must defer instead of dispatching while the mark is in flight.
    expect(relay.reads()).toHaveLength(2);
    writeGate.release();
    await marking;
    await vi.advanceTimersByTimeAsync(1_000);
    await readGate.arrived();
    readGate.release();
    await vi.waitFor(() => expect(relay.reads()).toHaveLength(3));
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  }
});

test("a since read returning a newer unread preview overrides a held mark_through", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)], {
    carried: false,
    nipRsSettled: false,
  });
  await store.sync();
  await store.send([through(CHANNEL, hex("a"))]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);

  relay.read({
    rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
    totals: totals({ channel: 1 }),
    marker: "101.0",
  });
  await store.sync();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);
});

test("a since read redelivering the same preview id with a different relay at keeps a held mark_through active", async () => {
  const relay = scriptedRelay();
  relay.read(
    firstPage([conversationRow(CHANNEL, { unread: false })], {
      totals: totals(),
    }),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  // Live message arrives (sets client clock `at` and preview hex("c")).
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);
  // Viewer reads it while writes are held.
  await store.send([through(CHANNEL, hex("c"))]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);

  // Next since read returns the same preview hex("c") unread with the relay's different `at`.
  relay.read({
    rows: [
      {
        ...conversationRow(CHANNEL, { unread: true, preview: hex("c") }),
        at: 1796742901,
      },
    ],
    totals: totals({ channel: 1 }),
    marker: "101.0",
  });
  await store.sync();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
});

test("held marks queued before the first read still apply once their rows load", async () => {
  const relay = scriptedRelay();
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  // Queue a manual mark_unread, a matching mark_through, and a stale mark_through before any row is loaded.
  const third = "33333333-3333-3333-3333-333333333333";
  await store.send([
    { type: "mark_unread", target: { channelId: CHANNEL } },
    through(DM, hex("a")),
    through(third, hex("a")),
  ]);
  expect(store.heldCount).toBe(3);

  relay.read(
    firstPage([
      conversationRow(CHANNEL, { unread: false }),
      conversationRow(DM, { kind: "dm", unread: true, preview: hex("a") }),
      conversationRow(third, { unread: true, preview: hex("b") }),
    ]),
  );
  await store.sync();

  // mark_unread stays overlaid even though the relay returned unread: false.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  // mark_through at hex("a") applies because the loaded row's preview matches.
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);
  // mark_through at hex("a") does not hide a newer loaded preview hex("b").
  expect(row(store, `channel:${third}`)?.unread).toBe(true);

  // A loaded row with preview: null that was marked read through M stays read
  // when a subsequent since read delivers M as its first preview, while a later N lights it.
  const noPreview = "44444444-4444-4444-4444-444444444444";
  relay.read({
    rows: [{ ...conversationRow(noPreview, { unread: false }), preview: null }],
    totals: totals({ channel: 2 }),
    marker: "100.6",
  });
  await store.sync();
  await store.send([through(noPreview, hex("d"))]);
  relay.read({
    rows: [conversationRow(noPreview, { unread: true, preview: hex("d") })],
    totals: totals({ channel: 3 }),
    marker: "100.7",
  });
  await store.sync();
  expect(row(store, `channel:${noPreview}`)?.unread).toBe(false);

  relay.read({
    rows: [conversationRow(noPreview, { unread: true, preview: hex("e") })],
    totals: totals({ channel: 3 }),
    marker: "100.8",
  });
  await store.sync();
  expect(row(store, `channel:${noPreview}`)?.unread).toBe(true);
});

test("a failed held-mark flush keeps only unknown and unsent batches for backoff retry without restoring stale rows", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  relay.read(
    firstPage([
      conversationRow(CHANNEL, { unread: true, preview: hex("a") }),
      conversationRow(DM, { kind: "dm", unread: true, preview: hex("b") }),
    ]),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    random: () => 0,
  });
  await store.sync();

  // Queue 101 held marks: batch 1 (100) marks CHANNEL read; batch 2 (1) marks DM read.
  const first100 = Array.from({ length: 100 }, () =>
    through(CHANNEL, hex("a")),
  );
  await store.send([...first100, through(DM, hex("b"))]);
  expect(store.heldCount).toBe(101);

  // Batch 1 succeeds and echoes CHANNEL read; batch 2 fails with 500.
  relay.write(
    applied(100, [
      conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
    ]),
  );
  relay.write({}, { status: 500 });
  store.setNipRsSettled(true);
  store.setCarried(true);
  await store.whenFlushed();

  // Only the 1 failed intent remains held; batch 1 is not replayed and CHANNEL stays read.
  expect(store.heldCount).toBe(1);
  expect(relay.writes()).toHaveLength(2);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);

  // Backoff retry sends only the 1 remaining DM intent and succeeds.
  relay.write(
    applied(1, [
      conversationRow(DM, { kind: "dm", unread: false, preview: hex("b") }),
    ]),
  );
  relay.read({ rows: [], totals: null, marker: "101.0" });
  await vi.advanceTimersByTimeAsync(2_000);
  await store.whenFlushed();

  expect(store.heldCount).toBe(0);
  expect(relay.writes()).toHaveLength(3);
  expect(
    (relay.writes()[2]?.body as { intents: unknown[] } | undefined)?.intents,
  ).toHaveLength(1);
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);
  store.dispose();
});

test("appending during an in-flight held flush at the 1,000 cap never drops unsent marks, and new marks honour Retry-After", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    random: () => 0,
  });
  await store.sync();

  // Fill to the 1,000-intent cap while held.
  const initial = Array.from({ length: MAX_HELD_INTENTS }, (_, i) =>
    through(CHANNEL, i.toString(16).padStart(64, "0")),
  );
  await store.send(initial);
  expect(store.heldCount).toBe(MAX_HELD_INTENTS);

  // Hold ONLY the first write batch (1..100) in flight and append mark #1001.
  const realRequest = relay.host.request;
  let releaseFirstWrite: (() => void) | undefined;
  let heldFirst = false;
  relay.host.request = async (path, body, signal) => {
    if (body !== undefined && !heldFirst) {
      heldFirst = true;
      await new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
    }
    return realRequest(path, body, signal);
  };
  relay.write(applied(100));
  for (let b = 1; b < MAX_HELD_INTENTS / 100; b++) relay.write(applied(100));
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  store.setNipRsSettled(true);
  store.setCarried(true);
  await vi.waitFor(() => expect(releaseFirstWrite).toBeDefined());

  const extraId = (MAX_HELD_INTENTS + 1).toString(16).padStart(64, "0");
  await store.send([through(CHANNEL, extraId)]);
  releaseFirstWrite?.();
  await store.whenFlushed();

  // Every intent from 100..999 plus the appended mark #1001 must have been sent (1,001 total, none lost).
  const sentIds = relay
    .writes()
    .flatMap((request) =>
      (request.body as { intents: { message_id: string }[] }).intents.map(
        (intent) => intent.message_id,
      ),
    );
  expect(sentIds).toHaveLength(MAX_HELD_INTENTS + 1);
  expect(sentIds[100]).toBe((100).toString(16).padStart(64, "0"));
  expect(sentIds.at(-1)).toBe(extraId);

  // Verify Retry-After: 60 on a held retry is NOT cancelled when a new mark arrives 1 s later.
  store.setCarried(false);
  await store.send([through(CHANNEL, hex("a"))]);
  const writesBeforeRetry = relay.writes().length;
  relay.write({}, { status: 429, headers: { "retry-after": "60" } });
  store.setCarried(true);
  await store.whenFlushed();
  expect(relay.writes()).toHaveLength(writesBeforeRetry + 1);

  await vi.advanceTimersByTimeAsync(1_000);
  await store.send([through(CHANNEL, hex("b"))]);
  await vi.advanceTimersByTimeAsync(58_000);
  // Still no retry before the 60 s Retry-After deadline.
  expect(relay.writes()).toHaveLength(writesBeforeRetry + 1);

  relay.write(applied(2));
  relay.read({ rows: [], totals: null, marker: "100.7" });
  await vi.advanceTimersByTimeAsync(1_000);
  await store.whenFlushed();
  expect(relay.writes()).toHaveLength(writesBeforeRetry + 2);
  store.dispose();
});

test("flushHeld does not retry an older unknown mark_through superseded by a later applied mark_unread, and clear resets flush state", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    random: () => 0,
  });
  await store.sync();

  await store.send([
    through(CHANNEL, hex("a")),
    { type: "mark_read", target: { channelId: CHANNEL }, messageId: hex("a") },
    {
      type: "mark_unread",
      target: { channelId: CHANNEL },
      messageId: hex("a"),
    },
  ]);
  // Opposite-direction writes on the same scope serialize: batch 1 sends the reads first,
  // retries one left unknown, and only sends mark_unread once they settle.
  relay.write({ outcomes: ["unknown", "unknown"], rows: [] });
  store.setNipRsSettled(true);
  store.setCarried(true);
  await store.whenFlushed();
  expect(store.heldCount).toBe(3);
  expect(intentTypes(relay)).toEqual([["mark_through", "mark_read"]]);

  relay.write({ outcomes: ["applied", "unknown"], rows: [] });
  relay.write(applied(1));
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: true })]));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  await vi.advanceTimersByTimeAsync(2_000);
  await store.whenFlushed();
  expect(store.heldCount).toBe(0);
  expect(intentTypes(relay)).toEqual([
    ["mark_through", "mark_read"],
    ["mark_through", "mark_read"],
    ["mark_read"],
    ["mark_unread"],
  ]);

  // Independent intents on the same channel batch together and retry unknowns.
  const writesAfterSerialize = relay.writes().length;
  store.setCarried(false);
  await store.send([
    { type: "mark_read", target: { channelId: CHANNEL }, messageId: hex("a") },
    { type: "mark_read", target: { channelId: CHANNEL }, messageId: hex("b") },
    { type: "mark_unread", target: { channelId: CHANNEL } },
  ]);
  relay.write({ outcomes: ["unknown", "applied", "applied"], rows: [] });
  store.setCarried(true);
  await store.whenFlushed();
  expect(store.heldCount).toBe(1);
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.65" });
  await vi.advanceTimersByTimeAsync(2_000);
  await store.whenFlushed();
  expect(store.heldCount).toBe(0);
  expect(relay.writes()).toHaveLength(writesAfterSerialize + 2);
  expect(
    (
      relay.writes().at(-1)?.body as
        | { intents: { message_id: string }[] }
        | undefined
    )?.intents[0]?.message_id,
  ).toBe(hex("a"));

  // clear() during an in-flight held flush resets flushingHeld so marks sent after clear() flush cleanly.
  const writesBeforeClear = relay.writes().length;
  store.setCarried(false);
  await store.send([through(CHANNEL, hex("b"))]);
  const realRequest = relay.host.request;
  let releaseStale: (() => void) | undefined;
  let heldOnce = false;
  relay.host.request = async (path, body, signal) => {
    if (body !== undefined && !heldOnce) {
      heldOnce = true;
      await new Promise<void>((resolve) => {
        releaseStale = resolve;
      });
    }
    return realRequest(path, body, signal);
  };
  relay.write(applied(1));
  store.setCarried(true);
  await vi.waitFor(() => expect(releaseStale).toBeDefined());

  store.clear();
  store.setCarried(false);
  await store.send([through(DM, hex("c"))]);
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.7" });
  store.setCarried(true);
  releaseStale?.();
  await store.whenFlushed();
  expect(store.heldCount).toBe(0);
  expect(relay.writes()).toHaveLength(writesBeforeClear + 2);
  store.dispose();
});

test("suppresses a held mark_unread once a later mark_through clears it even after preview changes, while keeping an uncleared mark_unread across an own post", async () => {
  const relay = scriptedRelay();
  relay.read(
    firstPage([
      conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
      conversationRow(DM, { kind: "dm", unread: false, preview: hex("d") }),
    ]),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: false,
    nipRsSettled: true,
  });
  await store.sync();

  // 1. WITH explicit read: mark_unread then mark_through(A), then own post B arrives.
  //    The later mark_through cleared the flag, so the row stays read even though B is now preview.
  await store.send([
    { type: "mark_unread", target: { channelId: CHANNEL } },
    through(CHANNEL, hex("a")),
  ]);
  store.observe({
    channelId: CHANNEL,
    id: hex("b"),
    pubkey: "viewer",
    createdAt: 200,
    own: true,
    broadcast: false,
    agents: false,
  });
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);

  // Also stays read when A is deleted and a read page returns preview: null.
  relay.read({
    rows: [{ ...conversationRow(CHANNEL, { unread: false }), preview: null }],
    totals: totals(),
    marker: "100.6",
  });
  await store.sync();
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);

  // 2. WITHOUT explicit read: mark_unread alone survives an own post (per spec,
  //    only mark_through clears a manual unread flag).
  await store.send([{ type: "mark_unread", target: { channelId: DM } }]);
  store.observe({
    channelId: DM,
    id: hex("e"),
    pubkey: "viewer",
    createdAt: 201,
    own: true,
    broadcast: false,
    agents: false,
  });
  expect(store.snapshot().rows.get(`dm:${DM}`)?.unread).toBe(true);

  // Send order is still preserved when writes open (mark_unread before mark_through),
  // AND row + totals stay read across both acknowledgements even with no echoed rows.
  relay.write(applied(1)); // CHANNEL mark_unread (no rows)
  relay.write(applied(2)); // CHANNEL mark_through(A) + DM mark_unread (no rows)
  relay.read({ rows: [], totals: null, marker: "100.7" });
  const observedSnapshots: {
    channelUnread: boolean | undefined;
    channelTotal: number | undefined;
  }[] = [];
  const stopObs = store.subscribe(() => {
    const s = store.snapshot();
    observedSnapshots.push({
      channelUnread: s.rows.get(`channel:${CHANNEL}`)?.unread,
      channelTotal: s.totals?.channel,
    });
  });
  store.setCarried(true);
  await store.whenFlushed();
  stopObs();
  expect(
    observedSnapshots.every(
      (s) => s.channelUnread === false && s.channelTotal === 0,
    ),
  ).toBe(true);
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
  expect(store.snapshot().rows.get(`dm:${DM}`)?.unread).toBe(true);
  expect(
    relay.writes().map((w) =>
      (
        w.body as {
          intents: { type: string; target: { channel_id: string } }[];
        }
      ).intents.map((i) => `${i.type}:${i.target.channel_id}`),
    ),
  ).toEqual([
    [`mark_unread:${CHANNEL}`],
    [`mark_through:${CHANNEL}`, `mark_unread:${DM}`],
  ]);
  store.dispose();
});

test("trims list to LIST_MAX_ROWS evicting oldest read unmuted rows on reads and echoed writes", async () => {
  const relay = scriptedRelay();
  // Fill 5,000 read rows across 10 pages of 500, plus 1 unread row on page 10.
  for (let page = 0; page < 10; page++) {
    const rows = Array.from({ length: 500 }, (_, i) => {
      const idx = page * 500 + i;
      return {
        ...conversationRow(`ch-${idx}`, {
          unread: idx === 0, // oldest row is unread and must be kept
          muted: idx === 1, // second oldest is muted and must be kept
        }),
        at: 1000 + idx,
      };
    });
    relay.read(
      page === 0
        ? firstPage(rows, { next: "p1", totals: totals({ channel: 1 }) })
        : { rows, next: page < 9 ? `p${page + 1}` : null, marker: "100.5" },
    );
  }
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
  });
  await store.sync();
  expect(store.snapshot().rows.size).toBe(LIST_MAX_ROWS);

  // A since read adding 5 new rows trims back to LIST_MAX_ROWS, evicting oldest read unmuted rows (ch-2..ch-6).
  const extraReadRows = Array.from({ length: 5 }, (_, i) => ({
    ...conversationRow(`new-read-${i}`, { unread: false }),
    at: 9000 + i,
  }));
  relay.read({ rows: extraReadRows, totals: null, marker: "101.0" });
  await store.sync();
  expect(store.snapshot().rows.size).toBe(LIST_MAX_ROWS);
  expect(store.snapshot().rows.has("channel:ch-0")).toBe(true);
  expect(store.snapshot().rows.has("channel:ch-1")).toBe(true);
  expect(store.snapshot().rows.has("channel:ch-2")).toBe(false);

  // An echoed write returning 3 more rows also trims to LIST_MAX_ROWS.
  const echoedRows = Array.from({ length: 3 }, (_, i) => ({
    ...conversationRow(`echo-${i}`, { unread: false }),
    at: 9500 + i,
  }));
  relay.write(applied(1, echoedRows));
  relay.read({ rows: [], totals: null, marker: "102.0" });
  await store.send([through("ch-0")]);
  expect(store.snapshot().rows.size).toBe(LIST_MAX_ROWS);
});

test("only the latest LIST_MAX_ROWS distinct echoes stay fresh between list reads", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  relay.read(firstPage([]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
    postWriteSyncDebounceMs: 1000,
  });
  await store.sync();
  vi.advanceTimersByTime(15_000);
  for (let start = 0; start < LIST_MAX_ROWS; start += 100) {
    const ids = Array.from({ length: 100 }, (_, i) => `echo-${start + i}`);
    relay.write(
      applied(
        ids.length,
        ids.map((id) => conversationRow(id)),
      ),
    );
    await store.send(ids.map((id) => through(id)));
  }
  const oldest = store.snapshot().rows.get("channel:echo-0");
  const second = store.snapshot().rows.get("channel:echo-1");
  if (!oldest || !second) throw new Error("Missing echoed rows");
  expect(store.rowWithin(second, 10_000)).toBe(true);
  relay.write(
    applied(2, [conversationRow("echo-0"), conversationRow("extra")]),
  );
  await store.send([through("echo-0"), through("extra")]);
  expect(store.rowWithin(oldest, 10_000)).toBe(true);
  expect(store.rowWithin(second, 10_000)).toBe(false);
});

test("healthSnapshot counts each write outcome, read kind and failure, and a mark's settle time", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL)]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
  });
  await store.sync();
  // A throttled read, then the retry finds the marker gone and fills again.
  relay.read({}, { status: 429, headers: { "retry-after": "5" } });
  await store.sync();
  relay.read({ rows: [], reset: true, marker: null });
  relay.read(firstPage([conversationRow(CHANNEL)]));
  await vi.advanceTimersByTimeAsync(5_000);

  const gate = holdWrites(relay);
  relay.write({
    outcomes: ["applied", "blocked", "invalid"],
    rows: [conversationRow(CHANNEL, { unread: false })],
  });
  relay.read({ rows: [], totals: null, marker: "101.0" });
  const sending = store.send([
    through(CHANNEL, hex("a")),
    through(DM, hex("b")),
    through("bad", hex("c")),
  ]);
  await gate.arrived();
  vi.advanceTimersByTime(250);
  gate.release();
  await sending;
  // No scripted answer: a failed request, so the mark stays held as unknown.
  const failing = store.send([through(DM, hex("d"))]);
  await gate.arrived();
  gate.release();
  await failing;

  const health = store.healthSnapshot();
  expect(health.writes).toEqual({
    applied: 1,
    blocked: 1,
    invalid: 1,
    unknown: 1,
    held: 1,
    dropped: 0,
  });
  expect(health.reads).toMatchObject({
    fill: 2,
    reset: 1,
    failures: 1,
    retryAfter: 1,
  });
  expect(health.settleSamples).toEqual([250]);
});

test("an HTTP 400 is terminal and does not stall the marks behind it", async () => {
  const { relay, store } = loaded(
    [conversationRow(CHANNEL), conversationRow(DM, { kind: "dm" })],
    { carried: false, nipRsSettled: false },
  );
  await store.sync();
  // Opposite directions on one scope go out as two POSTs.
  await store.send([through(CHANNEL, hex("a"))]);
  await store.send([markUnread]);
  relay.write({ error: { code: "invalid_request" } }, { status: 400 });
  relay.write(applied(1, [conversationRow(CHANNEL)]));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  store.setNipRsSettled(true);
  store.settleCarryover();
  await store.whenFlushed();

  expect(relay.writes()).toHaveLength(2);
  expect(store.heldCount).toBe(0);
  expect(store.healthSnapshot().writes).toMatchObject({
    invalid: 1,
    applied: 1,
  });
});

test("a Mark as unread the relay answers unknown is retried until it lands", async () => {
  vi.useFakeTimers();
  const { relay, store } = loaded([
    conversationRow(DM, { kind: "dm", unread: false }),
  ]);
  await store.sync();
  relay.write({ outcomes: ["unknown"], rows: [] });
  relay.write(applied(1, [conversationRow(DM, { kind: "dm", unread: true })]));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  await store.send([{ type: "mark_unread", target: { channelId: DM } }]);
  expect(row(store, `dm:${DM}`)?.unread).toBe(true);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await store.whenFlushed();
  expect(relay.writes()).toHaveLength(2);
  expect(relay.writes()[1]?.body).toEqual(relay.writes()[0]?.body);
  expect(row(store, `dm:${DM}`)?.unread).toBe(true);
});

test("a mark the relay keeps answering unknown is dropped after MAX_SEND_ATTEMPTS", async () => {
  vi.useFakeTimers();
  const { relay, store } = loaded([conversationRow(DM, { kind: "dm" })]);
  await store.sync();
  for (let i = 0; i < MAX_SEND_ATTEMPTS; i++)
    relay.write({ outcomes: ["unknown"], rows: [] });
  await store.send([through(DM, hex("b"))]);
  for (let i = 1; i < MAX_SEND_ATTEMPTS; i++) {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await store.whenFlushed();
  }
  expect(relay.writes()).toHaveLength(MAX_SEND_ATTEMPTS);
  expect(store.heldCount).toBe(0);
  expect(store.healthSnapshot().writes.dropped).toBe(1);
});

test("a mark goes out at once, marks queued behind it share the next POST, and one debounced since read follows", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  relay.read(
    firstPage([conversationRow(CHANNEL), conversationRow(DM, { kind: "dm" })]),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
    postWriteSyncDebounceMs: POST_WRITE_SYNC_DEBOUNCE_MS,
  });
  await store.sync();
  const gate = holdWrites(relay);
  relay.write(applied(1));
  relay.write(applied(2));
  relay.read({ rows: [], totals: null, marker: "100.7" });
  void store.send([through(CHANNEL, hex("a"))]);
  await gate.arrived();
  void store.send([through(DM, hex("b"))]);
  void store.send([through(CHANNEL, hex("c"))]);
  gate.release();
  await gate.arrived();
  gate.release();
  await store.whenFlushed();
  expect(
    relay
      .writes()
      .map(
        (request) => (request.body as { intents: unknown[] }).intents.length,
      ),
  ).toEqual([1, 2]);
  expect(relay.reads()).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(POST_WRITE_SYNC_DEBOUNCE_MS);
  expect(relay.reads()).toHaveLength(2);
});

test("a read right after a read waits out the focus floor, then one trailing read follows", async () => {
  vi.useFakeTimers();
  const { relay, store } = loaded();
  await store.sync();
  relay.read({ rows: [], totals: null, marker: "100.6" });
  void store.syncIfStale(FOCUS_SYNC_FLOOR_MS);
  expect(relay.reads()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(FOCUS_SYNC_FLOOR_MS);
  expect(relay.reads()).toHaveLength(2);
});

test("no-change since reads skip list persistence while changed reads persist", async () => {
  const base = memoryStorage();
  let listSaves = 0;
  const storage = {
    ...base,
    save: (value: unknown) => {
      listSaves++;
      return base.save(value);
    },
  };
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
  const store = createTestStore({
    host: relay.host,
    storage,
    carried: true,
    nipRsSettled: true,
  });
  await store.sync();
  expect(listSaves).toBe(1);

  // No-change since read advances in-memory marker without rewriting the list cache.
  relay.read({ rows: [], removed: [], totals: null, marker: "100.6" });
  await store.sync();
  expect(listSaves).toBe(1);

  // Next since read uses the updated in-memory marker and persists once a row changes.
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: false })],
    removed: [],
    totals: totals({ channel: 0 }),
    marker: "100.7",
  });
  await store.sync();
  expect(relay.reads()[2]?.path).toBe("/me/activity?since=100.6");
  expect(listSaves).toBe(2);
});

/** An in-memory IndexedDB for the activity list store. `failOpen` rejects the
 * next open; `failDelete` aborts deletes. */
function stubIndexedDb() {
  const rows = new Map<string, unknown>();
  const control = { failOpen: false, failDelete: false, closed: 0 };
  vi.stubGlobal("indexedDB", {
    open() {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        if (control.failOpen) {
          control.failOpen = false;
          req.error = new Error("open failed");
          (req.onerror as () => void)();
          return;
        }
        req.result = {
          objectStoreNames: { contains: () => true },
          close: () => void control.closed++,
          transaction: () => {
            const tx: Record<string, unknown> = { abort: () => {} };
            const finish = (work: () => void) =>
              queueMicrotask(() => {
                work();
                (tx.oncomplete as () => void)();
              });
            tx.objectStore = () => ({
              get(key: string) {
                const request: Record<string, unknown> = {};
                queueMicrotask(() => {
                  request.result = rows.get(key);
                  (request.onsuccess as () => void)();
                  queueMicrotask(tx.oncomplete as () => void);
                });
                return request;
              },
              put(record: { scope: string }) {
                finish(() => rows.set(record.scope, record));
              },
              delete(key: string) {
                if (!control.failDelete) return finish(() => rows.delete(key));
                queueMicrotask(() => {
                  tx.error = new Error("delete failed");
                  (tx.onerror as () => void)();
                });
              },
            });
            return tx;
          },
        };
        (req.onsuccess as () => void)();
      });
      return req;
    },
  });
  return { rows, control };
}

const legacyList = {
  v: 2,
  marker: "100.5",
  rows: [conversationRow(CHANNEL)],
  totals: totals({ channel: 1 }),
};

test("a legacy localStorage list moves into IndexedDB on load, and the store starts from its marker", async () => {
  const values = new Map<string, string>();
  stubStorage(values);
  const { rows } = stubIndexedDb();
  const scope = "partition";
  values.set(`buzz-activity-v2:${scope}`, JSON.stringify(legacyList));
  const relay = scriptedRelay();
  relay.read({ rows: [], totals: null, marker: "100.6" });
  const store = createTestStore({
    host: relay.host,
    storage: browserActivityStorage(scope),
  });
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?since=100.5",
  ]);
  expect(store.snapshot().rows.size).toBe(1);
  expect(rows.has(scope)).toBe(true);
  expect(values.has(`buzz-activity-v2:${scope}`)).toBe(false);
  expect(await activityCacheUsage(scope)).toBeGreaterThan(0);
});

test("Clear cache forgets the IndexedDB list but keeps the flags, and a partition erase removes both", async () => {
  const values = new Map<string, string>();
  stubStorage(values);
  const { rows } = stubIndexedDb();
  const scope = "partition";
  const storage = browserActivityStorage(scope);
  const flags = { v: 1, carried: true, mutesMoved: true };
  storage.flags?.save(flags);
  await storage.save(legacyList);
  expect(rows.has(scope)).toBe(true);

  await forgetActivityList(scope);
  expect(rows.has(scope)).toBe(false);
  expect(storage.flags?.load()).toEqual(flags);

  await storage.save(legacyList);
  await purgeActivityStorage(scope);
  expect(rows.has(scope)).toBe(false);
  expect(values.size).toBe(0);
});

test("marks held behind the move retry until they land", async () => {
  vi.useFakeTimers();
  const holdRelay = scriptedRelay();
  holdRelay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
  const holdStore = createTestStore({
    host: holdRelay.host,
    storage: memoryStorage(),
    random: () => 0,
    carried: false,
    nipRsSettled: false,
  });
  await holdStore.sync();
  await holdStore.send([through(CHANNEL, hex("a"))]);
  for (let i = 0; i < 10; i++) {
    holdRelay.write({}, { status: 503 });
  }
  holdRelay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  holdRelay.read({ rows: [], totals: null, marker: "100.6" });
  holdStore.setNipRsSettled(true);
  holdStore.setCarried(true);
  for (let i = 0; i < 11; i++) {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  }
  await holdStore.whenFlushed();
  expect(holdStore.healthSnapshot().writes.dropped).toBe(0);
  expect(holdRelay.writes()).toHaveLength(11);
  expect(row(holdStore, `channel:${CHANNEL}`)?.unread).toBe(false);
});

test("a POST echo never overwrites a newer since row", async () => {
  const echoRelay = scriptedRelay();
  echoRelay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
  const echoStore = createTestStore({
    host: echoRelay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
  });
  await echoStore.sync();
  const writeGate = holdWrites(echoRelay);
  echoRelay.write(
    applied(1, [
      conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
    ]),
  );
  echoRelay.read({
    rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
    totals: totals({ channel: 1 }),
    marker: "100.6",
  });
  echoRelay.read({ rows: [], totals: null, marker: "100.7" });
  const sendP = echoStore.send([through(CHANNEL, hex("a"))]);
  await writeGate.arrived();
  // Concurrent `since` lands with newer preview hex("b") while POST is in flight.
  await echoStore.sync();
  expect(echoStore.snapshot().rows.get(`channel:${CHANNEL}`)?.preview?.id).toBe(
    hex("b"),
  );
  writeGate.release();
  await sendP;
  await echoStore.whenFlushed();
  expect(echoStore.snapshot().rows.get(`channel:${CHANNEL}`)?.preview?.id).toBe(
    hex("b"),
  );
  expect(row(echoStore, `channel:${CHANNEL}`)?.unread).toBe(true);
});

test("a failed IndexedDB open keeps the legacy list and retries, and a purge removes flags even when the delete fails", async () => {
  const scope = "https://example.org|idb-migrate-no-change";
  const ls = new Map<string, string>();
  ls.set(
    `buzz-activity-v2:${scope}`,
    JSON.stringify({
      v: 2,
      marker: "100.5",
      rows: [conversationRow(CHANNEL, { unread: true })],
      totals: totals({ channel: 1 }),
    }),
  );
  ls.set(
    `buzz-activity-flags-v1:${scope}`,
    JSON.stringify({ v: 1, carried: true, mutesMoved: true }),
  );
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => ls.get(key) ?? null,
    setItem: (key: string, value: string) => ls.set(key, value),
    removeItem: (key: string) => ls.delete(key),
  });
  const idbRows = new Map<string, unknown>();
  let failOpenOnce = true;
  let failDelete = false;
  vi.stubGlobal("indexedDB", {
    open: () => {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        if (failOpenOnce) {
          failOpenOnce = false;
          req.error = new Error("transient open error");
          (req.onerror as (() => void) | undefined)?.();
          return;
        }
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({}),
          close: () => {},
          transaction: () => {
            const tx: Record<string, unknown> = {
              abort: () => {},
              objectStore: () => ({
                get: (key: string) => {
                  const r: Record<string, unknown> = {};
                  queueMicrotask(() => {
                    r.result = idbRows.get(key);
                    (r.onsuccess as (() => void) | undefined)?.();
                    queueMicrotask(() =>
                      (tx.oncomplete as (() => void) | undefined)?.(),
                    );
                  });
                  return r;
                },
                put: (record: { scope: string }) => {
                  idbRows.set(record.scope, record);
                  queueMicrotask(() =>
                    (tx.oncomplete as (() => void) | undefined)?.(),
                  );
                },
                delete: (key: string) => {
                  queueMicrotask(() => {
                    if (failDelete) {
                      tx.error = new Error("idb delete failed");
                      (tx.onerror as (() => void) | undefined)?.();
                    } else {
                      idbRows.delete(key);
                      (tx.oncomplete as (() => void) | undefined)?.();
                    }
                  });
                },
              }),
            };
            return tx;
          },
        };
        req.result = db;
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
  });

  const migStorage = browserActivityStorage(scope);
  // First open fails -> falls back to legacy localStorage WITHOUT deleting it,
  // and clears `opening` so the next load retries IDB cleanly.
  const firstLoad = await migStorage.load();
  expect(firstLoad).toMatchObject({ marker: "100.5" });
  expect(ls.has(`buzz-activity-v2:${scope}`)).toBe(true);
  // Second load opens IDB, migrates legacy into IDB, then removes legacy key.
  const secondLoad = await migStorage.load();
  expect(secondLoad).toMatchObject({ marker: "100.5" });
  expect(idbRows.has(scope)).toBe(true);
  expect(ls.has(`buzz-activity-v2:${scope}`)).toBe(false);
  migStorage.close?.();

  // purgeActivityStorage removes flags even when IDB delete rejects.
  failDelete = true;
  await expect(purgeActivityStorage(scope)).rejects.toThrow(
    "idb delete failed",
  );
  expect(ls.has(`buzz-activity-flags-v1:${scope}`)).toBe(false);
});

test("unread mentions follow the relay's totals and survive a restart", async () => {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  const store = createTestStore({ host: relay.host, storage });
  const since = (extra: Record<string, unknown>) =>
    relay.read({ rows: [], totals: null, marker: "101.0", ...extra });

  // A first page does not name them.
  relay.read(firstPage([], { totals: totals({ mention: 1 }) }));
  await store.sync();
  expect(store.snapshot().mentions).toBeUndefined();
  since({
    totals: totals({ mention: 1 }),
    unread_mentions: { ids: [hex("1")], after: 1 },
  });
  await store.sync();

  const restarted = createTestStore({ host: relay.host, storage });
  since({ unread_mentions: null });
  await restarted.sync();
  expect(restarted.snapshot().mentions).toEqual([hex("1")]);

  // An older relay's new totals name none, so the old ids no longer fit.
  since({ totals: totals({ mention: 2 }) });
  await restarted.sync();
  expect(restarted.snapshot().mentions).toBeUndefined();
});

test("network failures, 429, and 5xx never drop a mark on MAX_SEND_ATTEMPTS, while the open queue stays bounded", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const { relay, store } = loaded([
    conversationRow(DM, { kind: "dm", unread: true, preview: hex("a") }),
    conversationRow(CHANNEL, { unread: true, preview: hex("b") }),
  ]);
  await store.sync();

  const realRequest = relay.host.request;
  let networkDropsRemaining = 4;
  relay.host.request = async (path, body, signal) => {
    if (body !== undefined && networkDropsRemaining > 0) {
      networkDropsRemaining--;
      relay.sent.push({ path, body });
      throw new TypeError("offline");
    }
    return realRequest(path, body, signal);
  };
  for (let i = 0; i < 4; i++)
    relay.write({}, { status: 429, headers: { "retry-after": "2" } });
  for (let i = 0; i < 4; i++) relay.write({}, { status: 503 });
  relay.write(
    applied(2, [
      conversationRow(DM, { kind: "dm", unread: false, preview: hex("a") }),
      conversationRow(CHANNEL, { unread: false, preview: hex("b") }),
    ]),
  );
  relay.read({ rows: [], totals: null, marker: "100.6" });

  await store.send([through(DM, hex("a")), through(CHANNEL, hex("b"))]);
  for (let attempt = 0; attempt < MAX_SEND_ATTEMPTS + 4; attempt++) {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await store.whenFlushed();
  }

  expect(relay.writes()).toHaveLength(13);
  expect(store.heldCount).toBe(0);
  expect(store.healthSnapshot().writes.dropped).toBe(0);
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);

  // A full LIST_MAX_ROWS sweep sends every mark even if a batch hits a transient 429.
  const sweepSize = MAX_HELD_INTENTS;
  const batches = sweepSize / 100;
  relay.write(applied(100));
  relay.write({}, { status: 429, headers: { "retry-after": "2" } });
  for (let b = 1; b < batches; b++) relay.write(applied(100));
  relay.read({ rows: [], totals: null, marker: "100.7" });
  const writesBeforeSweep = relay.writes().length;
  await store.send(
    Array.from({ length: sweepSize }, (_, i) =>
      through(CHANNEL, i.toString(16).padStart(64, "0")),
    ),
  );
  await vi.advanceTimersByTimeAsync(2_000);
  await store.whenFlushed();
  expect(relay.writes()).toHaveLength(writesBeforeSweep + batches + 1);
  expect(store.heldCount).toBe(0);
  expect(store.healthSnapshot().writes.dropped).toBe(0);

  // While writes are retrying during an outage, the queue stays bounded at MAX_HELD_INTENTS.
  relay.write({}, { status: 503 });
  await store.send([through(DM, hex("c"))]);
  const extra = Array.from({ length: MAX_HELD_INTENTS + 19 }, (_, i) =>
    through(CHANNEL, i.toString(16).padStart(64, "0")),
  );
  await store.send(extra);
  expect(store.heldCount).toBe(MAX_HELD_INTENTS);
  expect(store.healthSnapshot().writes.dropped).toBe(20);
});

test("a live message arriving during an in-flight read merges onto a newly listed conversation or thread row", async () => {
  const relay = scriptedRelay();
  relay.read(
    firstPage([conversationRow(CHANNEL)], { totals: totals({ channel: 1 }) }),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
  });
  await store.sync();
  expect(row(store, `dm:${DM}`)).toBeUndefined();
  expect(row(store, `thread:${ROOT}`)).toBeUndefined();

  const realRequest = relay.host.request;
  let releaseRead: (() => void) | undefined;
  relay.host.request = async (path, body, signal) => {
    if (body === undefined) {
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    }
    return realRequest(path, body, signal);
  };
  relay.read({
    rows: [
      conversationRow(DM, { kind: "dm", unread: false, preview: hex("1") }),
      threadRow(ROOT, CHANNEL, { unread: false, preview: hex("3") }),
    ],
    totals: totals({ channel: 1, dm: 0, thread: 0 }),
    marker: "100.6",
  });

  const syncing = store.sync();
  await vi.waitFor(() => expect(releaseRead).toBeDefined());

  store.observe({
    channelId: DM,
    id: hex("2"),
    pubkey: OTHER,
    createdAt: 1796742900,
    broadcast: false,
    agents: false,
    own: false,
  });
  store.observe({
    channelId: CHANNEL,
    rootId: ROOT,
    id: hex("4"),
    pubkey: OTHER,
    createdAt: 1796742901,
    broadcast: false,
    agents: false,
    own: false,
  });

  releaseRead?.();
  await syncing;

  const rows = store.snapshot().rows;
  expect(rows.get(`dm:${DM}`)?.preview?.id).toBe(hex("2"));
  expect(rows.get(`dm:${DM}`)?.unread).toBe(true);
  expect(rows.get(`thread:${ROOT}`)?.preview?.id).toBe(hex("4"));
  expect(rows.get(`thread:${ROOT}`)?.unread).toBe(true);
  expect(store.snapshot().totals).toEqual(
    totals({ channel: 1, dm: 1, thread: 1 }),
  );

  // When a `since` response returns `totals: null` and introduces rows that
  // were already unread outside the cached window, merging live updates must
  // baseline off each returned row's unread state rather than `false`.
  const DM2 = "33333333-3333-4333-8333-333333333333";
  const DM3 = "44444444-4444-4444-8444-444444444444";
  const nullRelay = scriptedRelay();
  nullRelay.read(
    firstPage([conversationRow(CHANNEL)], {
      totals: totals({ channel: 1, dm: 2 }),
    }),
  );
  const nullStore = createTestStore({
    host: nullRelay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
  });
  await nullStore.sync();

  const realNullRequest = nullRelay.host.request;
  let heldNullRead = false;
  let releaseNullRead: (() => void) | undefined;
  nullRelay.host.request = async (path, body, signal) => {
    if (body === undefined && !heldNullRead) {
      heldNullRead = true;
      await new Promise<void>((resolve) => {
        releaseNullRead = resolve;
      });
    }
    return realNullRequest(path, body, signal);
  };
  nullRelay.read({
    rows: [
      conversationRow(DM2, { kind: "dm", unread: true, preview: hex("5") }),
      conversationRow(DM3, { kind: "dm", unread: true, preview: hex("7") }),
    ],
    totals: null,
    marker: "100.6",
  });
  nullRelay.read({ rows: [], totals: null, marker: "100.6" });

  const nullSyncing = nullStore.sync();
  await vi.waitFor(() => expect(releaseNullRead).toBeDefined());

  // Other user's message keeps DM2 unread (delta 0); sentHere clears DM3 (delta -1).
  nullStore.observe({
    channelId: DM2,
    id: hex("6"),
    pubkey: OTHER,
    createdAt: 1796742902,
    broadcast: false,
    agents: false,
    own: false,
  });
  nullStore.observe({
    channelId: DM3,
    id: hex("8"),
    pubkey: ME,
    createdAt: 1796742903,
    broadcast: false,
    agents: false,
    own: true,
    sentHere: true,
  });

  releaseNullRead?.();
  await nullSyncing;

  const nullRows = nullStore.snapshot().rows;
  expect(nullRows.get(`dm:${DM2}`)?.preview?.id).toBe(hex("6"));
  expect(nullRows.get(`dm:${DM2}`)?.unread).toBe(true);
  expect(nullRows.get(`dm:${DM3}`)?.preview?.id).toBe(hex("8"));
  expect(nullRows.get(`dm:${DM3}`)?.unread).toBe(false);
  expect(nullStore.snapshot().totals).toEqual(totals({ channel: 1, dm: 1 }));
});
