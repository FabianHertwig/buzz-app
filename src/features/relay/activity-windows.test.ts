import { afterEach, expect, test, vi } from "vitest";
import { intentWire, type ReadIntent } from "./activity-api";
import { createActivityStore } from "./activity-store";
import { ADOPT_WAIT_MS, browserActivityStorage } from "./activity-storage";
import { relayPartition } from "./partition";
import {
  applied,
  CHANNEL,
  conversationRow,
  DM,
  firstPage,
  hex,
  holdWrites,
  loaded,
  ME,
  markUnread,
  scriptedRelay,
  totals,
} from "./activity-relay-fixture";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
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

test("a mark taken over keeps the time it was made, even beside a newer one of its kind here", async () => {
  const { first, open, other, second } = await twoWindows({
    at: [1_000, 2_000],
  });
  const writes = holdWrites(other);
  const dmMark = {
    type: "mark_unread",
    target: { channelId: DM },
  } as const;
  void second.send([dmMark]);
  await vi.waitFor(() => expect(writes.waiting()).toBe(true));
  // A newer Mark as unread of the same kind, made here and queued.
  void second.send([markUnread]);
  first.dispose();
  await adoption();
  other.read({ rows: [], marker: "102.0" });
  void second.sync();
  await adoption();
  const saved = JSON.parse(
    localStorage.getItem(`buzz-activity-intents-v1:${open.scope}`) ?? "{}",
  ) as { windows: Record<string, unknown[]> };
  expect(Object.values(saved.windows).flat()).toContainEqual({
    ...intentWire(markUnread),
    at: 1_000,
  });
  writes.release();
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
