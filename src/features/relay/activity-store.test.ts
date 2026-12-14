import { afterEach, expect, test, vi } from "vitest";
import { intentWire, type ReadIntent } from "./activity-api";
import { createActivityStore } from "./activity-store";
import {
  ADOPT_WAIT_MS,
  browserActivityStorage,
  forgetActivityList,
  purgeActivityStorage,
} from "./activity-storage";
import { relayPartition } from "./partition";
import { purgeRelayCache } from "./partition-purge";
import {
  applied,
  CHANNEL,
  conversationRow,
  DM,
  hex,
  memoryStorage,
  OTHER,
  ME,
  ROOT,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const firstPage = (rows: unknown[], extra: Record<string, unknown> = {}) => ({
  rows,
  totals: totals({ channel: 1, thread: 1 }),
  next: null,
  marker: "100.5",
  ...extra,
});

function loaded(
  rows: unknown[] = [conversationRow(CHANNEL), threadRow(ROOT, CHANNEL)],
) {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  relay.read(firstPage(rows));
  const store = createActivityStore({ host: relay.host, storage });
  return { relay, storage, store };
}

/** Holds every write until `release`; `waiting` says one is held. */
function holdWrites(relay: ReturnType<typeof scriptedRelay>) {
  const request = relay.host.request;
  const held: (() => void)[] = [];
  relay.host.request = async (path, body, signal) => {
    if (body !== undefined) await new Promise<void>((go) => held.push(go));
    return request(path, body, signal);
  };
  return {
    waiting: () => held.length > 0,
    release: () => {
      for (const go of held.splice(0)) go();
    },
  };
}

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
  const restarted = createActivityStore({ host: again.host, storage });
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
  const store = createActivityStore({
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

test("an owed mark waits out a failed read's backoff before its retry", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  relay.write({ outcomes: [{ status: "unknown", retryable: true }] });
  relay.read({}, { status: 429, headers: { "retry-after": "30" } });
  await store.send([{ type: "mark_unread", target: { channelId: CHANNEL } }]);
  // The read the send asked for, still in flight.
  await store.sync();
  // It failed: the owed retry waits with it.
  expect(store.snapshot().status).toBe("stale");
  expect(relay.writes()).toHaveLength(1);
  relay.read({ rows: [], marker: "102.0" });
  relay.write(applied(1));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(relay.writes()).toHaveLength(2);
  expect(relay.writes()[1]?.body).toEqual(relay.writes()[0]?.body);
});

test("a retry timer that fires before the clock reaches its time still reads", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  const store = createActivityStore({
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

test("marks wait for the carryover, show at once, then send in order after it", async () => {
  const { relay, store } = loaded();
  await store.sync();
  const mark = store.send([
    {
      type: "mark_through",
      target: { channelId: CHANNEL },
      messageId: hex("a"),
    },
  ]);
  await Promise.resolve();
  expect(relay.writes()).toHaveLength(0);
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);

  relay.write(applied(1));
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  relay.read({ rows: [], marker: "101.0" });
  await store.carry([{ type: "carry_unread", target: { channelId: CHANNEL } }]);
  store.settleCarryover();
  await mark;
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [{ type: "carry_unread", target: { channel_id: CHANNEL } }] },
    {
      intents: [
        {
          type: "mark_through",
          target: { channel_id: CHANNEL },
          message_id: hex("a"),
        },
      ],
    },
  ]);
});

test("a held mark stays shown when a read lands before the carryover", async () => {
  const { relay, store, storage } = loaded();
  await store.sync();
  void store.send([
    {
      type: "mark_through",
      target: { channelId: CHANNEL },
      messageId: hex("a"),
    },
  ]);
  relay.read({ rows: [conversationRow(CHANNEL)], marker: "101.0" });
  await store.sync();
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  // What is saved is the relay's copy: a quit now loses no unsent mark.
  const saved = (storage.value as { rows: { id: string; unread: boolean }[] })
    .rows;
  expect(saved.find((row) => row.id === CHANNEL)?.unread).toBe(true);
});

test("after the carryover, a mark shows before its write is answered", async () => {
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  const writes = holdWrites(relay);
  relay.write(applied(1));
  const sending = store.send([
    {
      type: "mark_through",
      target: { channelId: CHANNEL },
      messageId: hex("a"),
    },
  ]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  writes.release();
  await sending;
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
});

test("a carry_unread the relay applies as a no-op leaves a read row read", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    conversationRow(DM, { kind: "dm", unread: false }),
  ]);
  await store.sync();
  const before = store.snapshot().totals;
  // After the carryover closed, the relay applies it, writes nothing and
  // returns the row as it is; a response without rows changes nothing either.
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  await store.carry([{ type: "carry_unread", target: { channelId: CHANNEL } }]);
  relay.write(applied(1));
  await store.carry([{ type: "carry_unread", target: { channelId: DM } }]);
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().rows.get(`dm:${DM}`)?.unread).toBe(false);
  expect(store.snapshot().totals).toEqual(before);
});

test("an applied mark's returned row wins over replaying the mark", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.settleCarryover();
  // The relay keeps the row read (a newer mark landed first); its row stands.
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  await store.send([{ type: "mark_unread", target: { channelId: CHANNEL } }]);
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
});

test("a read asked for while owed marks go out runs after them", async () => {
  vi.useFakeTimers();
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  relay.write({ outcomes: [{ status: "unknown", retryable: true }] });
  relay.read({ rows: [], marker: "101.0" });
  const writes = holdWrites(relay);
  const sending = store.send([
    { type: "mark_unread", target: { channelId: CHANNEL } },
  ]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  writes.release();
  await sending;
  // The owed retry is held while the send's read runs, and a read is asked
  // for meanwhile.
  relay.write(applied(1));
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  relay.read({ rows: [], marker: "102.0" });
  const asked = store.sync();
  writes.release();
  await asked;
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
    "/me/activity?since=100.5",
    "/me/activity?since=101.0",
  ]);
});

test("a clear during a long write leaves the batches not sent unknown", async () => {
  const { relay, store } = loaded();
  await store.sync();
  const writes = holdWrites(relay);
  relay.write(applied(100));
  const intents = Array.from({ length: 101 }, (_, index) => ({
    type: "carry_unread" as const,
    target: { channelId: CHANNEL, rootId: hex(String(index % 10)) },
  }));
  const carrying = store.carry(intents);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  store.clear();
  writes.release();
  const outcomes = await carrying;
  expect(outcomes).toHaveLength(101);
  expect(outcomes.at(-1)).toBe("unknown");
  expect(relay.writes()).toHaveLength(1);
});

test("an owed retry for an unlisted scope survives a mark for another one", async () => {
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  const unknown = { outcomes: [{ status: "unknown", retryable: true }] };
  relay.write(unknown);
  await store.send([{ type: "mark_unread", target: { channelId: OTHER } }]);
  relay.write(unknown);
  relay.write(applied(1));
  // DM is not listed either; its mark must not take OTHER's retry with it.
  await store.send([{ type: "mark_unread", target: { channelId: DM } }]);
  relay.write(applied(1));
  await store.send([{ type: "mark_unread", target: { channelId: CHANNEL } }]);
  const targets = relay
    .writes()
    .map(
      (request) =>
        (request.body as { intents: { target: { channel_id: string } }[] })
          .intents[0]?.target.channel_id,
    );
  expect(targets.slice(0, 4)).toEqual([OTHER, OTHER, DM, OTHER]);
});

