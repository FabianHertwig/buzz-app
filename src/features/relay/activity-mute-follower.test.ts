import { afterEach, expect, test, vi } from "vitest";
import { followMutes } from "./activity-carryover";
import type { IntentOutcome } from "./activity-api";
import { type ActivityStore, createActivityStore } from "./activity-store";
import {
  loadedStore,
  QUIET,
  rows,
  setState,
} from "./activity-carryover-fixture";
import {
  applied,
  CHANNEL,
  conversationRow,
  DM,
  ROOT,
  threadRow,
  totals,
} from "./activity-relay-fixture";

afterEach(() => vi.useRealTimers());

test("a mute or unmute after the move is sent as set_state", async () => {
  const { relay, store } = await loadedStore([
    conversationRow(CHANNEL, { muted: true }),
    conversationRow(DM, { kind: "dm" }),
  ]);
  store.settleMutes();
  let muted = new Set([CHANNEL]);
  const changed = followMutes(store, () => muted);
  changed();
  relay.write(applied(2));
  muted = new Set([DM]);
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        {
          type: "set_state",
          target: { channel_id: CHANNEL },
          state: "default",
        },
        { type: "set_state", target: { channel_id: DM }, state: "muted" },
      ],
    },
  ]);
});

test("a mute change made while the move runs is sent once it is done", async () => {
  const { relay, store } = await loadedStore([
    conversationRow(CHANNEL, { muted: true }),
  ]);
  let muted = new Set([CHANNEL]);
  const changed = followMutes(store, () => muted);
  changed();
  // Unmuted before the move settles: nothing goes yet.
  muted = new Set();
  changed();
  store.settleMutes();
  relay.write(applied(1));
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        {
          type: "set_state",
          target: { channel_id: CHANNEL },
          state: "default",
        },
      ],
    },
  ]);
});

test("a mute whose outcome is unknown is sent again after a backoff", async () => {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore(rows);
  store.settleMutes();
  let muted = new Set<string>();
  const changed = followMutes(
    store,
    () => muted,
    () => 1,
  );
  changed();
  const unknown = { status: "unknown", retryable: true };
  relay.write({ outcomes: [unknown] });
  for (let read = 0; read < 4; read++)
    relay.read({ rows: [], totals: null, marker: "1.0" });
  muted = new Set([CHANNEL]);
  changed();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay.writes()).toHaveLength(1);
  // Another trigger during the backoff sends nothing.
  changed();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay.writes()).toHaveLength(1);
  // After it, the same mute goes again, and once applied it is not resent.
  relay.write(applied(1));
  await vi.advanceTimersByTimeAsync(2000);
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "set_state", target: { channel_id: CHANNEL }, state: "muted" },
      ],
    },
    {
      intents: [
        { type: "set_state", target: { channel_id: CHANNEL }, state: "muted" },
      ],
    },
  ]);
  changed();
  await vi.advanceTimersByTimeAsync(5000);
  expect(relay.writes()).toHaveLength(2);
  changed.dispose();
});

test("a mute reversed while its outcome is unknown is sent again as reversed", async () => {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore(rows);
  store.settleMutes();
  let muted = new Set<string>();
  const changed = followMutes(
    store,
    () => muted,
    () => 1,
  );
  changed();
  // The relay applied the mute but the answer was lost; the read that follows
  // the write shows the mute.
  relay.write({ outcomes: [{ status: "unknown", retryable: true }] });
  relay.read({
    rows: [conversationRow(CHANNEL, { muted: true })],
    totals: totals(),
    marker: "1.1",
  });
  for (let read = 0; read < 3; read++)
    relay.read({ rows: [], totals: null, marker: "1.1" });
  muted = new Set([CHANNEL]);
  changed();
  await vi.advanceTimersByTimeAsync(0);
  // Unmuted during the backoff, back at the baseline: the relay row says
  // muted, as the lost answer left it, so it is unmuted.
  muted = new Set();
  changed();
  relay.write(applied(1));
  await vi.advanceTimersByTimeAsync(2000);
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "set_state", target: { channel_id: CHANNEL }, state: "muted" },
      ],
    },
    {
      intents: [
        {
          type: "set_state",
          target: { channel_id: CHANNEL },
          state: "default",
        },
      ],
    },
  ]);
  // Applied, so it is not sent again.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(relay.writes()).toHaveLength(2);
  changed.dispose();
});

test("a relay mute set elsewhere survives a refresh and later triggers, with preferences unchanged", async () => {
  // The phone muted CHANNEL (relay only) and unmuted nothing; preferences mute
  // DM and QUIET, of which only QUIET the relay row shows. Preferences merely
  // differ from the rows: nothing is sent, however often it is asked.
  const listed = [
    conversationRow(CHANNEL, { muted: true }),
    conversationRow(DM, { kind: "dm" }),
    conversationRow(QUIET, { muted: true }),
    threadRow(ROOT, DM),
  ];
  const { relay, store } = await loadedStore(listed);
  store.settleMutes();
  const changed = followMutes(store, () => new Set([DM, QUIET]));
  changed();
  relay.read({ rows: listed, totals: totals(), next: null, marker: "1.1" });
  await store.sync();
  changed();
  relay.read({ rows: listed, totals: totals(), next: null, marker: "1.2" });
  await store.sync();
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes()).toEqual([]);
  changed.dispose();
});

