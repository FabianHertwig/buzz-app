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
  threadRow,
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

it("opening a channel sends no intent and leaves its row unread", async () => {
  const h = setup();
  await h.session.unread.enterChannel(CHANNEL, true);
  h.session.unread.setChannelActive(CHANNEL, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.relay.writes()).toEqual([]);
  expect(rowUnread(h.snapshot(), false, false)).toBe(true);
});

it("marking a channel read shows at once and waits for the carryover to send", async () => {
  const h = setup();
  await h.session.unread.markChannelRead(CHANNEL);
  expect(h.snapshot().row?.observedCount).toBe(0);
  expect(h.session.relayActivity?.snapshot().totals?.channel).toBe(0);
  // NIP-RS has not been carried over yet, so the mark is held.
  expect(h.relay.writes()).toEqual([]);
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

it("only a mention bumps the live mention total, not a DM, agent chatter or attribution tag", () => {
  const h = setup(memoryStorage(saved(false)));
  const DM = "dm-channel";
  h.receive([
    roster(h.relayKey, DM, [h.viewer.pubkey, h.peer.pubkey], 10),
    metadata(h.relayKey, DM, DM, 10, [["t", "dm"]]),
  ]);
  const mentions = () =>
    h.session.relayActivity?.snapshot().totals?.mention ?? -1;
  const live = (event: RelayEvent) =>
    h.receive([event], { phase: "live", channelId: event.tags[0]?.[1] ?? "" });
  const tagged = [["p", h.viewer.pubkey]];
  // A DM p-tags its recipient.
  live(message(h.peer, DM, "hi", 20, tagged));
  // A message for agents is quiet, even when it tags you.
  live(message(h.peer, CHANNEL, "x", 21, [...tagged, ["audience", "agents"]]));
  // The relay's workflow output tags its owner for attribution only.
  live(
    message(h.relayKey, CHANNEL, "run", 22, [
      ...tagged,
      ["buzz:workflow", "true"],
      ["buzz:workflow-owner", h.viewer.pubkey],
    ]),
  );
  expect(mentions()).toBe(0);
  live(message(h.peer, CHANNEL, "hey you", 23, tagged));
  expect(mentions()).toBe(1);
});

it("a channel marked unread while muted keeps its flag until Mark all as read clears it", async () => {
  const muted = {
    ...saved(false),
    rows: [conversationRow(CHANNEL, { unread: false, muted: true })],
  };
  const h = setup(memoryStorage(muted));
  const { unread } = h.session;
  const target = { kind: "channel", channelId: CHANNEL } as const;
  await unread.markUnreadLocal(target);
  // The relay never lists a muted row as unread, so the flag is local alone:
  // the menu offers Mark as read and the marked filter finds the channel.
  expect(h.snapshot().manual).not.toBe("none");
  expect(rowUnread(h.snapshot(), false, true)).toBe(true);
  await unread.markAllChannelsRead();
  expect(h.snapshot().manual).toBe("none");
  expect(h.snapshot().row?.markedCount).toBe(0);
  // Unmuted, nothing comes back.
  expect(rowUnread(h.snapshot(), false, false)).toBe(false);
});

it("losing a channel drops its relay row, saved and shown, before any later read", () => {
  const storage = memoryStorage(saved(true));
  const h = setup(storage);
  expect(h.session.relayActivity?.snapshot().rows.size).toBe(1);
  // The roster no longer lists the viewer.
  h.receive([roster(h.relayKey, CHANNEL, [h.peer.pubkey], 20)]);
  expect(h.session.relayActivity?.snapshot().rows.size).toBe(0);
  // Saved without it, and without a marker, so a restart reads page one.
  expect(storage.value).toBeUndefined();
});

it("a reply to your message in a thread the list lacks reads the list soon, once for replies close together", async () => {
  vi.useFakeTimers();
  const h = setup(memoryStorage(saved(false)));
  h.relay.read({ rows: [], totals: null, marker: "100.5" });
  await vi.advanceTimersByTimeAsync(10_000);
  const reads = h.relay.reads().length;
  const live = (event: RelayEvent) =>
    h.receive([event], { phase: "live", channelId: CHANNEL });
  const root = message(h.viewer, CHANNEL, "question", 20);
  live(root);
  const reply = (content: string, at: number) =>
    message(h.peer, CHANNEL, content, at, [["e", root.id, "", "reply"]]);
  h.relay.read({
    rows: [threadRow(root.id, CHANNEL)],
    totals: totals({ thread: 1 }),
    marker: "101.0",
  });
  live(reply("answer", 21));
  live(reply("and more", 22));
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.relay.reads()).toHaveLength(reads + 1);
  expect(h.relay.reads().at(-1)?.path).toBe("/me/activity?since=100.5");
  // Listed now: the next reply changes its row and reads nothing.
  live(reply("thanks", 23));
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.relay.reads()).toHaveLength(reads + 1);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`thread:${root.id}`)?.preview
      ?.createdAt,
  ).toBe(23);
  // A reply in someone else's thread that doesn't tag you reads nothing.
  const theirs = message(h.peer, CHANNEL, "theirs", 24);
  live(theirs);
  live(message(h.peer, CHANNEL, "reply", 25, [["e", theirs.id, "", "reply"]]));
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.relay.reads()).toHaveLength(reads + 1);
});

it("a reply that tags you in someone else's thread reads the list soon, though you never wrote in it", async () => {
  vi.useFakeTimers();
  const h = setup(memoryStorage(saved(false)));
  h.relay.read({ rows: [], totals: null, marker: "100.5" });
  await vi.advanceTimersByTimeAsync(10_000);
  const reads = h.relay.reads().length;
  const live = (event: RelayEvent) =>
    h.receive([event], { phase: "live", channelId: CHANNEL });
  const theirs = message(h.peer, CHANNEL, "theirs", 20);
  live(theirs);
  h.relay.read({
    rows: [threadRow(theirs.id, CHANNEL)],
    totals: totals({ thread: 1 }),
    marker: "101.0",
  });
  live(
    message(h.peer, CHANNEL, "what do you think", 21, [
      ["e", theirs.id, "", "reply"],
      ["p", h.viewer.pubkey],
    ]),
  );
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.relay.reads()).toHaveLength(reads + 1);
  expect(h.relay.reads().at(-1)?.path).toBe("/me/activity?since=100.5");
});