test("a clear while an owed retry is out sends no mark queued before it", async () => {
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  const target = { channelId: CHANNEL };
  relay.write({ outcomes: [{ status: "unknown", retryable: true }] });
  relay.read({ rows: [], marker: "101.0" });
  await store.send([{ type: "mark_unread", target }]);
  const writes = holdWrites(relay);
  relay.write(applied(1));
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  const sending = store.send([
    { type: "mark_through", target, messageId: hex("a") },
  ]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  store.clear();
  writes.release();
  await sending;
  // Only the first send and the owed retry reached the relay.
  expect(
    relay
      .writes()
      .flatMap((request) =>
        (request.body as { intents: { type: string }[] }).intents.map(
          (intent) => intent.type,
        ),
      ),
  ).toEqual(["mark_unread", "mark_unread"]);
  expect(store.snapshot().rows.size).toBe(0);
});

test("a retry still unknown gives way to a newer mark for its scope", async () => {
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  const unknown = { outcomes: [{ status: "unknown", retryable: true }] };
  const target = { channelId: CHANNEL };
  relay.write(unknown);
  await store.send([{ type: "mark_unread", target }]);
  relay.write(unknown);
  relay.write(applied(1));
  await store.send([{ type: "mark_through", target, messageId: hex("a") }]);
  relay.write(applied(1));
  await store.send([{ type: "mark_unread", target: { channelId: DM } }]);
  expect(
    relay
      .writes()
      .map(
        (request) =>
          (request.body as { intents: { type: string }[] }).intents[0]?.type,
      ),
  ).toEqual(["mark_unread", "mark_unread", "mark_through", "mark_unread"]);
  expect(relay.writes().at(-1)?.body).toMatchObject({
    intents: [{ target: { channel_id: DM } }],
  });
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

test("a blocked mark puts the row back as it was before the hold", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL),
    conversationRow(DM, { kind: "dm", unread: false }),
  ]);
  await store.sync();
  relay.write(applied(1));
  relay.write({ outcomes: ["blocked"] });
  const sending = store.send([
    {
      type: "mark_through",
      target: { channelId: CHANNEL },
      messageId: hex("a"),
    },
  ]);
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  // The carryover writes while the mark is held.
  await store.carry([
    { type: "set_state", target: { channelId: DM }, state: "muted" },
  ]);
  store.settleCarryover();
  await sending;
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);
});

test("an unknown outcome is retried with the same operands before the next mark", async () => {
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  const first = {
    type: "mark_unread",
    target: { channelId: CHANNEL },
  } as const;
  const second = {
    type: "mark_through",
    target: { channelId: CHANNEL, rootId: ROOT },
    messageId: hex("b"),
  } as const;
  relay.write({ outcomes: [{ status: "unknown", retryable: true }] });
  await store.send([first]);
  relay.write(applied(1));
  relay.write(applied(1));
  await store.send([second]);
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [{ type: "mark_unread", target: { channel_id: CHANNEL } }] },
    { intents: [{ type: "mark_unread", target: { channel_id: CHANNEL } }] },
    {
      intents: [
        {
          type: "mark_through",
          target: { channel_id: CHANNEL, root_id: ROOT },
          message_id: hex("b"),
        },
      ],
    },
  ]);
});

test("more than 100 intents go in requests of 100", async () => {
  const { relay, store } = loaded();
  await store.sync();
  const intents = Array.from({ length: 150 }, () => ({
    type: "carry_unread" as const,
    target: { channelId: CHANNEL },
  }));
  relay.write(applied(100));
  relay.write(applied(50));
  const outcomes = await store.carry(intents);
  expect(
    relay
      .writes()
      .map(
        (request) => (request.body as { intents: unknown[] }).intents.length,
      ),
  ).toEqual([100, 50]);
  expect(outcomes).toHaveLength(150);
});

test("a live message follows the contract's rule for each row", async () => {
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  const message = {
    channelId: CHANNEL,
    id: hex("c"),
    pubkey: OTHER,
    createdAt: 1796742900,
    broadcast: false,
    agents: false,
    own: false,
  };
  // An agents-only reply moves its thread, never its conversation.
  store.observe({ ...message, rootId: ROOT, agents: true });
  expect(store.snapshot().rows.get(`thread:${ROOT}`)?.unread).toBe(true);
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  // A top-level message makes the conversation unread; your own reads it.
  store.observe(message);
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(true);
  store.observe({ ...message, id: hex("e"), pubkey: ME, own: true });
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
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
  expect(
    [...store.snapshot().rows.values()].map((row) => row.channelId),
  ).toEqual([OTHER]);
  expect(storage.value).toMatchObject({ marker: "200.0" });
});

test("clear keeps the carryover and mute flags, saved, for a restart", async () => {
  const { store, storage, relay } = loaded();
  await store.sync();
  store.settleCarryover();
  store.clear();
  expect(storage.value).toBeUndefined();
  expect(storage.flags.value).toEqual({
    v: 1,
    carried: true,
    mutesMoved: false,
  });
  const restarted = createActivityStore({ host: relay.host, storage });
  expect(restarted.snapshot()).toMatchObject({
    status: "empty",
    carried: true,
  });
});

test("a corrupt saved list keeps the flags", () => {
  const storage = memoryStorage(
    { v: 1, marker: "1.0", rows: [{ kind: "channel" }], totals: totals() },
    { v: 1, carried: true, mutesMoved: true },
  );
  const store = createActivityStore({ host: scriptedRelay().host, storage });
  expect(store.snapshot()).toMatchObject({
    status: "empty",
    carried: true,
    mutesMoved: true,
  });
});

test("flags set before the list has a marker are saved", () => {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  const store = createActivityStore({ host: relay.host, storage });
  store.settleCarryover();
  store.settleMutes();
  expect(storage.value).toBeUndefined();
  const restarted = createActivityStore({ host: relay.host, storage });
  expect(restarted.snapshot()).toMatchObject({
    carried: true,
    mutesMoved: true,
  });
});

test.each([
  ["carryover", "settleCarryover", "settleMutes"],
  ["mute move", "settleMutes", "settleCarryover"],
] as const)(
  "a second window still holding the %s flag off never saves it back off",
  (_, first, second) => {
    const relay = scriptedRelay();
    const storage = memoryStorage();
    const older = createActivityStore({ host: relay.host, storage });
    const newer = createActivityStore({ host: relay.host, storage });
    newer[first]();
    older[second]();
    expect(storage.flags.value).toEqual({
      v: 1,
      carried: true,
      mutesMoved: true,
    });
  },
);

/** Holds every read until `release`; `waiting` says one is held. */
function holdReads(relay: ReturnType<typeof scriptedRelay>) {
  const request = relay.host.request;
  const held: (() => void)[] = [];
  relay.host.request = async (path, body, signal) => {
    if (body === undefined) await new Promise<void>((go) => held.push(go));
    return request(path, body, signal);
  };
  return {
    waiting: () => held.length > 0,
    release: () => {
      for (const go of held.splice(0)) go();
    },
  };
}

test("an unknown mark gives way to a later one for its scope applied in the same drain", async () => {
  vi.useFakeTimers();
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  // A subscriber holds each snapshot, as a hook does, and a read backoff
  // keeps the store from emitting again by itself.
  store.subscribe(() => void store.snapshot());
  relay.read({}, { status: 429, headers: { "retry-after": "3600" } });
  await store.sync();
  const target = { channelId: CHANNEL };
  relay.write({
    outcomes: [{ status: "unknown", retryable: true }, "applied"],
  });
  await store.send([
    { type: "mark_through", target, messageId: hex("a") },
    { type: "mark_unread", target },
  ]);
  // The read is unread, as the later mark left it, and stays so.
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(true);
  relay.write(applied(1));
  await store.send([{ type: "mark_unread", target: { channelId: DM } }]);
  expect(
    relay
      .writes()
      .map((request) =>
        (request.body as { intents: { type: string }[] }).intents.map(
          (intent) => intent.type,
        ),
      ),
  ).toEqual([["mark_through", "mark_unread"], ["mark_unread"]]);
  expect(relay.writes().at(-1)?.body).toMatchObject({
    intents: [{ target: { channel_id: DM } }],
  });
});

