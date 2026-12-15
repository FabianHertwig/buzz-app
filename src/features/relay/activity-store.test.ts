import { afterEach, expect, test, vi } from "vitest";
import { browserActivityStorage } from "./activity-storage";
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
  const store = createTestStore({ host: relay.host, storage });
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
  relay.write(applied(2));
  await store.send([through(CHANNEL)]);
  // Shown at once, but nothing reaches the relay: its first mark would close
  // the account's carryover.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
  await store.send([{ type: "mark_unread", target: { channelId: CHANNEL } }]);
  expect(relay.writes()).toEqual([]);
  store.settleCarryover();
  await vi.waitFor(() =>
    expect(intentTypes(relay)).toEqual([["mark_through", "mark_unread"]]),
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
  ["unknown", { outcomes: ["unknown"] }],
  ["a failed request", undefined],
])(
  "a mark the relay did not apply (%s) puts its row and totals back",
  async (_, answer) => {
    const { relay, store } = loaded([conversationRow(CHANNEL)]);
    await store.sync();
    if (answer) relay.write(answer);
    await store.send([through(CHANNEL)]);
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
    expect(store.snapshot().totals?.channel).toBe(1);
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
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  // An agents-only reply moves its thread, never its conversation.
  store.observe({ ...message, rootId: ROOT, agents: true });
  expect(row(store, `thread:${ROOT}`)?.unread).toBe(true);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  // A top-level message makes the conversation unread; your own reads it.
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  store.observe({ ...message, id: hex("e"), pubkey: ME, own: true });
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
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
      v: 1,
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
      v: 1,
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
