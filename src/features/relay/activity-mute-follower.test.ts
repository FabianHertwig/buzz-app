import { afterEach, expect, it, vi } from "vitest";
import { bindRelayActivity } from "./activity-binding";
import {
  MUTE_CLICK_WAIT_MS,
  MuteSync,
  type CarryoverSource,
} from "./activity-carryover";
import {
  applied,
  CHANNEL,
  conversationRow,
  DM,
  firstPage,
  ME,
  memoryStorage,
  scriptedRelay,
  totals,
} from "./activity-relay-fixture";
import { type ActivityStore, createActivityStore } from "./activity-store";
import type { UnreadCapability } from "./unread";

const stores: ActivityStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.useRealTimers();
});

const movedStorage = (pendingMutes?: Record<string, "muted" | "default">) =>
  memoryStorage(undefined, {
    v: 1,
    carried: true,
    mutesMoved: true,
    ...(pendingMutes ? { pendingMutes } : {}),
  });

const mutedRow = (id: string, muted: boolean, kind = "channel") =>
  conversationRow(id, { kind, unread: false, muted });

/** A store whose mute move is done and a `MuteSync` over `muted`; `setMuted`
 * changes the preferences the way the sidebar does. */
async function setup(
  rows: unknown[] = [mutedRow(CHANNEL, false), mutedRow(DM, true, "dm")],
  initialMuted: string[] = [],
  storage = movedStorage(),
) {
  const relay = scriptedRelay();
  relay.read(firstPage(rows));
  const store = createActivityStore({
    host: relay.host,
    storage,
    nipRsSettled: true,
  });
  stores.push(store);
  await store.sync();
  let muted = new Set(initialMuted);
  const mutes = new MuteSync(
    store,
    () => muted,
    () => 0,
  );
  return {
    relay,
    store,
    mutes,
    setMuted(next: string[]) {
      muted = new Set(next);
      mutes.follow();
    },
  };
}

/** The app started again on the same saved flags. */
async function restart(
  storage: ReturnType<typeof movedStorage>,
  rows: unknown[],
  muted: string[],
) {
  const relay = scriptedRelay();
  relay.read(firstPage(rows));
  const store = createActivityStore({
    host: relay.host,
    storage,
    nipRsSettled: true,
  });
  stores.push(store);
  await store.sync();
  const mutes = new MuteSync(
    store,
    () => new Set(muted),
    () => 0,
  );
  return { relay, store, mutes };
}

const setState = (channelId: string, state: "muted" | "default") => ({
  type: "set_state",
  target: { channel_id: channelId },
  state,
});

it("sends each change once, for unlisted channels too, and never touches a mute set elsewhere", async () => {
  vi.useFakeTimers();
  const h = await setup();
  const joined = "55555555-5555-4555-8555-555555555555";

  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  h.setMuted([joined]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));

  // Muted and unmuted again before any read echoes the row: the stale cached
  // row (unmuted) must not hide the reversal.
  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.7" });
  h.setMuted([joined, CHANNEL]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.8" });
  h.setMuted([joined]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(3));

  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.relay.writes().map((w) => w.body)).toEqual([
    { intents: [setState(joined, "muted")] },
    { intents: [setState(CHANNEL, "muted")] },
    { intents: [setState(CHANNEL, "default")] },
  ]);
  h.mutes.dispose();
});

it("sends a mute the preferences already show when the relay row disagrees, and an older read can't undo it", async () => {
  // Preferences say muted, the relay says unmuted (unmuted on another device).
  const h = await setup([mutedRow(CHANNEL, false)], [CHANNEL]);
  const muted = () => h.store.snapshot().rows.get(`channel:${CHANNEL}`)?.muted;
  // A read that starts before the write and answers after it.
  const realRequest = h.relay.host.request;
  let releaseSince: (() => void) | undefined;
  h.relay.host.request = async (path, body, signal) => {
    if (body === undefined && !releaseSince)
      await new Promise<void>((resolve) => {
        releaseSince = resolve;
      });
    return realRequest(path, body, signal);
  };
  h.relay.read({
    rows: [mutedRow(CHANNEL, false)],
    totals: null,
    marker: "100.6",
  });
  h.relay.read({ rows: [], totals: null, marker: "100.7" });
  const older = h.store.sync();
  await vi.waitFor(() => expect(releaseSince).toBeDefined());
  // Applied without an echoed row: the listed row shows it anyway.
  h.relay.write(applied(1));
  await expect(h.mutes.request(CHANNEL, "muted")).resolves.toBe("applied");
  expect(h.relay.writes().map((w) => w.body)).toEqual([
    { intents: [setState(CHANNEL, "muted")] },
  ]);
  expect(muted()).toBe(true);
  releaseSince?.();
  await older;
  expect(muted()).toBe(true);
  h.mutes.dispose();
});