test("an unknown mark stays owed when a later one for its scope does not cover it", async () => {
  vi.useFakeTimers();
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  const target = { channelId: CHANNEL };
  const unknown = { status: "unknown", retryable: true } as const;
  // Reading one mention never stands in for another's, and a read never
  // stands in for a Mark as unread.
  // An older catch-up never moves a newer one back, so that stays owed too.
  relay.write({
    outcomes: [unknown, "applied", unknown, "applied", unknown, "applied"],
  });
  relay.write({ outcomes: ["applied", "applied", "applied"] });
  // The retries follow the read after the write.
  relay.read({ rows: [], marker: "101.0" });
  await store.send([
    { type: "mark_read", target, messageId: hex("a") },
    { type: "mark_read", target, messageId: hex("b") },
    { type: "mark_unread", target: { channelId: DM } },
    { type: "mark_read", target: { channelId: DM }, messageId: hex("c") },
    { type: "mark_through", target, messageId: hex("d") },
    { type: "mark_through", target, messageId: hex("e") },
  ]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(relay.writes()).toHaveLength(2);
  expect(relay.writes()[1]?.body).toMatchObject({
    intents: [
      { type: "mark_read", message_id: hex("a") },
      { type: "mark_unread", target: { channel_id: DM } },
      { type: "mark_through", message_id: hex("d") },
    ],
  });
});

/** A message from someone else in CHANNEL, sent at `createdAt`. */
const live = (id: string, createdAt: number) => ({
  channelId: CHANNEL,
  id,
  pubkey: OTHER,
  createdAt,
  broadcast: false,
  agents: false,
  own: false,
});

/** Reads, with `message` arriving while the read is in flight, and
 * counting as a mention when `mention`. */
async function readDuring(
  store: ReturnType<typeof createActivityStore>,
  reads: ReturnType<typeof holdReads>,
  message: ReturnType<typeof live>,
  mention = false,
) {
  const reading = store.sync();
  await vi.waitFor(() => expect(reads.waiting()).toBe(true));
  store.observe(message);
  if (mention) store.mentioned(message);
  reads.release();
  await reading;
}

/** CHANNEL's row as the relay answers it: read, with this preview. */
const readRow = (id: string, createdAt: number) => ({
  ...conversationRow(CHANNEL, { unread: false }),
  preview: { id, pubkey: OTHER, created_at: createdAt },
});

test("a live message that lands during a read stays applied after it", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  const reads = holdReads(relay);
  const unread = () => store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread;
  const during = (message: ReturnType<typeof live>) =>
    readDuring(store, reads, message);
  // The first page was read before the message arrived.
  await during(live(hex("c"), 1796742900));
  expect(unread()).toBe(true);
  expect(storage.value).toMatchObject({
    rows: [expect.objectContaining({ unread: true })],
  });
  // A `since` read in flight keeps it too.
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: false })],
    totals: null,
    marker: "101.0",
  });
  await during(live(hex("e"), 1796742950));
  expect(unread()).toBe(true);
  // A read whose row already shows the message, read since (on another
  // device), keeps the relay's answer.
  relay.read({
    rows: [readRow(hex("f"), 1796743000)],
    totals: null,
    marker: "102.0",
  });
  await during(live(hex("f"), 1796743000));
  expect(unread()).toBe(false);
  // A different message from the same second is not in that answer.
  relay.read({
    rows: [readRow(hex("1"), 1796743100)],
    totals: null,
    marker: "103.0",
  });
  await during(live(hex("2"), 1796743100));
  expect(unread()).toBe(true);
  // The relay orders by arrival, not by the sender's clock: an older-stamped
  // message is not in an answer that still shows the preview the read
  // started with.
  relay.read({
    rows: [readRow(hex("2"), 1796743100)],
    totals: null,
    marker: "104.0",
  });
  await during(live(hex("3"), 1796743050));
  expect(unread()).toBe(true);
  // But a preview that arrived live after the message includes it, whatever
  // its stamp.
  relay.read({
    rows: [readRow(hex("5"), 1796743200)],
    totals: null,
    marker: "105.0",
  });
  const reading = store.sync();
  await vi.waitFor(() => expect(reads.waiting()).toBe(true));
  store.observe(live(hex("4"), 1796743300));
  store.observe(live(hex("5"), 1796743200));
  reads.release();
  await reading;
  expect(unread()).toBe(false);
});

test("a live mention counts after a read that brings no totals, and once when they include it", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  const reads = holdReads(relay);
  const mentions = () => store.snapshot().totals?.mention;
  const during = (id: string, createdAt: number) =>
    readDuring(store, reads, live(id, createdAt), true);
  // A `since` read that answers with nothing changed: the mention stays.
  relay.read({ rows: [], totals: null, marker: "101.0" });
  await during(hex("c"), 1796742900);
  expect(mentions()).toBe(1);
  // Totals that already count it, with its row, are not bumped again.
  relay.read({
    rows: [
      conversationRow(CHANNEL, { preview: hex("e"), createdAt: 1796742950 }),
    ],
    totals: totals({ channel: 1, mention: 2 }),
    marker: "102.0",
  });
  await during(hex("e"), 1796742950);
  expect(mentions()).toBe(2);
  // Totals from before it do not count it, so it is added.
  relay.read({
    rows: [
      conversationRow(CHANNEL, { preview: hex("e"), createdAt: 1796742950 }),
    ],
    totals: totals({ channel: 1, mention: 2 }),
    marker: "103.0",
  });
  await during(hex("f"), 1796743000);
  expect(mentions()).toBe(3);
});

/** Answers a `since` read from the page scripted for its marker, whenever
 * asked; `asked` lists the markers read. Other requests go on to the relay. */
function sinceRelay(
  relay: ReturnType<typeof scriptedRelay>,
  pages: Record<string, unknown>,
) {
  const request = relay.host.request;
  const asked: string[] = [];
  relay.host.request = async (path, body, signal) => {
    const since = /since=([0-9.]+)/.exec(path)?.[1];
    const page = body === undefined && since ? pages[since] : undefined;
    if (!page) return request(path, body, signal);
    asked.push(since as string);
    return new Response(JSON.stringify(page));
  };
  return asked;
}

const mark = {
  type: "mark_through",
  target: { channelId: CHANNEL },
  messageId: hex("a"),
} as const;

test("a write answered after a read moved the marker is read again from where it was sent", async () => {
  const { relay, store, storage } = loaded();
  await store.sync();
  store.settleCarryover();
  const row = () => store.snapshot().rows.get(`channel:${CHANNEL}`);
  // The write is answered with the read copy of an old, quiet conversation.
  const writes = holdWrites(relay);
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  const sending = store.send([mark]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  // Meanwhile another device flagged it unread, and a read saved that under
  // a newer marker, after which nothing newer touches the row.
  const flagged = conversationRow(CHANNEL);
  const asked = sinceRelay(relay, {
    "100.5": {
      rows: [flagged],
      totals: totals({ channel: 1 }),
      marker: "101.0",
    },
    "101.0": { rows: [], totals: null, marker: "101.0" },
  });
  const reading = store.sync();
  await vi.waitFor(() =>
    expect(storage.value).toMatchObject({ marker: "101.0" }),
  );
  const reads = holdReads(relay);
  writes.release();
  await sending;
  // What is saved now restarts from the marker the write was sent at.
  const saved = JSON.parse(JSON.stringify(storage.value));
  expect(saved).toMatchObject({ marker: "100.5" });
  const later = scriptedRelay();
  const redelivered = sinceRelay(later, {
    "100.5": {
      rows: [flagged],
      totals: totals({ channel: 1 }),
      marker: "101.0",
    },
  });
  const restarted = createActivityStore({
    host: later.host,
    storage: memoryStorage(saved),
  });
  await restarted.sync();
  expect(redelivered).toEqual(["100.5"]);
  expect(restarted.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(
    true,
  );
  // The running store reads again too, and the flag comes back.
  reads.release();
  await reading;
  expect(asked).toEqual(["100.5", "100.5"]);
  expect(row()?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);
});

test("a write sent while page one loads, answered after it, reads page one again", async () => {
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  store.clear();
  const old = conversationRow(DM, { kind: "dm", unread: false });
  const flagged = conversationRow(DM, { kind: "dm" });
  const writes = holdWrites(relay);
  relay.write(applied(1, [old]));
  const sending = store.send([
    { type: "mark_through", target: { channelId: DM }, messageId: hex("a") },
  ]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  // The POST commits, another device flags the DM, and page one lists the
  // flag under a marker past it before the POST's answer lands.
  relay.read(firstPage([flagged], { marker: "101.0" }));
  void store.sync();
  // The held mark shows over the flag meanwhile; the read installs anyway.
  await vi.waitFor(() => expect(relay.reads()).toHaveLength(2));
  relay.read(firstPage([flagged], { marker: "102.0" }));
  writes.release();
  await sending;
  await vi.waitFor(() =>
    expect(relay.reads().map((read) => read.path)).toEqual([
      "/me/activity?limit=500",
      "/me/activity?limit=500",
      "/me/activity?limit=500",
    ]),
  );
  await vi.waitFor(() =>
    expect(store.snapshot().rows.get(`dm:${DM}`)?.unread).toBe(true),
  );
});

test("a write answered while a read is in flight lands over what the read returns", async () => {
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  const asked = sinceRelay(relay, {
    "100.5": { rows: [], totals: null, marker: "101.0" },
  });
  const reads = holdReads(relay);
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  const reading = store.sync();
  await vi.waitFor(() => expect(reads.waiting()).toBe(true));
  const sending = store.send([mark]);
  await vi.waitFor(() => expect(relay.writes()).toHaveLength(1));
  // Every read is held, the one that follows too.
  await vi.waitFor(() => {
    reads.release();
    expect(asked).toHaveLength(2);
  });
  await Promise.all([reading, sending]);
  // The read returned nothing and installed the list it started from; the
  // write's row is not lost under it, and a read from before follows.
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
  expect(asked).toEqual(["100.5", "100.5"]);
});

test("a held mark does not hide a message that arrives after it", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  const row = (id: string) => store.snapshot().rows.get(id);
  // The carryover has not settled, so the mark is held and shown.
  void store.send([
    {
      type: "mark_through",
      target: { channelId: CHANNEL },
      messageId: hex("a"),
    },
  ]);
  expect(row(`channel:${CHANNEL}`)?.unread).toBe(false);
  // A newer message arrives live.
  store.observe(live(hex("c"), 1796742900));
  expect(row(`channel:${CHANNEL}`)?.unread).toBe(true);
  // A read that returns a newer preview for the marked row shows it too.
  relay.read({
    rows: [
      { ...conversationRow(CHANNEL), preview: preview(hex("d"), 1796743000) },
    ],
    totals: totals({ channel: 1 }),
    marker: "101.0",
  });
  await store.sync();
  expect(row(`channel:${CHANNEL}`)?.unread).toBe(true);
});

test("a held mark does not cover a message that arrives after it with an older stamp", async () => {
  // Marked through A (stamped 100), then another device's B (stamped 99)
  // arrives: the relay orders by arrival, so B is unread.
  const { store } = loaded([
    conversationRow(CHANNEL, { preview: hex("a"), createdAt: 100 }),
  ]);
  await store.sync();
  void store.send(
    [
      {
        type: "mark_through",
        target: { channelId: CHANNEL },
        messageId: hex("a"),
      },
    ],
    () => 100,
  );
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
  store.observe(live(hex("b"), 99));
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(true);
});

test("a held mark through an older message leaves the row's newer preview unread", async () => {
  // Scrolled up: the row shows hex("a") at 1796742805, and the reader marks
  // through an earlier message.
  const { store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  void store.send(
    [
      {
        type: "mark_through",
        target: { channelId: CHANNEL },
        messageId: hex("9"),
      },
    ],
    () => 1796742700,
  );
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(true);
});

test("a held mark made before its row is listed reads the row once it arrives", async () => {
  // The marked message (an agents message, say) is newer than the preview
  // page one brings.
  const relay = scriptedRelay();
  const store = createActivityStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  void store.send(
    [
      {
        type: "mark_through",
        target: { channelId: CHANNEL },
        messageId: hex("9"),
      },
    ],
    () => 1796742900,
  );
  relay.read(firstPage([conversationRow(CHANNEL)]));
  await store.sync();
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(false);
});

const preview = (id: string, createdAt: number) => ({
  id,
  pubkey: OTHER,
  created_at: createdAt,
});

test("a read does not keep a phantom unread DM or drop a live one", async () => {
  const dm = (unread: boolean) => conversationRow(DM, { kind: "dm", unread });
  const relay = scriptedRelay();
  relay.read(firstPage([dm(true)], { totals: totals({ dm: 1 }) }));
  const store = createActivityStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  const reads = holdReads(relay);
  const during = (message: ReturnType<typeof live>) =>
    readDuring(store, reads, { ...message, channelId: DM });
  const state = () => ({
    unread: store.snapshot().rows.get(`dm:${DM}`)?.unread,
    dm: store.snapshot().totals?.dm,
  });
  // Your own reply during a read answered from before it, which carries
  // another change: the DM is read, with no phantom unread in the total.
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: false })],
    totals: totals({ dm: 1 }),
    marker: "101.0",
  });
  await during({ ...live(hex("e"), 1796743000), pubkey: ME, own: true });
  expect(state()).toEqual({ unread: false, dm: 0 });
  // Then a DM that arrives during a read answered from before it is neither
  // lost from the row nor the total.
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: false })],
    totals: totals({ dm: 0 }),
    marker: "102.0",
  });
  await during(live(hex("c"), 1796743100));
  expect(state()).toEqual({ unread: true, dm: 1 });
});

