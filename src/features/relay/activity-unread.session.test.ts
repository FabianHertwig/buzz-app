import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { ActivityApiHost } from "./activity-api";
import type { ReadFilter, RelayEvent } from "./events";
import type { LiveCallbacks, LiveProvenance } from "./live";
import { readJournal, type ReadJournal } from "./read-state-storage";
import { createRelaySession } from "./session";
import { memoryThreadFollows } from "./thread-follows";
import { hasUnread } from "./inbox";
import type { ReadStateSigning } from "./read-state-host";
import { rowUnread } from "./unread";
import {
  applied,
  conversationRow,
  hex,
  memoryStorage,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";
import { createShadowReportRegistry } from "./activity-shadow";
import { keypair, message, metadata, roster, signed } from "./testing";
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
const CARRIED_FLAGS = { v: 1, carried: true, mutesMoved: true } as const;
const saved = (unread: boolean) => ({
  v: 1,
  marker: "100.5",
  rows: [conversationRow(CHANNEL, { unread, preview: hex("a") })],
  totals: totals({ channel: unread ? 1 : 0 }),
});

/** A session on a relay that serves `/buzz/v1`, started from a saved list,
 * in a build that takes unread from it unless `flag` says otherwise. */
function setup(
  storage = memoryStorage(saved(true), CARRIED_FLAGS),
  flag = "1",
  peer = keypair(),
  viewer = keypair(),
  relayHost: {
    activityApi?: ActivityApiHost;
    query?: (filters: readonly ReadFilter[]) => Promise<RelayEvent[]>;
  } = {},
  preferredMutes?: string[],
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
  const published: RelayEvent[] = [];
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relayKey.pubkey,
      query: async () => [],
      media: () => undefined,
      activityApi: relay.host,
      ...(preferredMutes
        ? {
            decodeSidebarPreferences: async () => ({
              sections: [],
              assignments: {},
              starred: [],
              muted: preferredMutes,
            }),
          }
        : {}),
      writer: {
        sign: async (template) => signed(viewer, template),
        publish: async (event) => {
          published.push(event);
        },
      },
      ...relayHost,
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
      outboxStorage: { load: () => [], save() {} },
      threadFollows: memoryThreadFollows(),
      ...(flag === "1" || flag === "on" ? { activityMode: "on" as const } : {}),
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
    published,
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

it("the relay's mutes decide once read this session, and not before carryover or in shadow mode", async () => {
  vi.useFakeTimers();
  const listed = "a5f83450-f4a9-41a6-8190-73d99d534a8e";
  const list = {
    ...saved(false),
    rows: [conversationRow(listed, { unread: false, muted: false })],
  };
  const muted = (h: ReturnType<typeof setup>) =>
    h.session.relayActivity?.muted();
  // Both muted in preferences; the relay unmuted `listed` elsewhere and does
  // not list CHANNEL.
  const h = setup(
    memoryStorage(list, CARRIED_FLAGS),
    "1",
    keypair(),
    keypair(),
    {},
    [listed, CHANNEL],
  );
  await h.session.sidebarPreferences.ensure();
  // Saved rows can predate an unmute made elsewhere while the app was closed.
  expect(muted(h)).toBeUndefined();
  for (let read = 0; read < 8; read++)
    h.relay.read({ rows: [], totals: null, marker: "100.6" });
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: false });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(muted(h)).toEqual([CHANNEL]);
  // A mute counts before the relay answers.
  h.relay.write({ outcomes: ["unknown"], rows: [] });
  void h.session.relayActivity?.mute(listed, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(muted(h)).toEqual([listed, CHANNEL]);
  expect(muted(setup(memoryStorage(list)))).toBeUndefined();
  expect(
    muted(setup(memoryStorage(list, CARRIED_FLAGS), "shadow")),
  ).toBeUndefined();
});

it("a saved read row stays read whatever local evidence says", () => {
  const h = setup(memoryStorage(saved(false), CARRIED_FLAGS));
  expect(h.snapshot().row?.observedCount).toBe(0);
  expect(rowUnread(h.snapshot(), false, false)).toBe(false);
});

it("in on mode, row views stay on NIP-RS until carryover finishes so pre-migration unreads never flash as read", () => {
  // Relay lists CHANNEL read, carryover has NOT finished yet (`carried: false`),
  // and NIP-RS has an unread peer message -> UI must keep showing it unread.
  const preCarry = setup(memoryStorage(saved(false)), "on");
  preCarry.receive([message(preCarry.peer, CHANNEL, "pre-carry unread", 20)]);
  expect(rowUnread(preCarry.snapshot(), false, false)).toBe(true);

  // Once carryover has finished (`CARRIED_FLAGS`), on mode switches to relay rows.
  const postCarry = setup(memoryStorage(saved(false), CARRIED_FLAGS), "on");
  postCarry.receive([
    message(postCarry.peer, CHANNEL, "post-carry unread", 20),
  ]);
  expect(rowUnread(postCarry.snapshot(), false, false)).toBe(false);
});

it("marking a channel read shows at once in the store, and the mark waits for the NIP-RS carryover", async () => {
  const h = setup(memoryStorage(saved(true)));
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  await h.session.unread.markChannelRead(CHANNEL);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)?.unread,
  ).toBe(false);
  expect(h.session.relayActivity?.snapshot().totals?.channel).toBe(0);
  // The relay closes the account's carryover on its first mark, and this
  // build runs no carryover, so no mark reaches it.
  await vi.waitFor(() => expect(h.relay.reads()).toHaveLength(1));
  expect(h.relay.writes()).toEqual([]);
});