it.each([
  "the read lands first",
  "the mute reply lands first",
  "a second read runs at the reply",
] as const)(
  "a later unmute from another device survives this device's mute when %s",
  async (first) => {
    const h = await setup([mutedRow(CHANNEL, false)], [CHANNEL]);
    const muted = () =>
      h.store.snapshot().rows.get(`channel:${CHANNEL}`)?.muted;
    // The relay applies this mute at change 41 and the phone's unmute at 42.
    let releaseRead!: () => void;
    let releaseWrite!: () => void;
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const writeHeld = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let reads = 0;
    h.relay.host.request = async (path, body) => {
      if (body !== undefined) {
        await writeHeld;
        return Response.json(applied(1));
      }
      if (++reads === (first === "a second read runs at the reply" ? 2 : 1))
        await readHeld;
      // Nothing changed after 42.
      const rows = path.includes("since=42") ? [] : [mutedRow(CHANNEL, false)];
      return Response.json({ rows, totals: null, marker: "42" });
    };
    const mute = h.store.carry([
      { type: "set_state", target: { channelId: CHANNEL }, state: "muted" },
    ]);
    const read = h.store.sync();
    if (first === "a second read runs at the reply") {
      await read;
      // The second read starts from 42 and answers after the mute reply.
      const second = h.store.sync();
      releaseWrite();
      await mute;
      releaseRead();
      await second;
    } else if (first === "the read lands first") {
      releaseRead();
      await read;
      releaseWrite();
      await mute;
    } else {
      releaseWrite();
      await mute;
      releaseRead();
      await read;
    }
    await vi.waitFor(() => expect(muted()).toBe(false));
  },
);

it("keeps the marker from before a two-conversation mute when the second conflict shows on a later read, across a restart", async () => {
  const storage = movedStorage();
  const h = await setup(
    [mutedRow(CHANNEL, false), mutedRow(DM, false, "dm")],
    [CHANNEL, DM],
    storage,
  );
  // The relay mutes CHANNEL at 41 and DM at 42; the phone unmutes CHANNEL at
  // 43 and DM at 44.
  const changes: Record<string, unknown[]> = {
    "100.5": [mutedRow(CHANNEL, false), mutedRow(DM, false, "dm")],
    "43": [mutedRow(DM, false, "dm")],
  };
  const relayRead = (path: string) => {
    const since = /since=([^&]+)/.exec(path)?.[1] ?? "";
    return Response.json({
      rows: changes[since] ?? [],
      totals: null,
      marker: "44",
    });
  };
  let releaseRead!: () => void;
  let releaseWrite!: () => void;
  const readHeld = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  const writeHeld = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let reads = 0;
  h.relay.host.request = async (path, body) => {
    if (body !== undefined) {
      await writeHeld;
      return Response.json(applied(2));
    }
    reads++;
    if (reads === 1)
      return Response.json({
        rows: [mutedRow(CHANNEL, false), mutedRow(DM, true, "dm")],
        totals: null,
        marker: "43",
      });
    if (reads === 2) {
      await readHeld;
      return relayRead(path);
    }
    // The follow-up read fails, so what the second read saved stands.
    return new Response("{}", { status: 503 });
  };
  const mute = h.store.carry([
    { type: "set_state", target: { channelId: CHANNEL }, state: "muted" },
    { type: "set_state", target: { channelId: DM }, state: "muted" },
  ]);
  await h.store.sync();
  const second = h.store.sync();
  releaseWrite();
  await mute;
  releaseRead();
  await second;
  await vi.waitFor(() => expect(reads).toBe(3));

  const relay = scriptedRelay();
  relay.host.request = async (path) => relayRead(path);
  const store = createActivityStore({
    host: relay.host,
    storage,
    nipRsSettled: true,
  });
  stores.push(store);
  await store.sync();
  const { rows } = store.snapshot();
  expect(rows.get(`channel:${CHANNEL}`)?.muted).toBe(false);
  expect(rows.get(`dm:${DM}`)?.muted).toBe(false);
});