test("Clear cache forgets the saved list and marks but keeps the carryover and mute flags", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });
  const origin = "wss://relay.example";
  const storage = browserActivityStorage(relayPartition(origin, ME));
  const purge = () =>
    purgeRelayCache(origin, ME, (name, work) =>
      name === "relay activity list" ? work() : Promise.resolve(),
    );
  storage.save({
    v: 1,
    marker: "100.5",
    rows: [conversationRow(CHANNEL)],
    totals: totals({ channel: 1 }),
  });
  storage.flags.save({ v: 1, carried: true, mutesMoved: false });
  const marks = { v: 1, windows: { other: [{ type: "mark_read" }] } };
  storage.intents.save(marks);
  await purge();
  expect(storage.load()).toBe(null);
  expect(storage.intents.load()).toBe(null);
  expect(storage.flags.load()).toEqual({
    v: 1,
    carried: true,
    mutesMoved: false,
  });
  // Erasing the partition forgets the flags and any marks saved since.
  storage.intents.save(marks);
  purgeActivityStorage(relayPartition(origin, ME));
  expect(values.size).toBe(0);
});

test("Clear cache and a partition erase report a key that could not be removed", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {
      throw new Error("blocked");
    },
  });
  expect(() => forgetActivityList("partition")).toThrow("blocked");
  expect(() => purgeActivityStorage("partition")).toThrow("blocked");
  // With no storage at all there is nothing to forget.
  vi.stubGlobal("localStorage", undefined);
  expect(() => forgetActivityList("partition")).not.toThrow();
  expect(() => purgeActivityStorage("partition")).not.toThrow();
});

const markUnread = {
  type: "mark_unread",
  target: { channelId: CHANNEL },
} as const;

/** The saved form of `markUnread`: its wire and when it was made. */
const savedUnread = {
  type: "mark_unread",
  target: { channel_id: CHANNEL },
  at: expect.any(Number),
};

/** Each window's saved marks. */
const windowsOf = (storage: { intents: { value: unknown } }) =>
  ((storage.intents.value as { windows?: Record<string, unknown[]> })
    ?.windows ?? {}) as Record<string, unknown[]>;

test("a second window's list save keeps a mark the first never saw answered", async () => {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const first = createActivityStore({ host: relay.host, storage });
  const second = createActivityStore({ host: relay.host, storage });
  await first.sync();
  await second.sync();
  first.settleCarryover();
  // Offline: the first window's write gets no answer.
  await first.send([markUnread]);
  // The second window's focus read saves the list over the same key, and
  // its own mark comes and goes from the saved marks.
  relay.read({ rows: [], totals: null, marker: "101.0" });
  await second.sync();
  second.settleCarryover();
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "102.0" });
  await second.send([
    { type: "mark_read", target: { channelId: DM }, messageId: hex("b") },
  ]);
  first.dispose();
  second.dispose();

  const again = scriptedRelay();
  const restarted = createActivityStore({ host: again.host, storage });
  expect(restarted.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(
    true,
  );
  again.read({ rows: [], marker: "103.0" });
  again.write(applied(1));
  again.read({ rows: [], marker: "104.0" });
  await restarted.sync();
  await vi.waitFor(() =>
    expect(again.writes()[0]?.body).toEqual({
      intents: [{ type: "mark_unread", target: { channel_id: CHANNEL } }],
    }),
  );
});

test("a mark the relay never answered survives a restart and is sent again", async () => {
  const { store, storage } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.settleCarryover();
  // Offline: the write gets no answer.
  await store.send([markUnread]);
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(true);
  // The list record is the relay's; the owed mark is saved apart from it,
  // under this window.
  expect(storage.value).toEqual({
    v: 1,
    marker: "100.5",
    rows: [expect.objectContaining({ id: CHANNEL, unread: false })],
    totals: expect.anything(),
  });
  expect(Object.values(windowsOf(storage))).toEqual([[savedUnread]]);
  store.dispose();

  const again = scriptedRelay();
  const restarted = createActivityStore({ host: again.host, storage });
  // The saved relay row is read; the owed mark still shows over it.
  expect(restarted.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(
    true,
  );
  again.read({ rows: [], marker: "101.0" });
  again.write(applied(1, [conversationRow(CHANNEL, { unread: true })]));
  again.read({ rows: [], marker: "102.0" });
  await restarted.sync();
  await vi.waitFor(() => expect(again.writes()).toHaveLength(1));
  expect(again.writes()[0]?.body).toEqual({
    intents: [{ type: "mark_unread", target: { channel_id: CHANNEL } }],
  });
  await vi.waitFor(() => expect(storage.intents.value).toBeUndefined());
});

test("a restored mark does not cover a message a read saved as the preview after it", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(CHANNEL, { preview: hex("a"), createdAt: 100 }),
  ]);
  await store.sync();
  store.settleCarryover();
  const writes = holdWrites(relay);
  void store.send([mark], () => 100);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  // B arrives and a read saves it as the row's preview while A's write is
  // still out.
  relay.read({
    rows: [conversationRow(CHANNEL, { preview: hex("b"), createdAt: 200 })],
    totals: totals({ channel: 1 }),
    marker: "101.0",
  });
  // The read waits for the held write before it settles; its save does not.
  void store.sync();
  await vi.waitFor(() =>
    expect(storage.value).toMatchObject({ marker: "101.0" }),
  );
  expect(store.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(true);
  const saved = JSON.parse(JSON.stringify(storage.value));
  const marks = JSON.parse(JSON.stringify(storage.intents.value));
  expect(Object.values(windowsOf(storage)).flat()).toHaveLength(1);
  // A restart before the write is answered still shows B unread.
  const restarted = createActivityStore({
    host: scriptedRelay().host,
    storage: memoryStorage(saved, undefined, marks),
  });
  expect(restarted.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(
    true,
  );
  writes.release();
});