it.each(["shadow", "on"] as const)(
  "in %s mode, a newer live message after a held mark makes the relay row unread again",
  async (mode) => {
    const h = setup(memoryStorage(saved(true)), mode);
    await h.session.unread.markChannelRead(CHANNEL);
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.unread,
    ).toBe(false);

    h.receive([message(h.peer, CHANNEL, "new after read", 30)], {
      phase: "live",
      channelId: CHANNEL,
    });
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.unread,
    ).toBe(true);
    expect(h.session.relayActivity?.snapshot().totals?.channel).toBe(1);
  },
);

it.each(["shadow", "on"] as const)(
  "in %s mode, a since read returning the same live preview with a different relay at keeps a held mark read",
  async (mode) => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const h = setup(memoryStorage(saved(false)), mode);
    const live = message(h.peer, CHANNEL, "live msg", 30);
    h.relay.read({ rows: [], totals: null, marker: "100.6" });
    await vi.advanceTimersByTimeAsync(0);
    h.receive([live], { phase: "live", channelId: CHANNEL });
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.unread,
    ).toBe(true);

    // Read the live message while writes are held.
    await h.session.unread.markChannelRead(CHANNEL);
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.unread,
    ).toBe(false);

    // Reconnect since read redelivers that same message with a different relay `at`.
    h.relay.read({
      rows: [
        {
          ...conversationRow(CHANNEL, { unread: true, preview: live.id }),
          at: 1796742999,
        },
      ],
      totals: totals({ channel: 1 }),
      marker: "100.7",
    });
    h.state({ status: "retrying", routes: [] });
    h.state({ status: "connected", routes: [] });
    h.establish(undefined, { route: "membership", continuous: true });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.unread,
    ).toBe(false);
    expect(h.session.relayActivity?.snapshot().totals?.channel).toBe(0);
    if (mode === "on")
      expect(rowUnread(h.snapshot(), false, false)).toBe(false);
    vi.restoreAllMocks();
  },
);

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
    memoryStorage(
      {
        v: 1,
        marker: "100.5",
        rows: [
          conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
          conversationRow(DM, { kind: "dm", unread: false, preview: hex("b") }),
          threadRow(top.id, CHANNEL, { unread: false }),
        ],
        totals: totals(),
      },
      CARRIED_FLAGS,
    ),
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

it("a device-marked DM thread reply opens the reply even with a newer NIP-RS-unread top-level message", async () => {
  const h = markable();
  const dmRoot = message(h.viewer, DM, "dm root", 15);
  const dmReply = message(h.peer, DM, "dm thread reply", 16, [
    ["e", dmRoot.id, "", "reply"],
  ]);
  h.receive([dmRoot, dmReply]);
  await h.unread.reading(DM).catchUp(dmReply.id);
  // A newer top-level message still unread only in NIP-RS; the relay lists the DM read.
  const dmNewer = message(h.peer, DM, "newer top-level", 18);
  h.receive([dmNewer]);
  expect(h.unread.inbox().items.filter(hasUnread)).toEqual([]);
  // Mark the earlier thread reply unread on this device: Activity must open that thread.
  await h.mark(DM, dmReply.id);
  const [item] = h.unread.inbox().items.filter(hasUnread);
  expect(item).toMatchObject({
    channelId: DM,
    unreadCount: 1,
    manual: true,
    messageId: dmReply.id,
    rootId: dmRoot.id,
    threadOnly: true,
    preview: "dm thread reply",
    previewMessageId: dmReply.id,
    createdAt: 16,
  });
  // Marking the newer top-level message too clears threadOnly and shows the newer preview.
  await h.mark(DM, dmNewer.id);
  const [mixed] = h.unread.inbox().items.filter(hasUnread);
  expect(mixed).toMatchObject({
    channelId: DM,
    unreadCount: 2,
    manual: true,
    messageId: dmReply.id,
    rootId: dmRoot.id,
    preview: "newer top-level",
    previewMessageId: dmNewer.id,
    createdAt: 18,
  });
  expect(mixed?.threadOnly).toBeUndefined();
});