test("only a preference change made after the follower first saw them is sent", async () => {
  const { relay, store } = await loadedStore([
    conversationRow(CHANNEL, { muted: true }),
    conversationRow(DM, { kind: "dm" }),
    conversationRow(QUIET, { muted: true }),
    threadRow(ROOT, DM),
  ]);
  store.settleMutes();
  let muted = new Set([DM, QUIET]);
  const changed = followMutes(store, () => muted);
  changed();
  // QUIET is unmuted here and CHANNEL, muted only on the relay, stays so.
  muted = new Set([DM]);
  relay.write(applied(1));
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [setState(QUIET, "default")] },
  ]);
  // The row agrees now, and nothing more goes on another trigger.
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes()).toHaveLength(1);
  changed.dispose();
});

test("a preference change the relay row already shows is not sent", async () => {
  const { relay, store } = await loadedStore([
    conversationRow(CHANNEL, { muted: true }),
  ]);
  store.settleMutes();
  let muted = new Set<string>();
  const changed = followMutes(store, () => muted);
  changed();
  // Muted here as it already is there, then unmuted: only the unmute goes.
  muted = new Set([CHANNEL]);
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes()).toEqual([]);
  relay.write(applied(1));
  muted = new Set();
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [setState(CHANNEL, "default")] },
  ]);
  changed.dispose();
});

test("a restart sends nothing for preferences that merely differ from the relay's rows", async () => {
  vi.useFakeTimers();
  const { relay, store, storage } = await loadedStore(rows);
  store.settleMutes();
  const first = followMutes(
    store,
    () => new Set<string>(),
    () => 1,
  );
  first();
  first.dispose();
  // Preferences mute CHANNEL, which the relay row does not: that is a
  // difference, not a change, to a client that has just started.
  relay.read({ rows, totals: totals(), next: null, marker: "1.0" });
  const restarted = createActivityStore({ host: relay.host, storage });
  await restarted.sync();
  const second = followMutes(restarted, () => new Set([CHANNEL]));
  second();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(relay.writes()).toEqual([]);
  second.dispose();
});

test("an unmute is sent once, not again as time passes", async () => {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore([
    conversationRow(CHANNEL, { muted: true }),
  ]);
  store.settleMutes();
  let muted = new Set([CHANNEL]);
  const changed = followMutes(
    store,
    () => muted,
    () => 1,
  );
  changed();
  relay.write(applied(1));
  muted = new Set();
  changed();
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [setState(CHANNEL, "default")] },
  ]);
  changed.dispose();
});

test("a change the relay refuses is not sent again until preferences change", async () => {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore(rows);
  store.settleMutes();
  let muted = new Set<string>();
  const changed = followMutes(
    store,
    () => muted,
    () => 1,
  );
  changed();
  muted = new Set([CHANNEL]);
  relay.write({ outcomes: ["blocked"], rows: [] });
  for (let read = 0; read < 4; read++)
    relay.read({ rows: [], totals: null, marker: "1.0" });
  changed();
  await vi.advanceTimersByTimeAsync(0);
  changed();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  changed();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay.writes()).toHaveLength(1);
  // Another channel's change still goes, without the refused one.
  muted = new Set([CHANNEL, DM]);
  relay.write(applied(1));
  changed();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [setState(CHANNEL, "muted")] },
    { intents: [setState(DM, "muted")] },
  ]);
  changed.dispose();
});

test("a mute follower disposed while a mute is in flight schedules no retry", async () => {
  vi.useFakeTimers();
  let answer: ((outcomes: IntentOutcome[]) => void) | undefined;
  const store = {
    snapshot: () => ({
      mutesMoved: true,
      refreshed: true,
      status: "ready",
      rows: new Map([["channel:c", { kind: "channel", channelId: CHANNEL }]]),
    }),
    carry: () =>
      new Promise<IntentOutcome[]>((resolve) => {
        answer = resolve;
      }),
  } as unknown as ActivityStore;
  let muted = new Set<string>();
  const changed = followMutes(store, () => muted);
  changed();
  muted = new Set([CHANNEL]);
  changed();
  changed.dispose();
  answer?.(["unknown"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
});

test("an unmute made while the relay lists no row for the channel does not undo a mute that row later carries", async () => {
  const { relay, store } = await loadedStore([
    conversationRow(DM, { kind: "dm" }),
  ]);
  store.settleMutes();
  let muted = new Set([CHANNEL]);
  const changed = followMutes(store, () => muted);
  changed();
  // Unmuted here, with no row for CHANNEL to write to.
  muted = new Set();
  changed();
  // Muted elsewhere, and listed so: the earlier unmute is not sent over it.
  relay.read({
    rows: [conversationRow(CHANNEL, { muted: true })],
    totals: totals(),
    marker: "1.1",
  });
  await store.sync();
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes()).toEqual([]);
  changed.dispose();
});