test("a mark held before any list has loaded is saved and sent after the carryover on restart", async () => {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  const store = createActivityStore({ host: relay.host, storage });
  void store.send([markUnread]);
  expect(storage.value).toBeUndefined();
  expect(Object.values(windowsOf(storage))).toEqual([[savedUnread]]);
  store.dispose();

  const restarted = createActivityStore({ host: relay.host, storage });
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  relay.write(applied(1));
  await restarted.sync();
  expect(relay.writes()).toEqual([]);
  expect(restarted.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(
    true,
  );
  restarted.settleCarryover();
  await vi.waitFor(() => expect(relay.writes()).toHaveLength(1));
  await vi.waitFor(() => expect(storage.intents.value).toBeUndefined());
});

test("clear drops the marks still owed", async () => {
  const { store, storage } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.settleCarryover();
  await store.send([markUnread]);
  store.clear();
  expect(storage.value).toBeUndefined();
  const restarted = createActivityStore({
    host: scriptedRelay().host,
    storage,
  });
  expect(restarted.snapshot().rows.size).toBe(0);
});

test("retain drops the rows of a channel the viewer lost, from memory and disk, for a read already in flight too", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(CHANNEL),
    threadRow(ROOT, CHANNEL),
    conversationRow(DM, { kind: "dm", unread: false }),
  ]);
  await store.sync();
  const reads = holdReads(relay);
  relay.read({
    rows: [conversationRow(CHANNEL), threadRow(ROOT, CHANNEL)],
    marker: "101.0",
  });
  const reading = store.sync();
  await vi.waitFor(() => expect(reads.waiting()).toBe(true));
  // Live, as the session's access check is.
  let lost = true;
  store.retain((id) => !lost || id !== CHANNEL);
  expect([...store.snapshot().rows.keys()]).toEqual([`dm:${DM}`]);
  expect(store.snapshot().totals).toEqual(totals());
  // Nothing is saved: a restart reads page one, as the store does next.
  expect(storage.value).toBeUndefined();
  // The store reads page one after the loss: a `since` read would never
  // send a dropped row again. The relay lists the channel once more, as
  // after a grant back.
  relay.read(
    firstPage([conversationRow(CHANNEL), conversationRow(DM, { kind: "dm" })], {
      marker: "102.0",
    }),
  );
  reads.release();
  await vi.waitFor(() => expect(reads.waiting()).toBe(true));
  expect([...store.snapshot().rows.keys()]).toEqual([`dm:${DM}`]);
  expect(storage.value).toBeUndefined();
  // Granted back: a read begun after the loss is the relay's word again.
  lost = false;
  reads.release();
  await reading;
  expect(relay.reads().at(-1)?.path).toBe("/me/activity?limit=500");
  expect(store.snapshot().rows.has(`channel:${CHANNEL}`)).toBe(true);
});

test("retain before a read's first answer keeps it from installing a lost channel the list never held", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(DM, { kind: "dm", unread: false }),
  ]);
  await store.sync();
  const reads = holdReads(relay);
  relay.read({
    rows: [conversationRow(CHANNEL), threadRow(ROOT, CHANNEL)],
    marker: "101.0",
  });
  const reading = store.sync();
  await vi.waitFor(() => expect(reads.waiting()).toBe(true));
  // The roster drops CHANNEL before the read answers; nothing of it is
  // loaded yet.
  store.retain((id) => id !== CHANNEL);
  reads.release();
  await reading;
  expect([...store.snapshot().rows.keys()]).toEqual([`dm:${DM}`]);
  expect(JSON.stringify(storage.value ?? null)).not.toContain(CHANNEL);
  // Nothing the list held was lost: no page one now. The dropped channel
  // is remembered only in memory, so a restart reads page one.
  expect(relay.reads()).toHaveLength(2);
  expect(storage.value).toBeUndefined();
});

test("an access change that loses nothing here keeps the saved list and its marker, even with a read in flight", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(DM, { kind: "dm", unread: false }),
  ]);
  await store.sync();
  const reads = holdReads(relay);
  relay.read({ rows: [], marker: "101.0" });
  const reading = store.sync();
  await vi.waitFor(() => expect(reads.waiting()).toBe(true));
  store.retain(() => true);
  expect(storage.value).toMatchObject({ marker: "100.5" });
  reads.release();
  await reading;
  relay.read({ rows: [], marker: "102.0" });
  const next = store.sync();
  await vi.waitFor(() => expect(reads.waiting()).toBe(true));
  reads.release();
  await next;
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
    "/me/activity?since=100.5",
    "/me/activity?since=101.0",
  ]);
});

test("retain keeps a write in flight from restoring a lost channel's row, and stops resending its marks", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.settleCarryover();
  const writes = holdWrites(relay);
  relay.write({
    outcomes: [{ status: "unknown", retryable: true }],
    rows: [conversationRow(CHANNEL, { unread: true })],
  });
  const sending = store.send([markUnread]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  relay.read(firstPage([]));
  store.retain(() => false);
  expect(store.snapshot().rows.size).toBe(0);
  writes.release();
  await sending;
  expect(store.snapshot().rows.size).toBe(0);
  expect(JSON.stringify(storage.value ?? null)).not.toContain(CHANNEL);
});

test("retain keeps an owed retry in flight from coming back owed", async () => {
  vi.useFakeTimers();
  const { relay, store, storage } = loaded([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.settleCarryover();
  const unknown = { outcomes: [{ status: "unknown", retryable: true }] };
  relay.write(unknown);
  relay.read({ rows: [], marker: "101.0" });
  const writes = holdWrites(relay);
  const sending = store.send([markUnread]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  writes.release();
  await sending;
  // The retry follows the read the send asked for.
  relay.write(unknown);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  relay.read(firstPage([]));
  store.retain(() => false);
  writes.release();
  await vi.waitFor(() =>
    expect(relay.reads().at(-1)?.path).toBe("/me/activity?limit=500"),
  );
  expect(storage.intents.value).toBeUndefined();
});

test("retain drops a held mark for a lost channel, so the carryover sends none", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    conversationRow(DM, { kind: "dm" }),
  ]);
  await store.sync();
  const sending = store.send([markUnread]);
  relay.read(firstPage([conversationRow(DM, { kind: "dm" })]));
  store.retain((id) => id !== CHANNEL);
  store.settleCarryover();
  await sending;
  expect(relay.writes()).toEqual([]);
});

test("retain stops a mark queued behind a write for a lost channel, and its echoed row stays out", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    conversationRow(DM, { kind: "dm", unread: false }),
  ]);
  await store.sync();
  store.settleCarryover();
  const writes = holdWrites(relay);
  const dmUnread = { type: "mark_unread", target: { channelId: DM } } as const;
  relay.write(applied(1));
  const first = store.send([dmUnread]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  // Queued behind the first write: a mark on each.
  const second = store.send([markUnread, dmUnread]);
  // Taken for sending, and waiting behind the first write.
  await new Promise((settled) => setTimeout(settled, 0));
  relay.read(firstPage([conversationRow(DM, { kind: "dm" })]));
  store.retain((id) => id !== CHANNEL);
  // The relay echoes the lost channel's row all the same.
  relay.write(
    applied(1, [
      conversationRow(CHANNEL, { unread: true }),
      conversationRow(DM, { kind: "dm", unread: true }),
    ]),
  );
  relay.read({ rows: [], marker: "101.0" });
  writes.release();
  await first;
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  writes.release();
  await second;
  expect(JSON.stringify(relay.writes())).not.toContain(CHANNEL);
  expect(store.snapshot().rows.has(`channel:${CHANNEL}`)).toBe(false);
  expect(JSON.stringify(storage.value ?? null)).not.toContain(CHANNEL);
});