it("refreshes a device-marked DM reply preview and notifies inbox subscribers when edited after marking", async () => {
  const h = markable();
  const dmRoot = message(h.viewer, DM, "dm root", 15);
  const dmReply = message(h.peer, DM, "original marked reply", 16, [
    ["e", dmRoot.id, "", "reply"],
  ]);
  const dmNewer = message(h.peer, DM, "newer base preview", 18);
  h.receive([dmRoot, dmReply]);
  await h.unread.reading(DM).catchUp(dmReply.id);
  h.receive([dmNewer]);

  // Mark the older reply unread while the newer top-level DM remains the base preview.
  await h.mark(DM, dmReply.id);
  const before = h.unread.inbox().items.find((item) => item.channelId === DM);
  expect(before).toMatchObject({
    preview: "original marked reply",
    previewMessageId: dmReply.id,
  });

  const notified = vi.fn();
  const stop = h.unread.subscribeInbox(notified);
  // Deliver an edit (kind 40003) to the marked reply after Activity was already displayed.
  const edit = signed(h.peer, {
    kind: 40003,
    content: "edited marked reply",
    created_at: 19,
    tags: [
      ["h", DM],
      ["e", dmReply.id],
    ],
  });
  h.receive([edit], { phase: "live", channelId: DM });
  await vi.waitFor(() => expect(notified).toHaveBeenCalled());

  const after = h.unread.inbox().items.find((item) => item.channelId === DM);
  expect(after).toMatchObject({
    preview: "edited marked reply",
    previewMessageId: dmReply.id,
  });
  stop();
});