it("answers an unknown mute at once and keeps retrying it", async () => {
  vi.useFakeTimers();
  const h = await setup([mutedRow(CHANNEL, false)], [CHANNEL]);
  h.relay.write({ outcomes: ["unknown"], rows: [] });
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  await expect(h.mutes.request(CHANNEL, "muted")).resolves.toBe("unknown");
  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.7" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.relay.writes()).toHaveLength(2);
  h.mutes.dispose();
});

it("keeps a reversal made while the mute is in flight waiting for its own outcome", async () => {
  const h = await setup([mutedRow(CHANNEL, false)], [CHANNEL]);
  h.relay.write(applied(1));
  h.relay.write({ outcomes: ["blocked"], rows: [] });
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  h.relay.read({ rows: [], totals: null, marker: "100.7" });
  const mute = h.mutes.request(CHANNEL, "muted");
  // Unmuted here before the relay answers the mute.
  h.setMuted([]);
  const unmute = h.mutes.request(CHANNEL, "default");
  await expect(mute).resolves.toBe("superseded");
  await expect(unmute).resolves.toBe("blocked");
  h.mutes.dispose();
});

it("ends a mute click that waits too long as saved here, and keeps retrying", async () => {
  vi.useFakeTimers();
  const h = await setup([mutedRow(CHANNEL, false)], [CHANNEL]);
  // The list goes stale, so nothing can be sent.
  h.relay.read({}, { status: 503 });
  await h.store.sync();
  const click = h.mutes.request(CHANNEL, "muted");
  await vi.advanceTimersByTimeAsync(MUTE_CLICK_WAIT_MS);
  await expect(click).resolves.toBe("unknown");
  expect(h.store.pendingMutes.get(CHANNEL)?.state).toBe("muted");
  h.mutes.dispose();
});

it("answers a waiting mute click that a change from another device replaced", async () => {
  vi.useFakeTimers();
  const h = await setup([mutedRow(CHANNEL, false)], [CHANNEL]);
  h.relay.write({}, { status: 429, headers: { "retry-after": "60" } });
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  const first = h.mutes.request(CHANNEL, "muted");
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  await expect(first).resolves.toBe("unknown");
  // Mute again while the retry waits; another device unmutes before it sends.
  const click = h.mutes.request(CHANNEL, "muted");
  h.setMuted([]);
  await expect(click).resolves.toBe("superseded");
  h.mutes.dispose();
});

it("does not resend an unknown mute that a later since read confirms", async () => {
  vi.useFakeTimers();
  const h = await setup();
  h.relay.write({ outcomes: ["unknown"], rows: [] });
  h.relay.read({
    rows: [mutedRow(CHANNEL, true)],
    totals: totals(),
    marker: "100.6",
  });
  h.setMuted([CHANNEL]);
  await vi.waitFor(() => expect(h.store.sinceReadCompleted).toBe(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.relay.writes()).toHaveLength(1);
  expect(h.store.pendingMutes.size).toBe(0);
  h.mutes.dispose();
});

it("resends default when an unmute reverses an unknown mute before the since read lands", async () => {
  vi.useFakeTimers();
  const h = await setup();
  // Hold the post-write since read so the cached row stays stale.
  const realRequest = h.relay.host.request;
  let releaseSince: (() => void) | undefined;
  h.relay.host.request = async (path, body, signal) => {
    if (body === undefined && path.includes("since="))
      await new Promise<void>((resolve) => {
        releaseSince = resolve;
      });
    return realRequest(path, body, signal);
  };
  h.relay.write({ outcomes: ["unknown"], rows: [] });
  h.relay.read({
    rows: [mutedRow(CHANNEL, true)],
    totals: totals(),
    marker: "100.6",
  });
  h.setMuted([CHANNEL]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));

  h.relay.write(applied(1));
  h.setMuted([]);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  expect(h.relay.writes()[1]?.body).toEqual({
    intents: [setState(CHANNEL, "default")],
  });
  releaseSince?.();
  h.mutes.dispose();
});