test("a relay page longer than the contract allows fails the read", async () => {
  const { relay, store } = loaded();
  await store.sync();
  const many = Array.from({ length: 1_001 }, (_, index) =>
    threadRow(index.toString(16).padStart(64, "0"), CHANNEL),
  );
  relay.read({ rows: many, totals: totals(), marker: "101.0" });
  await store.sync();
  expect(store.snapshot().status).toBe("stale");
  expect(store.snapshot().rows.size).toBe(2);
});

test("the list keeps at most 5,000 rows, dropping read rows first, oldest first", async () => {
  const relay = scriptedRelay();
  const thread = (index: number, unread: boolean) => ({
    ...threadRow(index.toString(16).padStart(64, "0"), CHANNEL, { unread }),
    at: 1_000 + index,
  });
  // Ten full pages fill the list to the cap.
  for (let page = 0; page < 10; page++)
    relay.read({
      rows: Array.from({ length: 500 }, (_, offset) =>
        thread(page * 500 + offset, false),
      ),
      totals: page ? null : totals(),
      next: page < 9 ? `cursor${page}` : null,
      marker: page ? null : "100.5",
    });
  const store = createActivityStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  expect(store.snapshot().rows.size).toBe(5_000);
  // A `since` read brings ten more unread threads: the ten oldest read go.
  relay.read({
    rows: Array.from({ length: 10 }, (_, index) => thread(9_000 + index, true)),
    marker: "101.0",
  });
  await store.sync();
  const { rows } = store.snapshot();
  expect(rows.size).toBe(5_000);
  expect(rows.has(`thread:${(0).toString(16).padStart(64, "0")}`)).toBe(false);
  expect(rows.has(`thread:${(9).toString(16).padStart(64, "0")}`)).toBe(false);
  expect(rows.has(`thread:${(10).toString(16).padStart(64, "0")}`)).toBe(true);
  expect(
    rows.get(`thread:${(9_000).toString(16).padStart(64, "0")}`)?.unread,
  ).toBe(true);
});

test("a removed channel drops each of its threads in one pass, however many entries repeat it", async () => {
  const relay = scriptedRelay();
  const thread = (index: number) =>
    threadRow(index.toString(16).padStart(64, "0"), CHANNEL);
  for (let page = 0; page < 5; page++)
    relay.read({
      rows: Array.from({ length: 1_000 }, (_, offset) =>
        thread(page * 1_000 + offset),
      ),
      totals: page ? null : totals(),
      next: page < 4 ? `cursor${page}` : null,
      marker: page ? null : "100.5",
    });
  const store = createActivityStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  relay.read({
    rows: [],
    removed: Array.from({ length: 1_000 }, (_, index) => ({
      kind: "channel",
      id: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
    })),
    marker: "101.0",
  });
  // Each scan of the rows is one Map iteration: one pass, not one per entry.
  const iterate = Map.prototype[Symbol.iterator];
  let scans = 0;
  vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (
    this: Map<unknown, unknown>,
  ) {
    if (this.size >= 5_000) scans++;
    return iterate.call(this);
  });
  await store.sync();
  vi.restoreAllMocks();
  expect(store.snapshot().rows.size).toBe(5_000);
  expect(scans).toBeLessThan(20);
});

test("marks that fail to save over quota are saved once storage has room", async () => {
  const storage = memoryStorage();
  let full = true;
  const save = storage.intents.save;
  storage.intents.save = (value) => (full ? false : save(value));
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const store = createActivityStore({ host: relay.host, storage });
  await store.sync();
  store.settleCarryover();
  // Offline: the write gets no answer, and the save fails.
  await store.send([markUnread]);
  expect(storage.intents.value).toBeUndefined();
  full = false;
  // The next change saves them.
  store.observe({
    channelId: CHANNEL,
    id: hex("c"),
    pubkey: OTHER,
    createdAt: 1796742900,
    broadcast: false,
    agents: false,
    own: false,
  });
  expect(Object.values(windowsOf(storage))).toEqual([[savedUnread]]);
});

test("flags that fail to save over quota are saved once storage has room, and the move does not run again", async () => {
  const storage = memoryStorage();
  let full = true;
  const save = storage.flags.save;
  storage.flags.save = (value) => (full ? false : save(value));
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const store = createActivityStore({ host: relay.host, storage });
  await store.sync();
  store.settleCarryover();
  // Settled in memory, so nothing carries again this session, but unsaved.
  expect(store.snapshot().carried).toBe(true);
  expect(storage.flags.value).toBeUndefined();
  full = false;
  // The next read saves them.
  relay.read({ rows: [], totals: null, marker: "101.0" });
  await store.sync();
  expect(storage.flags.value).toEqual({
    v: 1,
    carried: true,
    mutesMoved: false,
  });
  // A restart from them does not carry again.
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const restarted = createActivityStore({ host: relay.host, storage });
  expect(restarted.snapshot().carried).toBe(true);
});

test("rows a write answers with are trimmed to the list's cap, read ones first", async () => {
  const relay = scriptedRelay();
  const thread = (index: number, unread: boolean) => ({
    ...threadRow(index.toString(16).padStart(64, "0"), CHANNEL, { unread }),
    at: 1_000 + index,
  });
  for (let page = 0; page < 10; page++)
    relay.read({
      rows: Array.from({ length: 500 }, (_, offset) =>
        thread(page * 500 + offset, false),
      ),
      totals: page ? null : totals(),
      next: page < 9 ? `cursor${page}` : null,
      marker: page ? null : "100.5",
    });
  const store = createActivityStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  store.settleCarryover();
  expect(store.snapshot().rows.size).toBe(5_000);
  relay.write(
    applied(
      1,
      Array.from({ length: 10 }, (_, index) => thread(9_000 + index, true)),
    ),
  );
  await store.send([markUnread]);
  const { rows } = store.snapshot();
  expect(rows.size).toBe(5_000);
  expect(rows.has(`thread:${(0).toString(16).padStart(64, "0")}`)).toBe(false);
  expect(rows.has(`thread:${(9).toString(16).padStart(64, "0")}`)).toBe(false);
  expect(rows.has(`thread:${(10).toString(16).padStart(64, "0")}`)).toBe(true);
  expect(
    rows.get(`thread:${(9_000).toString(16).padStart(64, "0")}`)?.unread,
  ).toBe(true);
});

test("a list too big to save frees its key, so a restart reads page one", async () => {
  const storage = memoryStorage({
    v: 1,
    marker: "1.0",
    rows: [],
    totals: null,
  });
  storage.save = () => false;
  const relay = scriptedRelay();
  relay.read({ rows: [], marker: "100.5" });
  const store = createActivityStore({ host: relay.host, storage });
  await store.sync();
  expect(storage.value).toBeUndefined();
});

/** Windows of one partition sharing `localStorage` and this runtime's Web
 * Locks, as a browser's windows do. */
function sharedWindows() {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });
  const scope = relayPartition(`wss://${crypto.randomUUID()}.example`, ME);
  return Object.assign(() => browserActivityStorage(scope), { scope });
}

/** Holds the partition's adoption lock, as a window stalled mid-adoption
 * would, until `release`. */
async function stallAdoption(scope: string) {
  let release = () => {};
  const held = new Promise<void>((granted) => {
    void navigator.locks.request(
      `buzz-activity-adopt:${scope}`,
      () =>
        new Promise<void>((done) => {
          release = done;
          granted();
        }),
    );
  });
  await held;
  return () => release();
}

const unreadBody = {
  intents: [{ type: "mark_unread", target: { channel_id: CHANNEL } }],
};

/** A first window whose mark is in flight, unanswered, and a second window
 * opened beside it. `at` sets each window's clock: marks carry the time they
 * were made. */