it("a device-marked DM preview reuses folded edits and image attachment labels, and rejects non-content thread roots", async () => {
  const h = markable();
  const dmRoot = message(h.viewer, DM, "dm root", 15);
  const dmReply = message(h.peer, DM, "old message", 16, [
    ["e", dmRoot.id, "", "reply"],
  ]);
  const replyEdit = signed(h.peer, {
    kind: 40003,
    content: "corrected message",
    created_at: 17,
    tags: [
      ["h", DM],
      ["e", dmReply.id],
    ],
  });
  const imageMsg = message(h.peer, DM, "", 18, [
    ["imeta", "url https://example.org/photo.png", "m image/png"],
  ]);
  const reaction = signed(h.peer, {
    kind: 7,
    content: "+",
    created_at: 19,
    tags: [
      ["h", DM],
      ["e", dmRoot.id],
    ],
  });
  const bogusReply = message(h.peer, DM, "reply to reaction", 20, [
    ["e", reaction.id, "", "root"],
    ["e", reaction.id, "", "reply"],
  ]);
  const newerTop = message(h.peer, DM, "newer top-level", 22);
  h.receive([dmRoot, dmReply, replyEdit, imageMsg, reaction, bogusReply]);
  await h.unread.reading(DM).catchUp(bogusReply.id);
  h.receive([newerTop]);

  // Edited marked reply shows the folded edited preview, not the superseded original.
  await h.mark(DM, dmReply.id);
  expect(h.unread.inbox().items.filter(hasUnread)[0]).toMatchObject({
    channelId: DM,
    messageId: dmReply.id,
    rootId: dmRoot.id,
    threadOnly: true,
    preview: "corrected message",
    previewMessageId: dmReply.id,
    previewMentions: { edited: true },
  });
  await h.unread.markMessageRead(DM, dmReply.id);

  // Image-only marked message shows "Image", not blank.
  await h.mark(DM, imageMsg.id);
  expect(h.unread.inbox().items.filter(hasUnread)[0]).toMatchObject({
    channelId: DM,
    messageId: imageMsg.id,
    preview: "Image",
    previewMessageId: imageMsg.id,
  });
  await h.unread.markMessageRead(DM, imageMsg.id);

  // A reply whose root tag points at a non-content event (reaction) fails closed.
  await h.mark(DM, bogusReply.id);
  const [bogus] = h.unread.inbox().items.filter(hasUnread);
  expect(bogus).toMatchObject({
    channelId: DM,
    messageId: bogusReply.id,
    rootUnknown: true,
    preview: "reply to reaction",
  });
  expect(bogus?.rootId).toBeUndefined();
  expect(bogus?.threadOnly).toBeUndefined();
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

it.each([
  ["shadow", true],
  ["on", true],
  ["1", true],
  ["off", false],
] as const)(
  "session builds the relay activity store when mode is %s (%s)",
  (flag, built) => {
    const h = setup(memoryStorage(saved(true)), flag);
    expect(h.session.relayActivity !== undefined).toBe(built);
  },
);

it("shadow mode keeps UI unread on NIP-RS while loading relay state in the background", () => {
  const h = setup(memoryStorage(saved(true)), "shadow");
  expect(h.session.relayActivity?.mode).toBe("shadow");
  expect(h.session.relayActivity?.snapshot().totals?.channel).toBe(1);
  // Relay lists the channel unread, but NIP-RS has no unread evidence: UI shows read.
  expect(rowUnread(h.snapshot(), false, false)).toBe(false);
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

it("your own live message reads its row at once only when you sent it here", async () => {
  const h = setup();
  const live = (event: RelayEvent) =>
    h.receive([event], { phase: "live", channelId: CHANNEL });
  // The relay sent this one at the time you had scheduled, on any device.
  live(message(h.viewer, CHANNEL, "scheduled", 20));
  expect(rowUnread(h.snapshot(), false, false)).toBe(true);
  h.session.messages.send(CHANNEL, "back now");
  await vi.waitFor(() => expect(h.published).toHaveLength(1));
  for (const event of h.published) live(event);
  expect(rowUnread(h.snapshot(), false, false)).toBe(false);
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

it("a session runs one-time NIP-RS carryover, opens the hold, persists carried, and sends later marks", async () => {
  vi.stubEnv("VITE_BUZZ_RELAY_V1_UNREAD", "shadow");
  const viewer = keypair();
  const peer = keypair();
  const relayKey = keypair();
  const relay = scriptedRelay();
  for (let i = 0; i < 6; i++)
    relay.read({ rows: [], totals: null, marker: `100.${6 + i}` });
  relay.write(applied(1)); // carry_unread
  relay.write(applied(1)); // post-carryover mark_through
  const secondWrite = new Promise<void>((go) => {
    const request = relay.host.request;
    let writes = 0;
    relay.host.request = (path, body, signal) => {
      const response = request(path, body, signal);
      if (body !== undefined && ++writes === 2) go();
      return response;
    };
  });

  const unreadMsg = message(peer, CHANNEL, "unread before switch", 20);
  const rosterEvents = [
    roster(relayKey, CHANNEL, [viewer.pubkey], 10),
    metadata(relayKey, CHANNEL, CHANNEL, 10),
  ];
  const nipRsEvent = await signReadState(
    {
      slot: "a".repeat(32),
      createdAt: 15,
      blob: { v: 1, client_id: "device-1", contexts: { [CHANNEL]: 12 } },
    },
    viewer.secret,
    15,
  );
  const storage = memoryStorage(saved(false));
  const shadowReports = createShadowReportRegistry();
  let journal: ReadJournal | undefined;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relayKey.pubkey,
      query: async (filters) => {
        const kinds = filters.flatMap((f) => f.kinds ?? []);
        if (kinds.includes(30078)) return [nipRsEvent];
        if (kinds.includes(39002) || kinds.includes(39000)) return rosterEvents;
        if (kinds.includes(9)) return [unreadMsg];
        return [];
      },
      media: () => undefined,
      activityApi: relay.host,
      readState: {
        decode: async (events: readonly RelayEvent[]) =>
          decodeReadState(events, viewer.secret),
        sign: async (intent: ReadStateSigning) =>
          signReadState(intent, viewer.secret),
        publish: async () => {},
      },
      subscribe: () => ({ update() {}, retry() {}, dispose() {} }),
    },
    {
      readStateFloor: () => 0,
      activityStorage: storage,
      shadowReports,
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
  owner.session.channels.ensureList();
  await owner.session.unread.ensure();

  // Carryover runs end-to-end: sends carry_unread, persists carried, opens the hold.
  await vi.waitFor(() =>
    expect(shadowReports.snapshot()?.carryover).toBe("done"),
  );
  expect(storage.flagValue).toEqual({
    v: 1,
    carried: true,
    mutesMoved: true,
  });
  expect(relay.writes()[0]?.body).toEqual({
    intents: [{ type: "carry_unread", target: { channel_id: CHANNEL } }],
  });

  // With carryover settled and the hold open, a local read now POSTs mark_through.
  await owner.session.unread.markChannelRead(CHANNEL);
  await secondWrite;
  expect(relay.writes()).toHaveLength(2);
  expect(relay.writes()[1]?.body).toMatchObject({
    intents: [{ type: "mark_through", target: { channel_id: CHANNEL } }],
  });
  shadowReports.dispose();
});

it("on a relay without /buzz/v1, each confirmed NIP-RS publish refreshes the shadow timing report", async () => {
  vi.useFakeTimers();
  vi.stubEnv("VITE_BUZZ_RELAY_V1_UNREAD", "shadow");
  const viewer = keypair();
  const peer = keypair();
  const relayKey = keypair();
  const shadowReports = createShadowReportRegistry();
  const published: RelayEvent[] = [];
  let receive: LiveCallbacks["receive"] = () => {};
  let journal: ReadJournal | undefined;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relayKey.pubkey,
      query: async (filters) =>
        filters.some((f) => f.kinds?.includes(30078))
          ? published.slice(-1)
          : [],
      media: () => undefined,
      readState: {
        decode: async (events: readonly RelayEvent[]) =>
          decodeReadState(events, viewer.secret),
        sign: async (intent: ReadStateSigning) =>
          signReadState(intent, viewer.secret),
        publish: async (event: RelayEvent) => {
          published.push(event);
        },
      },
      subscribe(callbacks) {
        receive = callbacks.receive;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      shadowReports,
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
    message(peer, CHANNEL, "unread", 20),
  ]);
  const publishCount = () =>
    shadowReports.snapshot()?.health?.timing?.nipRsPublishMs.count ?? 0;
  expect(shadowReports.snapshot()?.relay).toBe("unsupported");
  expect(publishCount()).toBe(0);

  await owner.session.unread.markChannelRead(CHANNEL);
  // Past the read-state publish debounce.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(published).toHaveLength(1);
  expect(publishCount()).toBe(1);
  shadowReports.dispose();
});

/** A session over a relay that keeps a read position by arrival. */
function arrivalSession(first: RelayEvent, peer: ReturnType<typeof keypair>) {
  const arrived: RelayEvent[] = [first];
  let manual = false;
  let through = -1;
  let marker = 0;
  const marks: string[][] = [];
  /** What the relay holds, whatever this device last read of it. */
  const relayUnread = () => manual || through < arrived.length - 1;
  const row = () =>
    conversationRow(CHANNEL, {
      unread: relayUnread(),
      preview: (arrived.at(-1) as RelayEvent).id,
    });
  const h = setup(
    memoryStorage(undefined, CARRIED_FLAGS),
    "on",
    peer,
    keypair(),
    {
      query: async () => [
        roster(h.relayKey, CHANNEL, [h.viewer.pubkey, peer.pubkey], 11),
      ],
      activityApi: {
        async request(_path, body) {
          const intents = (body as { intents?: { message_id: string }[] })
            ?.intents;
          if (!intents)
            return Response.json({
              rows: [row()],
              totals: totals(),
              next: null,
              marker: `100.${++marker}`,
            });
          manual = false;
          marks.push(intents.map((i) => i.message_id));
          for (const i of intents)
            through = Math.max(
              through,
              arrived.findIndex(({ id }) => id === i.message_id),
            );
          return Response.json({
            outcomes: intents.map(() => ({ status: "applied" })),
            rows: [row()],
          });
        },
      },
    },
  );
  return {
    ...h,
    arrived,
    marks,
    relayUnread,
    markUnreadElsewhere() {
      manual = true;
    },
    row: () =>
      [...(h.session.relayActivity?.snapshot().rows.values() ?? [])][0],
  };
}

/** A connected session with `first` read at the bottom, and `dwell`: shown
 * `shown`, then caught up through `id`. The reconnect read waits a random
 * 0-10 s: it is kept past the dwell, so a replayed message is not on the row
 * yet when the reader catches up. */
async function readAtBottom() {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  onTestFinished(() => random.mockRestore());
  const peer = keypair();
  const now = Math.floor(Date.now() / 1000);
  const first = message(peer, CHANNEL, "first", now - 100);
  const h = arrivalSession(first, peer);
  h.session.channels.ensureList();
  await h.session.unread.ensure();
  h.receive([first], { phase: "live", channelId: CHANNEL });
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: false });
  await vi.advanceTimersByTimeAsync(20_000);
  async function dwell(id: string, shown = [id]) {
    const reading = h.session.unread.reading(CHANNEL);
    reading.view(shown, () => true);
    await vi.advanceTimersByTimeAsync(300);
    expect(await reading.catchUp(id)).toBe(true);
    await reading.observe(shown);
    reading.dispose();
  }
  await dwell(first.id);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.row()?.unread).toBe(false);
  return { ...h, peer, now, first, dwell };
}

it.each([
  ["live", "post"],
  ["replay", "post"],
  ["live", "also sent to channel"],
  ["replay", "also sent to channel"],
] as const)(
  "a message read at the bottom is marked read on the relay (%s, %s)",
  async (phase, kind) => {
    const h = await readAtBottom();
    // The next message arrives while the reader sits at the bottom.
    const next = message(
      h.peer,
      CHANNEL,
      "next",
      h.now - 10,
      kind === "post"
        ? []
        : [
            ["e", h.first.id, "", "reply"],
            ["broadcast", "1"],
          ],
    );
    h.arrived.push(next);
    if (phase === "replay") {
      h.state({ status: "retrying", routes: [] });
      h.state({ status: "connected", routes: [] });
    }
    h.receive([next], { phase, channelId: CHANNEL });
    if (phase === "replay")
      h.establish(undefined, { route: "membership", continuous: true });
    // Its row mounts, so the timeline dwells once. The channel's catch-up
    // message is its newest top-level post.
    const bottom = kind === "post" ? next.id : h.first.id;
    await h.dwell(bottom, [h.first.id, next.id]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(h.row()?.preview?.id).toBe(next.id);
    expect(h.row()?.unread).toBe(false);
    // Staying at the bottom after a fresh list read sends no more marks.
    const sent = h.marks.length;
    await h.dwell(bottom, [h.first.id, next.id]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.marks).toHaveLength(sent);
    // Once that read is old, rereading writes once, not on every dwell, and
    // only the catch-up message: the relay already has the rest.
    for (let at = 0; at < 5; at++) await h.dwell(bottom, [h.first.id, next.id]);
    expect(h.marks.slice(sent)).toEqual([[bottom]]);
  },
);

it.each(["after a reconnect", "on the same connection"] as const)(
  "rereading marks a channel marked unread on another device %s",
  async (when) => {
    const h = await readAtBottom();
    if (when === "after a reconnect")
      h.state({ status: "retrying", routes: [] });
    h.markUnreadElsewhere();
    if (when === "after a reconnect") {
      h.state({ status: "connected", routes: [] });
      h.establish(undefined, { route: "membership", continuous: true });
    } else await vi.advanceTimersByTimeAsync(10_000);
    // Before the next list read, the row still lists read.
    await h.dwell(h.first.id);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.relayUnread()).toBe(false);
  },
);

/** A relay that lists unread conversations whose messages only a read by id
 * returns, as when busier channels fill the newest sample. */
function behindBusyChannels(flags?: unknown) {
  const peer = keypair();
  const viewer = keypair();
  const root = message(peer, CHANNEL, "a question", 10);
  const own = message(viewer, CHANNEL, "my answer", 11, [
    ["e", root.id, "", "reply"],
  ]);
  const reply = message(peer, CHANNEL, "quiet answer", 12, [
    ["e", root.id, "", "reply"],
  ]);
  const dm = message(peer, DM, "quiet hello", 13);
  const solo = message(peer, "chat", "quiet result", 14);
  const read = message(peer, "read-dm", "already read", 15);
  let channels: RelayEvent[] = [];
  const byId: string[][] = [];
  const relay = {
    fails: false,
    /** Holds each read by id until it resolves. */
    held: undefined as Promise<void> | undefined,
    rows: [
      conversationRow(DM, { kind: "dm", preview: dm.id }),
      conversationRow("chat", { kind: "solo", preview: solo.id }),
      conversationRow("read-dm", {
        kind: "dm",
        unread: false,
        preview: read.id,
      }),
      threadRow(root.id, CHANNEL, { preview: reply.id }),
    ],
  };
  const marks: unknown[] = [];
  const host = {
    query: async (filters: readonly ReadFilter[]) => {
      const named = filters.flatMap((filter) =>
        filter.ids ? [[...filter.ids]] : [],
      );
      byId.push(...named);
      if (named.length) await relay.held;
      return filters.flatMap((filter) => {
        if (filter.authors?.includes(viewer.pubkey) && filter["#e"])
          return [own];
        if (filter.kinds?.some((kind) => kind === 39000 || kind === 39002))
          return channels;
        if (!filter.ids) return [];
        if (relay.fails) throw new Error("unavailable");
        return [root, reply, dm, solo, read].filter((event) =>
          filter.ids?.includes(event.id),
        );
      });
    },
    activityApi: {
      async request(_path: string, body?: unknown) {
        if (body !== undefined) {
          const { intents } = body as { intents: unknown[] };
          marks.push(...intents);
          return Response.json(applied(intents.length));
        }
        return Response.json({
          rows: relay.rows,
          totals: totals({ dm: 1, solo: 1, thread: 1 }),
          marker: "100.6",
        });
      },
    },
  };
  const storage = memoryStorage(undefined, flags);
  const h = setup(storage, "on", peer, viewer, host, []);
  channels = Object.entries<string[]>({
    [CHANNEL]: [],
    [DM]: ["dm"],
    "read-dm": ["dm"],
    chat: ["stream", "buzz.solo"],
  }).flatMap(([id, types]) => [
    roster(h.relayKey, id, [viewer.pubkey], 10),
    metadata(
      h.relayKey,
      id,
      id,
      10,
      types.map((type) => ["t", type]),
    ),
  ]);
  h.receive(channels);
  return {
    ...h,
    ...{ root, reply, dm, solo, byId, marks, upstream: relay },
    unread: () => h.session.unread.inbox().items.filter(hasUnread),
  };
}

it("Activity lists unread conversations whose messages the newest sample missed, and reads them", async () => {
  const h = behindBusyChannels(CARRIED_FLAGS);
  const thread = { kind: "thread", channelId: CHANNEL, rootId: h.root.id };
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(h.unread()).toMatchObject([
      { channelId: "chat", preview: "quiet result" },
      { channelId: DM, preview: "quiet hello" },
      { target: thread, preview: "quiet answer" },
    ]),
  );
  // One read, and nothing for the row the relay lists read.
  const missed = [h.root, h.reply, h.dm, h.solo].map(({ id }) => id).sort();
  expect(h.byId.map((ids) => [...ids].sort())).toEqual([missed]);

  const [chat, , reply] = h.unread();
  if (!chat || !reply) throw new Error("not listed");
  await h.session.unread.markReadThrough(reply.readThrough);
  await h.session.unread.markTimelineRead("chat", chat.messageIds);
  await h.session.unread.prepareChannelRead(DM)();
  expect(h.unread()).toEqual([]);
  await vi.waitFor(() =>
    expect(h.marks).toEqual(
      expect.arrayContaining(
        [
          [{ channel_id: CHANNEL, root_id: h.root.id }, h.reply.id],
          [{ channel_id: "chat" }, h.solo.id],
          [{ channel_id: DM }, h.dm.id],
        ].map(([target, message_id]) => ({
          type: "mark_through",
          target,
          message_id,
        })),
      ),
    ),
  );
});

it("missed messages are read once carryover finishes, and again only after a list read or repair", async () => {
  vi.useFakeTimers();
  const h = behindBusyChannels();
  h.upstream.fails = true;
  await h.session.unread.ensure();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.byId).toHaveLength(0);
  // Carryover waits for these, and has nothing to carry.
  h.session.channels.ensureList();
  await h.session.sidebarPreferences.ensure();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.byId).toHaveLength(1);

  h.upstream.fails = false;
  // A reply's thread lookup is evidence too, but not a repair.
  h.receive([
    message(h.peer, CHANNEL, "live", 20, [["e", hex("d"), "", "reply"]]),
  ]);
  h.unread();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.byId.filter((ids) => ids.includes(h.dm.id))).toHaveLength(1);
  expect(h.unread()).toEqual([]);

  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.advanceTimersByTimeAsync(15_000);
  await vi.waitFor(() => expect(h.unread()).toHaveLength(3));
});

