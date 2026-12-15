import { afterEach, expect, it, vi } from "vitest";
import type { RelayEvent } from "./events";
import type { LiveCallbacks, LiveProvenance } from "./live";
import { readJournal, type ReadJournal } from "./read-state-storage";
import { createRelaySession } from "./session";
import { rowUnread } from "./unread";
import {
  conversationRow,
  hex,
  memoryStorage,
  scriptedRelay,
  totals,
} from "./activity-relay-fixture";
import { keypair, message, metadata, roster } from "./testing";

const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const CHANNEL = "other";
const saved = (unread: boolean) => ({
  v: 1,
  marker: "100.5",
  rows: [conversationRow(CHANNEL, { unread, preview: hex("a") })],
  totals: totals({ channel: unread ? 1 : 0 }),
});

/** A session on a relay that serves `/buzz/v1`, started from a saved list,
 * in a build that takes unread from it unless `flag` says otherwise. */
function setup(storage = memoryStorage(saved(true)), flag = "1") {
  vi.stubEnv("VITE_BUZZ_RELAY_V1_UNREAD", flag);
  const viewer = keypair();
  const relayKey = keypair();
  const peer = keypair();
  const relay = scriptedRelay();
  let receive: (
    events: readonly RelayEvent[],
    provenance?: LiveProvenance,
  ) => void = () => {};
  let established: LiveCallbacks["established"] = () => {};
  let state: LiveCallbacks["state"] = () => {};
  let journal: ReadJournal | undefined;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relayKey.pubkey,
      query: async () => [],
      media: () => undefined,
      activityApi: relay.host,
      subscribe(callbacks) {
        receive = callbacks.receive;
        established = callbacks.established;
        state = callbacks.state;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      activityStorage: storage,
      readStateStorage: {
        capture: async () => structuredClone(journal),
        async update(change) {
          journal = readJournal(change(journal), viewer.pubkey);
          return journal;
        },
        close() {},
      },
    },
  );
  owners.push(owner);
  receive([
    roster(relayKey, CHANNEL, [viewer.pubkey], 10),
    metadata(relayKey, CHANNEL, CHANNEL, 10),
  ]);
  const snapshot = () =>
    owner.session.unread.snapshot({ kind: "channel", channelId: CHANNEL });
  return {
    ...owner,
    relay,
    peer,
    viewer,
    relayKey,
    receive,
    snapshot,
    establish: (...args: Parameters<LiveCallbacks["established"]>) =>
      established(...args),
    state: (snapshot: Parameters<LiveCallbacks["state"]>[0]) => state(snapshot),
  };
}

it("a cold start shows the saved relay row before any read", () => {
  const h = setup();
  // Unread on the relay (marked unread on another device), with no local
  // evidence at all.
  expect(rowUnread(h.snapshot(), false, false)).toBe(true);
  expect(h.session.relayActivity?.snapshot().totals?.channel).toBe(1);
});

it("a saved read row stays read whatever local evidence says", () => {
  const h = setup(memoryStorage(saved(false)));
  expect(h.snapshot().row?.observedCount).toBe(0);
  expect(rowUnread(h.snapshot(), false, false)).toBe(false);
});

it("marking a channel read shows at once and sends the mark to the relay", async () => {
  const h = setup();
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  await h.session.unread.markChannelRead(CHANNEL);
  expect(h.snapshot().row?.observedCount).toBe(0);
  expect(h.session.relayActivity?.snapshot().totals?.channel).toBe(0);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  expect(h.relay.writes()[0]?.body).toMatchObject({
    intents: [{ type: "mark_through" }],
  });
});

it("a build without the flag never reads or writes /buzz/v1, though the relay serves it", async () => {
  vi.useFakeTimers();
  const h = setup(memoryStorage(saved(true)), "");
  expect(h.session.relayActivity).toBeUndefined();
  expect(h.snapshot().row).toBeUndefined();
  // Starting, reading the channel and reconnecting touch nothing.
  await h.session.unread.markChannelRead(CHANNEL);
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: false });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.relay.sent).toEqual([]);
});

it("without /buzz/v1 the session has no relay list and unread is NIP-RS alone", () => {
  const viewer = keypair();
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: keypair().pubkey,
      query: async () => [],
      media: () => undefined,
      subscribe: () => ({ update() {}, retry() {}, dispose() {} }),
    },
    { readStateFloor: () => 0 },
  );
  owners.push(owner);
  expect(owner.session.relayActivity).toBeUndefined();
  expect(
    owner.session.unread.snapshot({ kind: "channel", channelId: CHANNEL }).row,
  ).toBeUndefined();
});

it("a live message from someone else makes the saved read row unread", () => {
  const h = setup(memoryStorage(saved(false)));
  h.receive([message(h.peer, CHANNEL, "hello", 20)], {
    phase: "live",
    channelId: CHANNEL,
  });
  expect(
    h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)?.unread,
  ).toBe(true);
});

// The roster reloads after a clear, and a joined channel reads the list.
it("clearing the cache reads the relay list from page one again", async () => {
  vi.useFakeTimers();
  const h = setup();
  await h.clearCache();
  expect(h.snapshot().row).toBeUndefined();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.relay.reads().at(-1)?.path).toBe("/me/activity?limit=500");
});

it("a reconnect reads the relay list `since`, even when the stream resumed", async () => {
  vi.useFakeTimers();
  const h = setup();
  for (let read = 0; read < 8; read++)
    h.relay.read({ rows: [], totals: null, marker: "100.5" });
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: false });
  await vi.advanceTimersByTimeAsync(10_000);
  const reads = h.relay.reads().length;
  // The stream drops and its replay resumes with no gap; the relay's rows
  // still owe a read.
  h.state({ status: "retrying", routes: [] });
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.relay.reads()).toHaveLength(reads + 1);
  expect(h.relay.reads().at(-1)?.path).toBe("/me/activity?since=100.5");
});
