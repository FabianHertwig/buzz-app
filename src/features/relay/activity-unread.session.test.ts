import { afterEach, expect, it, vi } from "vitest";
import type { RelayEvent } from "./events";
import type { LiveCallbacks, LiveProvenance } from "./live";
import { readJournal, type ReadJournal } from "./read-state-storage";
import { createRelaySession } from "./session";
import { hasUnread } from "./inbox";
import type { ReadStateSigning } from "./read-state-host";
import { rowUnread } from "./unread";
import {
  conversationRow,
  hex,
  memoryStorage,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";
import { keypair, message, metadata, roster } from "./testing";
import {
  decodeReadState,
  signReadState,
  // @ts-expect-error Test the production Node codec with disposable identities.
} from "../../../browser-host/read-state.mjs";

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
function setup(
  storage = memoryStorage(saved(true)),
  flag = "1",
  peer = keypair(),
  viewer = keypair(),
) {
  vi.stubEnv("VITE_BUZZ_RELAY_V1_UNREAD", flag);
  const relayKey = keypair();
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
      readState: {
        decode: async (events: readonly RelayEvent[]) =>
          decodeReadState(events, viewer.secret),
        sign: async (intent: ReadStateSigning) =>
          signReadState(intent, viewer.secret),
        publish: async () => {},
      },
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
      readPublisherLock: async (_signal, work) => work(),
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

it("marking a channel read shows at once, and the mark waits for the NIP-RS carryover", async () => {
  const h = setup();
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  await h.session.unread.markChannelRead(CHANNEL);
  expect(h.snapshot().row?.observedCount).toBe(0);
  expect(h.session.relayActivity?.snapshot().totals?.channel).toBe(0);
  // The relay closes the account's carryover on its first mark, and this
  // build runs no carryover, so no mark reaches it.
  await vi.waitFor(() => expect(h.relay.reads()).toHaveLength(1));
  expect(h.relay.writes()).toEqual([]);
});

const DM = "direct";
/** A saved list the relay shows read, with this device's evidence loaded. */
function markable() {
  const peer = keypair();
  const viewer = keypair();
  // The viewer's own thread, so its replies are Activity.
  const top = message(viewer, CHANNEL, "top", 11);
  const reply = message(peer, CHANNEL, "reply", 12, [
    ["e", top.id, "", "reply"],
  ]);
  const h = setup(
    memoryStorage({
      v: 1,
      marker: "100.5",
      rows: [
        conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
        conversationRow(DM, { kind: "dm", unread: false, preview: hex("b") }),
        threadRow(top.id, CHANNEL, { unread: false }),
      ],
      totals: totals(),
    }),
    "1",
    peer,
    viewer,
  );
  h.receive([
    roster(h.relayKey, DM, [h.viewer.pubkey], 10),
    metadata(h.relayKey, DM, "DM", 10, [["t", "dm"]]),
  ]);
  const dm = message(peer, DM, "hello", 13);
  const plain = message(peer, CHANNEL, "plain", 14);
  h.receive([top, reply, dm, plain]);
  const { unread } = h.session;
  const mark = (channelId: string, messageId: string) =>
    unread.markUnreadLocal({ kind: "message", channelId, messageId });
  return { ...h, top, reply, dm, plain, unread, mark };
}

it("a message marked unread on this device stays unread in a channel the relay lists read, and sends nothing", async () => {
  const h = markable();
  await h.unread.reading(CHANNEL).catchUp(h.plain.id);
  expect(rowUnread(h.snapshot(), false, false)).toBe(false);
  await h.mark(CHANNEL, h.plain.id);
  expect(h.snapshot().row).toMatchObject({ markedCount: 1 });
  expect(rowUnread(h.snapshot(), false, false)).toBe(true);
  // Read here, it goes quiet again.
  await h.unread.markMessageRead(CHANNEL, h.plain.id);
  expect(rowUnread(h.snapshot(), false, false)).toBe(false);
  expect(
    h.relay
      .writes()
      .filter((r) => JSON.stringify(r.body).includes("mark_unread")),
  ).toEqual([]);
});

it("a DM message marked unread on this device stays in Activity and lights its row, though the relay lists the DM read", async () => {
  const h = markable();
  await h.unread.reading(DM).catchUp(h.dm.id);
  expect(h.unread.inbox().items.filter(hasUnread)).toEqual([]);
  await h.mark(DM, h.dm.id);
  expect(h.unread.inbox().items.filter(hasUnread)).toMatchObject([
    { channelId: DM, unreadCount: 1, manual: true },
  ]);
  const snapshot = h.unread.snapshot({ kind: "channel", channelId: DM });
  expect(snapshot.row).toMatchObject({ observedCount: 1, attentionCount: 1 });
  expect(rowUnread(snapshot, true, false)).toBe(true);
  // Reading it here ends the mark.
  await h.unread.markMessageRead(DM, h.dm.id);
  expect(h.unread.inbox().items.filter(hasUnread)).toEqual([]);
  expect(
    h.relay
      .writes()
      .filter((r) => JSON.stringify(r.body).includes("mark_unread")),
  ).toEqual([]);
});

it("a reply marked unread on this device keeps its thread in Activity, though the relay lists the thread read", async () => {
  const h = markable();
  await h.unread.reading(CHANNEL, h.top.id).catchUp(h.reply.id, h.top.id);
  expect(h.unread.activity(CHANNEL).items).toEqual([]);
  await h.mark(CHANNEL, h.reply.id);
  expect(h.unread.activity(CHANNEL).items?.map((item) => item.rootId)).toEqual([
    h.top.id,
  ]);
  await h.unread.markMessageRead(CHANNEL, h.reply.id);
  expect(h.unread.activity(CHANNEL).items).toEqual([]);
  expect(
    h.relay
      .writes()
      .filter((r) => JSON.stringify(r.body).includes("mark_unread")),
  ).toEqual([]);
});

/** Waits for startup to settle, as a view mounting later would find it: the
 * relay's start read has come back (unanswered here, so the saved list stays,
 * marked stale) and its retry waits out a backoff. */
const settle = (h: ReturnType<typeof markable>) =>
  vi.waitFor(() =>
    expect(h.session.relayActivity?.snapshot().status).toBe("stale"),
  );

it("a DM marked unread here, with no read and no relay refresh, reaches a subscribed Inbox", async () => {
  const h = markable();
  // The relay lists the DM read, but NIP-RS still counts the message.
  await settle(h);
  expect(h.unread.inbox().items.filter(hasUnread)).toEqual([]);
  const listener = vi.fn();
  const stop = h.unread.subscribeInbox(listener);
  // The DM's sidebar row, where a mention-like mark leaves its counts as they were.
  const row = vi.fn();
  const stopRow = h.unread.subscribe({ kind: "channel", channelId: DM }, row);
  const reads = h.relay.reads().length;
  await h.mark(DM, h.dm.id);
  expect(listener).toHaveBeenCalled();
  expect(row).toHaveBeenCalled();
  expect(h.unread.inbox().items.filter(hasUnread)).toMatchObject([
    { channelId: DM, unreadCount: 1, manual: true },
  ]);
  expect(h.relay.reads()).toHaveLength(reads);
  expect(h.relay.writes()).toEqual([]);
  // Read here, the subscribed Inbox hears that too.
  listener.mockClear();
  await h.unread.markMessageRead(DM, h.dm.id);
  expect(listener).toHaveBeenCalled();
  expect(h.unread.inbox().items.filter(hasUnread)).toEqual([]);
  stop();
  stopRow();
});

it("a reply marked unread here, with no read and no relay refresh, reaches a subscribed Activity view", async () => {
  const h = markable();
  await settle(h);
  expect(h.unread.activity(CHANNEL).items).toEqual([]);
  const listener = vi.fn();
  const stop = h.unread.subscribeActivity(CHANNEL, listener);
  const reads = h.relay.reads().length;
  await h.mark(CHANNEL, h.reply.id);
  expect(listener).toHaveBeenCalled();
  expect(h.unread.activity(CHANNEL).items?.map((item) => item.rootId)).toEqual([
    h.top.id,
  ]);
  expect(h.relay.reads()).toHaveLength(reads);
  expect(h.relay.writes()).toEqual([]);
  listener.mockClear();
  await h.unread.markMessageRead(CHANNEL, h.reply.id);
  expect(listener).toHaveBeenCalled();
  expect(h.unread.activity(CHANNEL).items).toEqual([]);
  stop();
});

it("a thread root marked unread here keeps its thread in Activity, with no read and no relay refresh", async () => {
  const h = markable();
  await settle(h);
  expect(h.unread.activity(CHANNEL).items).toEqual([]);
  const listener = vi.fn();
  const stop = h.unread.subscribeActivity(CHANNEL, listener);
  await h.mark(CHANNEL, h.top.id);
  expect(listener).toHaveBeenCalled();
  expect(h.unread.activity(CHANNEL).items?.map((item) => item.rootId)).toEqual([
    h.top.id,
  ]);
  expect(h.relay.writes()).toEqual([]);
  stop();
});

it("a message marked unread here reaches a subscribed sidebar row with no read", async () => {
  const h = markable();
  await settle(h);
  const listener = vi.fn();
  const stop = h.unread.subscribe(
    { kind: "channel", channelId: CHANNEL },
    listener,
  );
  expect(rowUnread(h.snapshot(), false, false)).toBe(false);
  await h.mark(CHANNEL, h.plain.id);
  expect(listener).toHaveBeenCalled();
  expect(rowUnread(h.snapshot(), false, false)).toBe(true);
  stop();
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