it("missed messages are read one pass at a time, and only new ones until the next repair", async () => {
  vi.useFakeTimers();
  const h = behindBusyChannels(CARRIED_FLAGS);
  // Your message from another device, in an unread conversation, has the list
  // read again.
  const listRead = async (at: number) => {
    h.receive([message(h.viewer, "chat", "sent elsewhere", at)], {
      phase: "live",
      channelId: "chat",
    });
    await vi.advanceTimersByTimeAsync(2_000);
  };
  let release = () => {};
  const hold = () => {
    h.upstream.held = new Promise((resolve) => {
      release = resolve;
    });
  };
  hold();
  await h.session.unread.ensure();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(h.byId).toHaveLength(1);

  // The relay lists a thread whose root it no longer has.
  const gone = hex("e");
  h.upstream.rows.push(threadRow(gone, CHANNEL, { preview: h.reply.id }));
  await listRead(20);
  expect(h.byId).toHaveLength(1);
  release();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.byId.slice(1)).toEqual([[gone]]);
  await listRead(21);
  expect(h.byId).toHaveLength(2);

  hold();
  await h.session.unread.refresh();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.byId.slice(2)).toEqual([[gone]]);
  // A repair during a read asks again after it.
  await h.session.unread.refresh();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.byId).toHaveLength(3);
  release();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.byId.slice(3)).toEqual([[gone]]);
});