async function twoWindows({
  mark = markUnread,
  at = [Date.now(), Date.now()],
}: {
  mark?: ReadIntent;
  at?: readonly [number, number];
} = {}) {
  const open = sharedWindows();
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const first = createActivityStore({
    host: relay.host,
    storage: open(),
    now: () => at[0],
  });
  await first.sync();
  first.settleCarryover();
  const writes = holdWrites(relay);
  void first.send([mark]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  const other = scriptedRelay();
  other.read({ rows: [], marker: "101.0" });
  const second = createActivityStore({
    host: other.host,
    storage: open(),
    now: () => at[1],
  });
  await second.sync();
  await adoption();
  return { first, open, other, second };
}

/** Long enough for a start's adoption to run. */
const adoption = () => new Promise((done) => setTimeout(done, 20));

const markThrough = {
  type: "mark_through",
  target: { channelId: CHANNEL },
  messageId: hex("a"),
} as const;

test("a window opened while another runs never resends its marks, even after it closes", async () => {
  const open = sharedWindows();
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const first = createActivityStore({ host: relay.host, storage: open() });
  await first.sync();
  first.settleCarryover();
  // Offline: the first window's mark is saved, unanswered.
  const writes = holdWrites(relay);
  relay.write(applied(1));
  relay.read({ rows: [], marker: "101.0" });
  const sending = first.send([markUnread]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  // A second window opens and closes before anything is answered.
  const other = scriptedRelay();
  other.read({ rows: [], marker: "101.0" });
  const second = createActivityStore({ host: other.host, storage: open() });
  await second.sync();
  await adoption();
  second.dispose();
  // The first window's mark lands, then the person reads the channel.
  writes.release();
  await sending;
  relay.write(applied(1));
  relay.read({ rows: [], marker: "102.0" });
  const reading = first.send([markThrough]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  writes.release();
  await reading;
  first.dispose();
  // A restart has nothing left to send.
  const again = scriptedRelay();
  again.read({ rows: [], marker: "103.0" });
  const restarted = createActivityStore({ host: again.host, storage: open() });
  await restarted.sync();
  await adoption();
  expect(other.writes()).toEqual([]);
  expect(again.writes()).toEqual([]);
});

test("a window that closed with a mark unanswered hands it to the next start", async () => {
  const open = sharedWindows();
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const first = createActivityStore({ host: relay.host, storage: open() });
  await first.sync();
  first.settleCarryover();
  const writes = holdWrites(relay);
  void first.send([markUnread]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  first.dispose();
  const again = scriptedRelay();
  again.read({ rows: [], marker: "101.0" });
  again.write(applied(1));
  again.read({ rows: [], marker: "102.0" });
  const restarted = createActivityStore({ host: again.host, storage: open() });
  // Asked for before the adoption lands: the adopted mark shows over the
  // saved row, and goes out once adopted.
  await restarted.sync();
  await vi.waitFor(() =>
    expect(restarted.snapshot().rows.get(`channel:${CHANNEL}`)?.unread).toBe(
      true,
    ),
  );
  await vi.waitFor(() =>
    expect(again.writes().map((request) => request.body)).toEqual([
      { intents: [{ type: "mark_unread", target: { channel_id: CHANNEL } }] },
    ]),
  );
});

test("a mark made while a start adopts a closed window's marks goes after them", async () => {
  const open = sharedWindows();
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const first = createActivityStore({ host: relay.host, storage: open() });
  await first.sync();
  first.settleCarryover();
  const writes = holdWrites(relay);
  void first.send([markUnread]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  first.dispose();
  const again = scriptedRelay();
  again.write(applied(2));
  again.read({ rows: [], marker: "101.0" });
  const restarted = createActivityStore({ host: again.host, storage: open() });
  await restarted.send([markThrough]);
  expect(again.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "mark_unread", target: { channel_id: CHANNEL } },
        {
          type: "mark_through",
          target: { channel_id: CHANNEL },
          message_id: hex("a"),
        },
      ],
    },
  ]);
});

test("a read with no closed window's marks to take leaves the saved marks alone", async () => {
  const { other, second } = await twoWindows();
  const saved = vi.spyOn(localStorage, "setItem");
  other.read({ rows: [], marker: "102.0" });
  await second.sync();
  await adoption();
  const intentSaves = saved.mock.calls.filter(([key]) =>
    key.startsWith("buzz-activity-intents-v1:"),
  );
  expect(intentSaves).toEqual([]);
});

test("a window that closes while another runs hands its unanswered mark to the other's next read", async () => {
  const { first, other, second } = await twoWindows();
  expect(other.writes()).toEqual([]);
  first.dispose();
  await adoption();
  other.write(applied(1));
  other.read({ rows: [], marker: "102.0" });
  await second.sync();
  await vi.waitFor(() =>
    expect(other.writes().map((request) => request.body)).toEqual([unreadBody]),
  );
});

test("a closed window's mark gives way to one the running window made since for the same conversation", async () => {
  const { first, other, second } = await twoWindows();
  other.write(applied(1));
  other.read({ rows: [], marker: "102.0" });
  await second.send([markThrough]);
  first.dispose();
  await adoption();
  other.read({ rows: [], marker: "103.0" });
  await second.sync();
  await adoption();
  expect(other.writes().map((request) => request.body)).toEqual([
    { intents: [intentWire(markThrough)] },
  ]);
});

test("a closed window's read of a later message is sent beside this window's read of an earlier one", async () => {
  const { first, other, second } = await twoWindows({
    mark: { ...markThrough, messageId: hex("c") },
  });
  other.write(applied(1));
  other.read({ rows: [], marker: "102.0" });
  await second.send([markThrough]);
  first.dispose();
  await adoption();
  other.write(applied(1));
  other.read({ rows: [], marker: "103.0" });
  await second.sync();
  await vi.waitFor(() =>
    expect(other.writes().map((request) => request.body)).toEqual([
      { intents: [intentWire(markThrough)] },
      { intents: [intentWire({ ...markThrough, messageId: hex("c") })] },
    ]),
  );
});

test("a closed window's newer Mark as unread is sent after this window's older read", async () => {
  const { first, other, second } = await twoWindows({ at: [2_000, 1_000] });
  other.write(applied(1));
  other.read({ rows: [], marker: "102.0" });
  await second.send([markThrough]);
  first.dispose();
  await adoption();
  other.write(applied(1));
  other.read({ rows: [], marker: "103.0" });
  await second.sync();
  await vi.waitFor(() =>
    expect(other.writes().map((request) => request.body)).toEqual([
      { intents: [intentWire(markThrough)] },
      unreadBody,
    ]),
  );
});

test("a mark queued here gives way to a closed window's newer conflicting one", async () => {
  const { first, other, second } = await twoWindows({ at: [2_000, 1_000] });
  const writes = holdWrites(other);
  const dmMark = {
    type: "mark_unread",
    target: { channelId: DM },
  } as const;
  // One write in flight, so the read of the channel queues behind it, unsent.
  void second.send([dmMark]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  void second.send([markThrough]);
  first.dispose();
  await adoption();
  other.read({ rows: [], marker: "102.0" });
  other.write(applied(1));
  other.write(applied(1));
  void second.sync();
  await adoption();
  await vi.waitFor(() => {
    writes.release();
    expect(other.writes().map((request) => request.body)).toEqual([
      { intents: [intentWire(dmMark)] },
      unreadBody,
    ]);
  });
});

/** A window that closes with `mark`, made at `at`, unanswered. */
async function closesOwing(
  open: ReturnType<typeof sharedWindows>,
  mark: ReadIntent,
  at: number,
) {
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const store = createActivityStore({
    host: relay.host,
    storage: open(),
    now: () => at,
  });
  await store.sync();
  store.settleCarryover();
  const writes = holdWrites(relay);
  void store.send([mark]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  store.dispose();
}

test("a mark an older build saved with no time is still sent on a start, and dropped after a clear", async () => {
  const legacy = {
    v: 1,
    windows: {
      old: [{ type: "mark_unread", target: { channel_id: CHANNEL } }],
    },
  };
  const start = async (clearFirst: boolean) => {
    const open = sharedWindows();
    localStorage.setItem(
      `buzz-activity-intents-v1:${open.scope}`,
      JSON.stringify(legacy),
    );
    const relay = scriptedRelay();
    relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
    const store = createActivityStore({ host: relay.host, storage: open() });
    if (clearFirst) store.clear();
    relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
    relay.write(applied(1));
    relay.read({ rows: [], marker: "101.0" });
    await store.sync();
    store.settleCarryover();
    await adoption();
    return relay.writes().map((request) => request.body);
  };
  expect(await start(false)).toEqual([unreadBody]);
  expect(await start(true)).toEqual([]);
});

test("after a clear, a mark another window made since is sent, and one it made before is not", async () => {
  const open = sharedWindows();
  const relay = scriptedRelay();
  let now = 1_000;
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const survivor = createActivityStore({
    host: relay.host,
    storage: open(),
    now: () => now,
  });
  await survivor.sync();
  survivor.settleCarryover();
  const before = { ...markUnread, target: { channelId: DM } };
  await closesOwing(open, before, 1_500);
  now = 2_000;
  survivor.clear();
  // Offline in another window, after the clear.
  await closesOwing(open, markUnread, 2_500);
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  relay.write(applied(1));
  relay.read({ rows: [], marker: "101.0" });
  await survivor.sync();
  await adoption();
  expect(relay.writes().map((request) => request.body)).toEqual([unreadBody]);
  // Dropped, not left for the next start.
  const again = scriptedRelay();
  again.read({ rows: [], marker: "102.0" });
  await createActivityStore({ host: again.host, storage: open() }).sync();
  await adoption();
  expect(again.writes()).toEqual([]);
});

test("a window whose lock is refused still sends its marks", async () => {
  vi.stubGlobal("navigator", {
    locks: {
      request: () => Promise.reject(new Error("SecurityError")),
      query: async () => ({}),
    },
  });
  const open = sharedWindows();
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const store = createActivityStore({ host: relay.host, storage: open() });
  await store.sync();
  store.settleCarryover();
  relay.write(applied(1));
  await store.send([markUnread]);
  expect(relay.writes().map((request) => request.body)).toEqual([unreadBody]);
});

test("a start waits only so long for its own window's lock", async () => {
  // A lock manager that never grants, honouring only an abort.
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, options: { signal?: AbortSignal }) =>
        new Promise((_granted, refused) =>
          options.signal?.addEventListener("abort", () =>
            refused(new Error("AbortError")),
          ),
        ),
      query: async () => ({}),
    },
  });
  const open = sharedWindows();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const store = createActivityStore({ host: relay.host, storage: open() });
  await store.sync();
  store.settleCarryover();
  relay.write(applied(1));
  const sending = store.send([markUnread]);
  await vi.advanceTimersByTimeAsync(ADOPT_WAIT_MS - 1);
  expect(relay.writes()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await sending;
  expect(relay.writes().map((request) => request.body)).toEqual([unreadBody]);
});