it("waits out Retry-After before resending a mute", async () => {
  vi.useFakeTimers();
  const h = await setup();
  h.relay.write({}, { status: 429, headers: { "retry-after": "60" } });
  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  h.setMuted([CHANNEL]);
  await vi.advanceTimersByTimeAsync(59_000);
  expect(h.relay.writes()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  expect(h.relay.writes()[1]?.body).toEqual({
    intents: [setState(CHANNEL, "muted")],
  });
  h.mutes.dispose();
});

it("keeps changes made while the list is stale and sends them after a restart", async () => {
  vi.useFakeTimers();
  const storage = movedStorage();
  const rows = [mutedRow(CHANNEL, true), mutedRow(DM, false, "dm")];
  const h = await setup(rows, [CHANNEL], storage);
  h.relay.read({}, { status: 503 });
  await h.store.sync();
  expect(h.store.relayStatus).toBe("stale");

  h.setMuted([DM]);
  expect(h.relay.writes()).toHaveLength(0);
  h.mutes.dispose();
  h.store.dispose();

  const next = await restart(storage, rows, [DM]);
  next.relay.write(applied(2));
  next.relay.read({ rows: [], totals: null, marker: "100.6" });
  next.mutes.follow();
  await vi.waitFor(() => expect(next.relay.writes()).toHaveLength(1));
  expect(next.relay.writes()[0]?.body).toEqual({
    intents: expect.arrayContaining([
      setState(CHANNEL, "default"),
      setState(DM, "muted"),
    ]),
  });
  expect(next.store.pendingMutes.size).toBe(0);
  next.mutes.dispose();
});

it("keeps an unmute made while its mute is still in flight, so a restart sends default", async () => {
  vi.useFakeTimers();
  const storage = movedStorage();
  const h = await setup([mutedRow(CHANNEL, false)], [], storage);
  const realRequest = h.relay.host.request;
  let releaseMute: (() => void) | undefined;
  h.relay.host.request = async (path, body, signal) => {
    if (body !== undefined)
      await new Promise<void>((resolve) => {
        releaseMute = resolve;
      });
    return realRequest(path, body, signal);
  };
  h.relay.write(applied(1));
  h.setMuted([CHANNEL]);
  await vi.advanceTimersByTimeAsync(0);
  expect(releaseMute).toBeDefined();

  // The relay committed the mute; the app quits before its response.
  h.setMuted([]);
  h.mutes.dispose();
  releaseMute?.();

  const next = await restart(storage, [mutedRow(CHANNEL, true)], []);
  next.relay.write(applied(1));
  next.relay.read({ rows: [], totals: null, marker: "100.6" });
  next.mutes.follow();
  await vi.waitFor(() => expect(next.relay.writes()).toHaveLength(1));
  expect(next.relay.writes()[0]?.body).toEqual({
    intents: [setState(CHANNEL, "default")],
  });
  next.mutes.dispose();
});

it("sends only the mutes changed while the app was closed that the relay does not have", async () => {
  const told = "55555555-5555-4555-8555-555555555555";
  const elsewhere = "66666666-6666-4666-8666-666666666666";
  const storage = movedStorage();
  const rows = (toldMuted: boolean) => [
    mutedRow(CHANNEL, false),
    mutedRow(DM, true, "dm"),
    mutedRow(told, toldMuted),
    // The relay already disagreed before the app closed.
    mutedRow(elsewhere, false),
  ];
  const h = await setup(rows(false), [DM, elsewhere], storage);
  h.mutes.follow();
  await vi.waitFor(() =>
    expect(storage.flagValue).toHaveProperty("preferredMutes", [DM, elsewhere]),
  );
  expect(h.relay.writes()).toHaveLength(0);
  h.mutes.dispose();
  h.store.dispose();

  // A phone muted two and unmuted the DM, and told the relay about one.
  const now = [CHANNEL, told, elsewhere];
  const next = await restart(storage, rows(true), now);
  next.relay.write(applied(2));
  next.relay.read({ rows: [], totals: null, marker: "100.6" });
  next.mutes.follow();
  await vi.waitFor(() => expect(next.store.pendingMutes.size).toBe(0));
  expect(next.relay.writes().map((w) => w.body)).toEqual([
    { intents: [setState(CHANNEL, "muted"), setState(DM, "default")] },
  ]);
  next.mutes.dispose();
  next.store.dispose();

  // Once sent, a later unmute the relay has stays.
  const last = await restart(storage, [mutedRow(CHANNEL, false)], now);
  last.mutes.follow();
  expect(last.relay.writes()).toHaveLength(0);
  expect(last.store.pendingMutes.size).toBe(0);
  last.mutes.dispose();
});

it("keeps the mutes another window saved when this one writes other flags", async () => {
  const storage = movedStorage();
  const rows = [mutedRow(CHANNEL, true)];
  const a = await setup(rows, [CHANNEL], storage);
  const b = await setup(rows, [CHANNEL], storage);
  await vi.waitFor(() =>
    expect(storage.flagValue).toHaveProperty("preferredMutes", [CHANNEL]),
  );
  a.relay.write(applied(1));
  a.relay.read({ rows: [], totals: null, marker: "100.6" });
  a.setMuted([]);
  await vi.waitFor(() =>
    expect(storage.flagValue).toHaveProperty("preferredMutes", []),
  );
  b.store.setPendingMute(DM, "muted");
  await vi.waitFor(() =>
    expect(storage.flagValue).toHaveProperty("pendingMutes"),
  );
  expect(storage.flagValue).toHaveProperty("preferredMutes", []);
  a.mutes.dispose();
  b.mutes.dispose();
});

it("drops a restored pending mute the relay already matches, so a later mute from another device stays", async () => {
  const h = await restart(
    movedStorage({ [CHANNEL]: "muted" }),
    [mutedRow(CHANNEL, false)],
    [],
  );
  h.mutes.follow();
  expect(h.relay.writes()).toHaveLength(0);
  expect(h.store.pendingMutes.size).toBe(0);

  h.relay.read({
    rows: [mutedRow(CHANNEL, true)],
    totals: totals(),
    marker: "100.6",
  });
  await h.store.sync();
  h.mutes.follow();
  expect(h.relay.writes()).toHaveLength(0);
  h.mutes.dispose();
});

it("bindRelayActivity sends a confirmed mute after a failed preferences refresh", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  relay.read(firstPage([mutedRow(CHANNEL, false)]));
  const store = createActivityStore({
    host: relay.host,
    storage: movedStorage(),
    nipRsSettled: true,
  });
  stores.push(store);

  let listeners: (() => void)[] = [];
  let preferencesReady = true;
  let mutedIds: string[] = [];
  const source: CarryoverSource = {
    base: {
      sync: () => ({
        capability: "frontier-sync",
        status: "reconciled",
        completeness: "snapshot",
      }),
      subscribeSync: () => () => {},
      ensure: async () => {},
    } as unknown as UnreadCapability,
    viewer: ME,
    planCarryover: async () => ({ kind: "ready", targets: [] }),
    subscribeEvidence: () => () => {},
    channels: () => [{ id: CHANNEL, dm: false }],
    confirmed: () => true,
    // `undefined` while the preferences status is "error".
    muted: () => (preferencesReady ? new Set(mutedIds) : undefined),
  };
  const binding = bindRelayActivity({
    sentHere: () => false,
    author: () => undefined,
    canParticipate: () => true,
    followed: () => false,
    store,
    source,
    follows: {
      entries: () => new Map(),
      own: () => new Map(),
      setRelay: () => {},
      subscribe: () => () => {},
    },
    followerMuted: () => new Set(mutedIds),
    subscribeRoster: () => () => {},
    subscribeMuted: (listener) => {
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((l) => l !== listener);
      };
    },
    random: () => 0,
  });
  await vi.advanceTimersByTimeAsync(0);

  preferencesReady = false;
  mutedIds = [CHANNEL];
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  for (const listener of listeners) listener();
  await vi.waitFor(() => expect(relay.writes()).toHaveLength(1));
  expect(relay.writes()[0]?.body).toEqual({
    intents: [setState(CHANNEL, "muted")],
  });
  binding.dispose();
});

it("records a mute click with set_state even when the row already shows it muted", async () => {
  // The row may only show an import, which a later import could undo.
  const h = await setup([mutedRow(CHANNEL, true)], [CHANNEL]);
  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  await expect(h.mutes.request(CHANNEL, "muted")).resolves.toBe("applied");
  expect(h.relay.writes().map((w) => w.body)).toEqual([
    { intents: [setState(CHANNEL, "muted")] },
  ]);
  h.mutes.dispose();
});