it("counts untagged replies after a local tag when relay Activity is on, while respecting relay-muted threads and explicit unfollow", async () => {
  const peer = keypair();
  const viewer = keypair();
  vi.useFakeTimers();
  const activeRoot = message(peer, CHANNEL, "active thread", 10);
  const activeTag = message(peer, CHANNEL, "hi @viewer", 11, [
    ["e", activeRoot.id, "", "root"],
    ["e", activeRoot.id, "", "reply"],
    ["p", viewer.pubkey],
  ]);
  const activeLater = message(peer, CHANNEL, "follow-up", 12, [
    ["e", activeRoot.id, "", "root"],
    ["e", activeRoot.id, "", "reply"],
  ]);
  const mutedRoot = message(peer, CHANNEL, "muted thread", 13);
  const mutedTag = message(peer, CHANNEL, "muted @viewer", 14, [
    ["e", mutedRoot.id, "", "root"],
    ["e", mutedRoot.id, "", "reply"],
    ["p", viewer.pubkey],
  ]);
  const mutedLater = message(peer, CHANNEL, "after mute", 15, [
    ["e", mutedRoot.id, "", "root"],
    ["e", mutedRoot.id, "", "reply"],
  ]);
  const lookups: ReadFilter[] = [];
  const h = setup(
    memoryStorage(
      {
        v: 1,
        marker: "100.5",
        rows: [
          conversationRow(CHANNEL, { unread: false, preview: activeRoot.id }),
          threadRow(activeRoot.id, CHANNEL, {
            unread: true,
            preview: activeLater.id,
          }),
          {
            ...threadRow(mutedRoot.id, CHANNEL, {
              unread: false,
              preview: mutedLater.id,
            }),
            state: "muted" as const,
          },
        ],
        totals: totals({ thread: 1 }),
      },
      CARRIED_FLAGS,
    ),
    "1",
    peer,
    viewer,
    {
      activityApi: {
        request: async () =>
          Response.json({ rows: [], totals: null, marker: "100.6" }),
      },
      query: async (filters) => {
        for (const filter of filters)
          if (filter.authors && filter["#e"]) lookups.push(filter);
        return [];
      },
    },
  );
  h.receive([
    metadata(h.relayKey, CHANNEL, "general"),
    roster(h.relayKey, CHANNEL, [viewer.pubkey, peer.pubkey]),
  ]);
  // The first successful delta confirms the saved mute before live delivery.
  await vi.advanceTimersByTimeAsync(0);
  h.receive(
    [activeRoot, activeTag, activeLater, mutedRoot, mutedTag, mutedLater],
    {
      phase: "live",
      channelId: CHANNEL,
    },
  );

  const activeTarget = {
    kind: "thread" as const,
    channelId: CHANNEL,
    rootId: activeRoot.id,
  };
  const mutedTarget = {
    kind: "thread" as const,
    channelId: CHANNEL,
    rootId: mutedRoot.id,
  };
  expect(h.session.unread.following(CHANNEL, activeRoot.id)).toBe(true);
  expect(h.session.unread.following(CHANNEL, mutedRoot.id)).toBe(false);
  expect(h.session.unread.attention(CHANNEL, mutedTag.id)).toMatchObject({
    category: "mention",
    unread: true,
  });
  await vi.waitFor(() =>
    expect(h.session.unread.attention(CHANNEL, mutedLater.id)).toMatchObject({
      status: "ineligible",
      unread: false,
    }),
  );
  await vi.waitFor(() =>
    expect(h.session.unread.inbox().items.filter(hasUnread)).toMatchObject([
      { target: mutedTarget, preview: "muted @viewer" },
      { target: activeTarget, preview: "follow-up" },
    ]),
  );
  await Promise.resolve();
  expect(lookups.some((filter) => filter["#e"]?.includes(activeRoot.id))).toBe(
    false,
  );

  // Explicit unfollow overrides a local tag (only the mention itself remains).
  await h.session.unread.follow(CHANNEL, activeRoot.id, false);
  expect(h.session.unread.following(CHANNEL, activeRoot.id)).toBe(false);
  expect(h.session.unread.attention(CHANNEL, activeLater.id)).toMatchObject({
    status: "ineligible",
    unread: false,
  });
});