test("a start waits only so long for a stalled window's adoption", async () => {
  const open = sharedWindows();
  const release = await stallAdoption(open.scope);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const store = createActivityStore({ host: relay.host, storage: open() });
  await store.sync();
  store.settleCarryover();
  relay.write(applied(1));
  const sending = store.send([markUnread]);
  await vi.advanceTimersByTimeAsync(ADOPT_WAIT_MS - 1);
  expect(relay.writes()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await sending;
  expect(relay.writes().map((request) => request.body)).toEqual([unreadBody]);
  release();
});

test("a window cleared while it waits to adopt takes no closed window's marks", async () => {
  const open = sharedWindows();
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const first = createActivityStore({
    host: relay.host,
    storage: open(),
    now: () => 1_000,
  });
  await first.sync();
  first.settleCarryover();
  const writes = holdWrites(relay);
  void first.send([markUnread]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  first.dispose();
  const release = await stallAdoption(open.scope);
  const other = scriptedRelay();
  other.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const second = createActivityStore({
    host: other.host,
    storage: open(),
    now: () => 2_000,
  });
  second.clear();
  release();
  await second.sync();
  await adoption();
  expect(other.writes()).toEqual([]);
  // Dropped, not left for the next start.
  const again = scriptedRelay();
  again.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
  const restarted = createActivityStore({ host: again.host, storage: open() });
  await restarted.sync();
  await adoption();
  expect(again.writes()).toEqual([]);
});

test("rows a read dropped for a channel the roster lacked come back once it has it", async () => {
  let joined = false;
  const { relay, store } = loaded([conversationRow(DM, { kind: "dm" })]);
  await store.sync();
  store.retain((id) => joined || id !== CHANNEL);
  // Joined on another device: a `since` read brings the channel's row
  // before this roster has it.
  relay.read({ rows: [conversationRow(CHANNEL)], marker: "101.0" });
  await store.sync();
  expect(store.snapshot().rows.has(`channel:${CHANNEL}`)).toBe(false);
  joined = true;
  relay.read(
    firstPage([conversationRow(DM, { kind: "dm" }), conversationRow(CHANNEL)]),
  );
  await store.sync();
  expect(relay.reads().at(-1)?.path).toBe("/me/activity?limit=500");
  expect(store.snapshot().rows.has(`channel:${CHANNEL}`)).toBe(true);
});

test("retain drops a closed window's saved marks for a lost channel, so no start sends them", async () => {
  const { first, open, second } = await twoWindows();
  first.dispose();
  second.retain((id) => id !== CHANNEL);
  expect(
    localStorage.getItem(`buzz-activity-intents-v1:${open.scope}`),
  ).toBeNull();
  const again = scriptedRelay();
  again.read({ rows: [], marker: "102.0" });
  const third = createActivityStore({ host: again.host, storage: open() });
  await third.sync();
  await adoption();
  expect(again.writes()).toEqual([]);
});

test("retain keeps a running window's saved mark this build can't read", async () => {
  const open = sharedWindows();
  const key = `buzz-activity-intents-v1:${open.scope}`;
  const newer = { type: "mark_later", target: { channel_id: CHANNEL } };
  localStorage.setItem(
    key,
    JSON.stringify({
      v: 1,
      windows: { other: [newer, intentWire(markUnread)] },
    }),
  );
  // The other window still runs.
  let release = () => {};
  await new Promise<void>((held) => {
    void navigator.locks.request(
      `buzz-activity-window:${open.scope}:other`,
      () =>
        new Promise<void>((done) => {
          release = done;
          held();
        }),
    );
  });
  const relay = scriptedRelay();
  relay.read({ rows: [], marker: "101.0" });
  const store = createActivityStore({ host: relay.host, storage: open() });
  await adoption();
  store.retain((id) => id !== CHANNEL);
  expect(JSON.parse(localStorage.getItem(key) ?? "null")).toEqual({
    v: 1,
    windows: { other: [newer] },
  });
  release();
});

test("windows opened one after another while offline save each mark once", async () => {
  const open = sharedWindows();
  const intents = () =>
    Object.values(
      JSON.parse(
        localStorage.getItem(`buzz-activity-intents-v1:${open.scope}`) ??
          '{"windows":{}}',
      ).windows as Record<string, unknown[]>,
    ).flat();
  const mark = (id: string) => ({ ...markThrough, messageId: hex(id) });
  const windows = [];
  for (const id of ["a", "b", "c", "d"]) {
    const relay = scriptedRelay();
    relay.read(firstPage([conversationRow(CHANNEL, { unread: false })]));
    const store = createActivityStore({ host: relay.host, storage: open() });
    await store.sync();
    store.settleCarryover();
    const writes = holdWrites(relay);
    void store.send([mark(id)]);
    await vi.waitFor(() => expect(writes.waiting()).toBe(true));
    await adoption();
    windows.push(store);
  }
  // Each window saves its entry again with a second mark.
  for (const [index, store] of windows.entries())
    void store.send([mark(`e${index}`)]);
  await adoption();
  const saved = intents().map((wire) => JSON.stringify(wire));
  expect(saved).toHaveLength(8);
  expect(new Set(saved).size).toBe(8);
});

test("a read that starts after retain keeps out a channel retain refuses", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(DM, { kind: "dm" }),
  ]);
  await store.sync();
  store.retain((id) => id !== CHANNEL);
  // A lagging replica still lists the channel.
  relay.read({ rows: [conversationRow(CHANNEL)], marker: "101.0" });
  await store.sync();
  expect(store.snapshot().rows.has(`channel:${CHANNEL}`)).toBe(false);
  expect(JSON.stringify(storage.value ?? null)).not.toContain(CHANNEL);
});

test("a carry in flight when retain refuses its channel doesn't install the row it echoes", async () => {
  const { relay, store, storage } = loaded([
    conversationRow(DM, { kind: "dm" }),
  ]);
  await store.sync();
  const writes = holdWrites(relay);
  relay.write(applied(1, [conversationRow(CHANNEL)]));
  relay.read({ rows: [], marker: "101.0" });
  const carrying = store.carry([
    { type: "carry_unread", target: { channelId: CHANNEL } },
  ]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  store.retain((id) => id !== CHANNEL);
  writes.release();
  await carrying;
  expect(store.snapshot().rows.has(`channel:${CHANNEL}`)).toBe(false);
  expect(JSON.stringify(storage.value ?? null)).not.toContain(CHANNEL);
});

test("marks close together share the read that brings their totals", async () => {
  vi.useFakeTimers();
  const { relay, store } = loaded();
  await store.sync();
  store.settleCarryover();
  const reads = relay.reads().length;
  relay.read({ rows: [], totals: totals(), marker: "101.0" });
  for (const id of ["a", "b", "c"]) {
    relay.write(applied(1));
    await store.send(
      [markThrough].map((mark) => ({ ...mark, messageId: hex(id) })),
    );
  }
  expect(relay.writes()).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(relay.reads()).toHaveLength(reads + 1);
  expect(store.snapshot().totals).toEqual(totals());
});