it.each([
  { savedList: false, muted: true },
  { savedList: true, muted: true },
  { savedList: false, muted: false },
  { savedList: true, muted: false },
])(
  "holds tag-only replies until the first Activity read (saved $savedList, muted $muted)",
  async ({ savedList, muted }) => {
    vi.useFakeTimers();
    const peer = keypair();
    const viewer = keypair();
    const root = message(peer, CHANNEL, "root", 10);
    const reply = ["e", root.id, "", "reply"];
    const tag = message(peer, CHANNEL, "tag", 11, [
      reply,
      ["p", viewer.pubkey],
    ]);
    const later = message(peer, CHANNEL, "later", 12, [reply]);
    const row = threadRow(root.id, CHANNEL, {
      preview: later.id,
      unread: false,
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = setup(
      memoryStorage(
        savedList ? { ...saved(false), rows: [row] } : undefined,
        CARRIED_FLAGS,
      ),
      "on",
      peer,
      viewer,
      {
        activityApi: {
          async request() {
            await held;
            return Response.json({
              rows: [
                { ...row, state: muted ? "muted" : "default", unread: !muted },
              ],
              totals: totals({ thread: muted ? 0 : 1 }),
              marker: "100.6",
              next: null,
            });
          },
        },
      },
    );
    const { unread } = h.session;
    h.receive([root, tag, later], { phase: "live", channelId: CHANNEL });
    const attention = () => unread.attention(CHANNEL, later.id);
    attention();
    await vi.advanceTimersByTimeAsync(1000);
    expect(unread.attention(CHANNEL, tag.id).category).toBe("mention");
    expect(attention()).toMatchObject({
      status: "unknown",
      pending: true,
      unread: false,
    });
    expect(unread.following(CHANNEL, root.id)).toBe(false);
    expect(unread.activity(CHANNEL).items?.[0]?.unreadCount).toBe(1);
    const settled: string[] = [];
    const stop = unread.subscribeSync(() => {
      if (!attention().pending) settled.push(attention().status);
    });
    release();
    await vi.advanceTimersByTimeAsync(1);
    stop();
    expect(settled).toContain(muted ? "ineligible" : "eligible");
    expect(unread.following(CHANNEL, root.id)).toBe(!muted);
    expect(attention().unread).toBe(!muted);
    expect(unread.activity(CHANNEL).items?.[0]?.unreadCount).toBe(
      muted ? 1 : 2,
    );
  },
);
