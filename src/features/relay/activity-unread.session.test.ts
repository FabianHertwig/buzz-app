import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { ActivityApiHost } from "./activity-api";
import type { ReadFilter, RelayEvent } from "./events";
import type { LiveCallbacks, LiveProvenance, OwnFilter, OwnSink } from "./live";
import { overrideActive } from "./read-state-model";
import { readJournal, type ReadJournal } from "./read-state-storage";
import { createRelaySession } from "./session";
import { hasUnread } from "./inbox";
import type { ReadStateSigning } from "./read-state-host";
import { rowUnread } from "./unread";
import {
  applied,
  conversationRow,
  DM as DM_UUID,
  hex,
  memoryStorage,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";
import { memoryThreadFollows } from "./thread-follows";
import { createShadowReportRegistry } from "./activity-shadow";
import { DM_VISIBILITY_KIND } from "./channel-lifecycle-protocol";
import { resurfaceHiddenDms } from "./dm-resurfacing";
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
  v: 2,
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
    /** A host that cannot sign or publish read state. */
    readOnlyReadState?: true;
  } = {},
  preferredMutes?: string[],
  /** The read state saved before a restart. */
  journal?: ReadJournal,
) {
  vi.stubEnv("VITE_BUZZ_RELAY_V1_UNREAD", flag);
  const { readOnlyReadState, ...host } = relayHost;
  const relayKey = keypair();
  const relay = scriptedRelay();
  let receive: (
    events: readonly RelayEvent[],
    provenance?: LiveProvenance,
  ) => void = () => {};
  let established: LiveCallbacks["established"] = () => {};
  let state: LiveCallbacks["state"] = () => {};
  let saving: Promise<void> | undefined;
  const published: RelayEvent[] = [];
  const follows: { filters: readonly OwnFilter[]; sink: OwnSink }[] = [];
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
      ...host,
      readState: {
        decode: async (events: readonly RelayEvent[]) =>
          decodeReadState(events, viewer.secret),
        ...(readOnlyReadState
          ? {}
          : {
              sign: async (intent: ReadStateSigning) =>
                signReadState(intent, viewer.secret),
              publish: async () => {},
            }),
      },
      subscribe(callbacks) {
        receive = callbacks.receive;
        established = callbacks.established;
        state = callbacks.state;
        return {
          update() {},
          retry() {},
          dispose() {},
          followOwn(filters, sink) {
            follows.push({ filters, sink });
            return () => {};
          },
        };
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
          await saving;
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
    follows,
    receive,
    snapshot,
    /** Holds every save of the read state until the result is called. */
    holdSaves() {
      let release = () => {};
      saving = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
    /** The saved read state, for a restart. */
    journal: () => journal,
    /** The read positions saved for NIP-RS. */
    frontiers: () => journal?.state.frontiers ?? {},
    /** How many times read state has been saved. */
    revision: () => journal?.revision ?? 0,
    /** The device-only Marks as unread saved, by key. */
    localUnread: () => journal?.localUnread ?? {},
    /** Whether the saved read state has the conversation marked unread. */
    markedUnread: (channelId: string) =>
      overrideActive(
        journal?.state.overrides[channelId],
        journal?.state.frontiers[channelId],
      ),
    /** Another window's Mark as unread, saved to the shared journal: synced
     * for a conversation (read through `readThrough` first, when given), on
     * this device for a thread or a message. */
    markUnreadElsewhere(key: string, readThrough?: number) {
      if (!journal) throw new Error("Read state not saved yet");
      const revision = journal.revision + 1;
      const frontiers = {
        ...journal.state.frontiers,
        ...(readThrough !== undefined && { [key]: readThrough }),
      };
      journal = readJournal(
        /^(thread|msg):/.test(key)
          ? {
              ...journal,
              revision,
              localUnread: { ...journal.localUnread, [key]: revision },
            }
          : {
              ...journal,
              state: {
                frontiers,
                overrides: {
                  ...journal.state.overrides,
                  [key]: {
                    set: Math.floor(Date.now() / 1000),
                    clear: 0,
                    baseline: frontiers[key] ?? 0,
                  },
                },
              },
            },
        viewer.pubkey,
      );
    },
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

/** A session whose relay answers the first list read with `rows`, so the
 * list is fresh at once: a read scripted after `setup` waits out the failed
 * first read's backoff. */
function listed(
  rows: ReturnType<typeof conversationRow>[],
  flag = "1",
  readOnlyReadState?: true,
) {
  const relay = scriptedRelay();
  relay.read({
    rows,
    totals: totals({ channel: rows.length }),
    marker: "100.6",
  });
  const h = setup(undefined, flag, keypair(), keypair(), {
    activityApi: relay.host,
    ...(readOnlyReadState ? { readOnlyReadState } : {}),
  });
  return { ...h, relay };
}

it.each([
  ["channel", false],
  ["dm", true],
  ["solo", false],
])(
  "a whole-row read reaches a %s after its only marked message was deleted",
  async (kind, all) => {
    const id = hex("c");
    const row = { ...conversationRow(CHANNEL, { kind }), preview: null };
    const relay = scriptedRelay();
    relay.read({
      rows: [{ ...row, unread_from: id }],
      totals: totals({ [kind]: 1 }),
      marker: "100.6",
    });
    const h = setup(
      memoryStorage(undefined, CARRIED_FLAGS),
      "1",
      keypair(),
      keypair(),
      { activityApi: relay.host },
    );
    await h.session.unread.ensure();
    const current = () =>
      h.session.relayActivity?.snapshot().rows.get(`${kind}:${CHANNEL}`);
    await vi.waitFor(() => expect(current()?.unreadFrom).toBe(id));
    const next = all
      ? {
          ...conversationRow(CHANNEL, { kind, preview: hex("d") }),
          read_through: { id, at: 1796742806 },
        }
      : { ...row, unread: false, read_through: { id, at: 1796742806 } };
    relay.write(applied(1, [next]));
    if (all) await h.session.unread.markAllChannelsRead();
    else await h.session.unread.markChannelRead(CHANNEL);
    await vi.waitFor(() =>
      expect(relay.writes()[0]?.body).toMatchObject({
        intents: [
          {
            type: "mark_through",
            target: { channel_id: CHANNEL },
            message_id: id,
          },
        ],
      }),
    );
    // A new arrival returned with the sweep must stay unread.
    await vi.waitFor(() => expect(current()?.readAt).toBe(1796742806));
    expect(current()?.unread).toBe(all);
    if (all) expect(current()?.preview?.id).toBe(hex("d"));
  },
);

it("Mark all as read saves the read position of a conversation only the relay lists as unread", async () => {
  const h = listed([
    conversationRow(CHANNEL, {
      unread: true,
      preview: hex("b"),
      createdAt: 1796742900,
    }),
  ]);
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.preview?.id,
    ).toBe(hex("b")),
  );
  // None of its messages is loaded here, as when a repair's sample missed them.
  expect(h.session.unread.messages?.(CHANNEL).items).toBeNull();
  h.relay.write(applied(1));
  await h.session.unread.markAllChannelsRead();
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  // Through the previewed message's time, not the click's: a message that
  // arrives later that second stays unread on other clients too.
  expect(h.frontiers()[CHANNEL]).toBe(1796742900);
});

it("Mark all as read saves a relay-listed conversation's read position through a newer message loaded here", async () => {
  const h = listed([
    conversationRow(CHANNEL, {
      unread: true,
      preview: hex("b"),
      createdAt: 1796742900,
    }),
  ]);
  // The viewer's own later message: loaded here, and not unread.
  h.receive([message(h.viewer, CHANNEL, "mine", 1796742950)]);
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.preview?.id,
    ).toBe(hex("b")),
  );
  expect(h.frontiers()[CHANNEL]).toBeUndefined();
  h.relay.write(applied(1));
  await h.session.unread.markAllChannelsRead();
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  expect(h.frontiers()[CHANNEL]).toBe(1796742950);
});

it("Mark all as read on a host that can't sync read state sends the relay mark and saves no read position", async () => {
  const h = listed(
    [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
    "1",
    true,
  );
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.preview?.id,
    ).toBe(hex("b")),
  );
  h.relay.write(applied(1));
  await h.session.unread.markAllChannelsRead();
  await vi.waitFor(() =>
    expect(h.relay.writes()[0]?.body).toMatchObject({
      intents: [{ type: "mark_through", target: { channel_id: CHANNEL } }],
    }),
  );
  expect(h.frontiers()[CHANNEL]).toBeUndefined();
});

it("Mark all as read saves those read positions in one write, leaving out a conversation marked unread since the click", async () => {
  const [second, marked] = ["second", "marked"];
  const h = listed([
    conversationRow(CHANNEL, { unread: true, preview: hex("b") }),
    conversationRow(second, { unread: true, preview: hex("c") }),
    conversationRow(marked, { unread: true, preview: hex("d") }),
  ]);
  h.receive(
    [second, marked].flatMap((id) => [
      roster(h.relayKey, id, [h.viewer.pubkey], 10),
      metadata(h.relayKey, id, id, 10),
    ]),
  );
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${marked}`)?.preview
        ?.id,
    ).toBe(hex("d")),
  );
  h.relay.write(applied(2));
  const before = h.revision();
  const done = h.session.unread.markAllChannelsRead();
  h.markUnreadElsewhere(marked);
  await done;
  expect(h.revision()).toBe(before + 1);
  expect(h.frontiers()).toMatchObject({
    [CHANNEL]: 1796742805,
    [second]: 1796742805,
  });
  expect(h.frontiers()[marked]).toBeUndefined();
  // Its relay row stays unread too.
  await vi.waitFor(() =>
    expect(h.relay.writes()[0]?.body).toMatchObject({
      intents: [
        { type: "mark_through", target: { channel_id: CHANNEL } },
        { type: "mark_through", target: { channel_id: second } },
      ],
    }),
  );
});

it("Mark all as read leaves out a conversation whose thread was marked unread since the click", async () => {
  const second = "second";
  const h = listed([
    conversationRow(CHANNEL, { unread: true, preview: hex("b") }),
    conversationRow(second, { unread: true, preview: hex("c") }),
  ]);
  // A thread held here, with nothing unread in it.
  const root = message(h.viewer, CHANNEL, "root", 1796742000);
  h.receive([
    roster(h.relayKey, second, [h.viewer.pubkey], 10),
    metadata(h.relayKey, second, second, 10),
    root,
  ]);
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${second}`)?.preview
        ?.id,
    ).toBe(hex("c")),
  );
  h.relay.write(applied(1));
  const done = h.session.unread.markAllChannelsRead();
  h.markUnreadElsewhere(`thread:${root.id}`);
  await done;
  // Reading the conversation past the thread would end its mark.
  expect(h.frontiers()[CHANNEL]).toBeUndefined();
  expect(h.frontiers()[second]).toBe(1796742805);
  await vi.waitFor(() =>
    expect(h.relay.writes()[0]?.body).toMatchObject({
      intents: [{ type: "mark_through", target: { channel_id: second } }],
    }),
  );
});

it("Mark all as read clears the Marks as unread another window saved just before the click, on a conversation and on a thread of it not loaded here", async () => {
  const root = hex("e");
  const h = listed([
    conversationRow(CHANNEL, { unread: true, preview: hex("b") }),
    threadRow(root, CHANNEL),
  ]);
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.preview?.id,
    ).toBe(hex("b")),
  );
  h.relay.write(applied(2));
  // The conversation was read through its last message, then marked unread:
  // saved, and not yet loaded by this window.
  h.markUnreadElsewhere(CHANNEL, 1796742805);
  h.markUnreadElsewhere(`thread:${root}`);
  expect(h.markedUnread(CHANNEL)).toBe(true);
  await h.session.unread.markAllChannelsRead();
  await vi.waitFor(() =>
    expect(h.relay.writes()[0]?.body).toMatchObject({
      intents: [
        { type: "mark_through", target: { channel_id: CHANNEL } },
        {
          type: "mark_through",
          target: { channel_id: CHANNEL, root_id: root },
        },
      ],
    }),
  );
  expect(h.relay.writes()).toHaveLength(1);
  // The read position has nowhere to go; the marks are cleared all the same.
  expect(h.frontiers()[CHANNEL]).toBe(1796742805);
  expect(h.markedUnread(CHANNEL)).toBe(false);
  expect(h.localUnread()).toEqual({});
});

it("Mark all as read leaves out a conversation whose thread, not loaded here, was marked unread since the click", async () => {
  const threaded = "threaded";
  const root = hex("e");
  const h = listed([
    conversationRow(CHANNEL, { unread: true, preview: hex("b") }),
    // Only this thread is unread in its conversation.
    threadRow(root, threaded),
  ]);
  h.receive([
    roster(h.relayKey, threaded, [h.viewer.pubkey], 10),
    metadata(h.relayKey, threaded, threaded, 10),
  ]);
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.preview?.id,
    ).toBe(hex("b")),
  );
  h.relay.write(applied(1));
  const done = h.session.unread.markAllChannelsRead();
  h.markUnreadElsewhere(`thread:${root}`);
  await done;
  expect(h.frontiers()[threaded]).toBeUndefined();
  expect(h.frontiers()[CHANNEL]).toBe(1796742805);
  // The thread's relay row stays unread too.
  await vi.waitFor(() =>
    expect(h.relay.writes()[0]?.body).toMatchObject({
      intents: [{ type: "mark_through", target: { channel_id: CHANNEL } }],
    }),
  );
});

it("Mark all as read in a workspace saves read positions for its conversations only, one with just an unread thread among them", async () => {
  const [inside, outside] = ["inside", "outside"];
  const h = listed([
    threadRow(hex("e"), inside),
    conversationRow(outside, { unread: true, preview: hex("c") }),
  ]);
  h.receive(
    [inside, outside].flatMap((id) => [
      roster(h.relayKey, id, [h.viewer.pubkey], 10),
      metadata(h.relayKey, id, id, 10),
    ]),
  );
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${outside}`)
        ?.preview?.id,
    ).toBe(hex("c")),
  );
  h.relay.write(applied(1));
  await h.session.unread.markAllChannelsRead(new Set([inside]));
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  expect(h.frontiers()[inside]).toBe(1796742805);
  expect(h.frontiers()[outside]).toBeUndefined();
});

it("Mark all as read in shadow mode marks the relay's row read and saves no read position for it", async () => {
  const h = listed(
    [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
    "shadow",
  );
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.preview?.id,
    ).toBe(hex("b")),
  );
  h.relay.write(applied(1));
  await h.session.unread.markAllChannelsRead();
  await vi.waitFor(() =>
    expect(h.relay.writes()[0]?.body).toMatchObject({
      intents: [{ type: "mark_through", target: { channel_id: CHANNEL } }],
    }),
  );
  // The relay's rows are not shown, so local unread alone decides the sweep.
  expect(h.frontiers()[CHANNEL]).toBeUndefined();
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

it("marking a channel read during upgrade includes its saved unread thread", async () => {
  const root = hex("d");
  const list = saved(true);
  const storage = memoryStorage(
    {
      ...list,
      v: 1,
      rows: [...list.rows, threadRow(root, CHANNEL)],
      totals: totals({ channel: 1, thread: 1 }),
    },
    CARRIED_FLAGS,
  );
  const h = setup(storage);
  h.relay.write(applied(2));
  await h.session.unread.ensure();
  h.receive([message(h.peer, CHANNEL, "local", 1796742900)], {
    phase: "live",
    channelId: CHANNEL,
  });
  await h.session.unread.markChannelRead(CHANNEL);
  await vi.waitFor(() =>
    expect(h.relay.writes()[0]?.body).toMatchObject({
      intents: [
        { type: "mark_through", target: { channel_id: CHANNEL } },
        {
          type: "mark_through",
          target: { channel_id: CHANNEL, root_id: root },
          message_id: hex("b"),
        },
      ],
    }),
  );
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
function markable(mode = "1") {
  const peer = keypair();
  const viewer = keypair();
  // The viewer's own thread, so its replies are Activity.
  const top = message(viewer, CHANNEL, "top", 11);
  const reply = message(peer, CHANNEL, "reply", 12, [
    ["e", top.id, "", "reply"],
  ]);
  const dm = message(peer, DM, "hello", 13);
  const plain = message(peer, CHANNEL, "plain", 14);
  const h = setup(
    memoryStorage(
      {
        v: 2,
        marker: "100.5",
        rows: [
          conversationRow(CHANNEL, { unread: false, preview: plain.id }),
          conversationRow(DM, { kind: "dm", unread: false, preview: dm.id }),
          threadRow(top.id, CHANNEL, { unread: false }),
        ],
        totals: totals(),
      },
      CARRIED_FLAGS,
    ),
    mode,
    peer,
    viewer,
  );
  h.receive([
    roster(h.relayKey, DM, [h.viewer.pubkey], 10),
    metadata(h.relayKey, DM, "DM", 10, [["t", "dm"]]),
  ]);
  h.receive([top, reply, dm, plain]);
  const { unread } = h.session;
  const mark = (channelId: string, messageId: string) =>
    unread.markUnreadLocal({ kind: "message", channelId, messageId });
  return { ...h, top, reply, dm, plain, unread, mark };
}

it("Mark as read reads the relay's row again only through what was read before the mark", async () => {
  const h = markable();
  await h.unread.ensure();
  const earlier = message(h.peer, CHANNEL, "earlier", 13);
  h.receive([earlier]);
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  h.relay.write(applied(1, [{ ...row, unread_from: earlier.id }]));
  for (let i = 0; i < 8; i++) h.relay.write(applied(1));
  await h.mark(CHANNEL, earlier.id);
  await h.mark(CHANNEL, h.plain.id);
  h.receive([message(h.peer, CHANNEL, "unseen", 20)], {
    phase: "live",
    channelId: CHANNEL,
  });
  const through = () =>
    h.relay
      .writes()
      .flatMap(
        (write) =>
          (write.body as { intents: { type: string; message_id?: string }[] })
            .intents,
      )
      .filter(({ type }) => type === "mark_through")
      .map((intent) => intent.message_id);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  await h.unread.markMessageRead(CHANNEL, h.plain.id);
  await h.unread.markMessageRead(CHANNEL, earlier.id);
  await vi.waitFor(() => expect(through()).toEqual([h.plain.id]));
});

it.each([
  ["saved", true],
  ["still saving", false],
])(
  "a catch-up still saving when its visit leaves does not undo that visit's %s mark",
  async (_, saved) => {
    const h = markable();
    await h.unread.ensure();
    h.relay.write(applied(1));
    const visit = {};
    const reading = h.unread.reading(CHANNEL, undefined, visit);
    const next = message(h.peer, CHANNEL, "next", 20);
    h.receive([next], { phase: "live", channelId: CHANNEL });
    const marked = h.mark(CHANNEL, h.plain.id);
    if (saved) await marked;
    const caughtUp = reading.catchUp(next.id);
    h.unread.leave(visit);
    expect(await caughtUp).toBe(true);
    await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve));
    expect(h.relay.writes()).toMatchObject([
      { body: { intents: [{ type: "mark_unread" }] } },
    ]);
  },
);

it.each([true, false])(
  "a message marked unread here shows read once its row is read on another device (relay names the message: %s)",
  async (named) => {
    vi.useFakeTimers();
    const h = markable();
    h.relay.write(applied(1));
    h.relay.write(
      applied(1, [
        {
          ...conversationRow(CHANNEL, { preview: h.plain.id }),
          unread_from: named ? h.plain.id : null,
        },
      ]),
    );
    await h.unread.ensure();
    await h.unread.reading(CHANNEL).catchUp(h.plain.id);
    await h.mark(CHANNEL, h.plain.id);
    expect(h.unread.attention(CHANNEL, h.plain.id).unread).toBe(true);
    expect(rowUnread(h.snapshot(), false, false)).toBe(true);
    // Our own write is answered before the other device's read arrives.
    await vi.advanceTimersByTimeAsync(0);
    expect(h.relay.writes()).toHaveLength(2);
    h.relay.read({
      rows: [conversationRow(CHANNEL, { unread: false, preview: h.plain.id })],
      totals: totals(),
      marker: "200.1",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.unread.attention(CHANNEL, h.plain.id).unread).toBe(false);
    expect(rowUnread(h.snapshot(), false, false)).toBe(false);
    // A later message makes the row unread, not the old one again.
    h.receive([message(h.peer, CHANNEL, "later", 20)], {
      phase: "live",
      channelId: CHANNEL,
    });
    expect(rowUnread(h.snapshot(), false, false)).toBe(true);
    expect(h.unread.attention(CHANNEL, h.plain.id).unread).toBe(false);
  },
);

it("in shadow mode, a read on another device ends the hold but keeps this device's mark", async () => {
  vi.useFakeTimers();
  const h = markable("shadow");
  await h.unread.ensure();
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  h.relay.write(applied(1, [{ ...row, unread_from: h.plain.id }]));
  h.relay.write(applied(1));
  const reading = h.unread.reading(CHANNEL, undefined, {});
  await h.mark(CHANNEL, h.plain.id);
  await vi.advanceTimersByTimeAsync(0);
  h.relay.read({
    rows: [{ ...row, unread: false }],
    totals: totals(),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBe(true);
  const next = message(h.peer, CHANNEL, "next", 20);
  h.receive([next], { phase: "live", channelId: CHANNEL });
  await reading.catchUp(next.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.relay.writes()[1]?.body).toMatchObject({
    intents: [{ type: "mark_through", message_id: next.id }],
  });
});

it("Mark as read leaves a muted channel's unseen mention unread", async () => {
  const peer = keypair();
  const viewer = keypair();
  const seen = message(peer, CHANNEL, "seen", 11);
  const mention = message(peer, CHANNEL, "unseen", 12, [["p", viewer.pubkey]]);
  const h = setup(
    memoryStorage(
      {
        ...saved(false),
        rows: [
          {
            ...conversationRow(CHANNEL, {
              unread: false,
              muted: true,
              preview: mention.id,
            }),
            read_through: { id: seen.id, at: 11 },
          },
        ],
      },
      CARRIED_FLAGS,
    ),
    "1",
    peer,
    viewer,
  );
  h.receive([seen, mention]);
  const { unread } = h.session;
  await unread.ensure();
  const muted = { unread: false, muted: true, preview: mention.id };
  h.relay.write(
    applied(1, [{ ...conversationRow(CHANNEL, muted), unread_from: seen.id }]),
  );
  h.relay.write(applied(2));
  await unread.markUnreadLocal({
    kind: "message",
    channelId: CHANNEL,
    messageId: seen.id,
  });
  await unread.markMessageRead(CHANNEL, seen.id);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  expect(h.relay.writes()[1]?.body).toMatchObject({
    intents: [{ type: "mark_through", message_id: seen.id }, {}],
  });
});

it("reading a mark the relay has not answered does not read a muted channel again", async () => {
  const id = "5a5a5a5a-0000-4000-8000-000000000001";
  const peer = keypair();
  const seen = message(peer, id, "seen", 11);
  const row = conversationRow(id, {
    unread: false,
    muted: true,
    preview: seen.id,
  });
  const list = {
    ...saved(false),
    rows: [{ ...row, read_through: { id: seen.id, at: 11 } }],
  };
  const h = setup(memoryStorage(list, CARRIED_FLAGS), "1", peer);
  h.receive([
    roster(h.relayKey, id, [h.viewer.pubkey], 10),
    metadata(h.relayKey, id, id, 10),
    seen,
  ]);
  const { unread } = h.session;
  await unread.ensure();
  const { host } = h.relay;
  const { request } = host;
  let release = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.request = async (...sent) => {
    await waiting;
    return request(...sent);
  };
  for (let i = 0; i < 3; i++) h.relay.write(applied(1));
  await unread.markUnreadLocal({
    kind: "message",
    channelId: id,
    messageId: seen.id,
  });
  await unread.markMessageRead(id, seen.id);
  release();
  await vi.waitFor(() =>
    expect(JSON.stringify(h.relay.writes())).toContain("mark_read"),
  );
  expect(JSON.stringify(h.relay.writes())).not.toContain("mark_through");
});

it.each([
  ["once, for its latest reply", true],
  ["again through what was read before the mark, for an earlier reply", false],
])(
  "reading a marked reply and its thread from Activity reads the thread %s",
  async (_, latest) => {
    const h = markable();
    await h.unread.ensure();
    // The saved list has the thread read through its preview.
    const newest = latest ? h.reply.id : hex("b");
    h.relay.read({
      rows: [threadRow(h.top.id, CHANNEL, { unread: false, preview: newest })],
      totals: totals(),
      marker: "200.1",
    });
    // The first read had no answer: its retry can take a second.
    await vi.waitFor(
      () =>
        expect(
          h.session.relayActivity?.snapshot().rows.get(`thread:${h.top.id}`)
            ?.readThrough,
        ).toBe(newest),
      { timeout: 2_000 },
    );
    h.relay.write(
      applied(1, [
        { ...threadRow(h.top.id, CHANNEL), unread_from: h.reply.id },
      ]),
    );
    h.relay.write(applied(latest ? 1 : 2));
    h.relay.write(applied(1));
    await h.mark(CHANNEL, h.reply.id);
    await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve));
    const messageId = h.reply.id;
    const steps = h.unread.prepareReadThrough([
      { target: { kind: "message", channelId: CHANNEL, messageId }, messageId },
      {
        target: { kind: "thread", channelId: CHANNEL, rootId: h.top.id },
        messageId,
      },
    ]);
    for (const step of steps) {
      await step();
      await new Promise((resolve) => setTimeout(resolve));
    }
    await vi.waitFor(() =>
      expect(h.relay.writes().slice(1)).toMatchObject([
        {
          body: {
            intents: [
              ...(latest ? [] : [{ type: "mark_through", message_id: newest }]),
              { type: "mark_read" },
            ],
          },
        },
        {
          body: { intents: [{ type: "mark_through", message_id: messageId }] },
        },
      ]),
    );
  },
);

it("undoing one message's read leaves later messages read on the relay", async () => {
  const h = markable();
  await h.unread.ensure();
  h.relay.write(applied(1));
  h.relay.write(applied(1));
  const target = {
    kind: "message",
    channelId: CHANNEL,
    messageId: h.plain.id,
  } as const;
  await h.unread.markMessageRead(CHANNEL, h.plain.id);
  await h.unread.undoMessageRead(target);
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBe(true);
  // The next write is the first after the read: Undo sent none.
  await h.unread.markUnreadLocal({ kind: "channel", channelId: DM });
  await vi.waitFor(() =>
    expect(h.relay.writes()).toMatchObject([
      { body: { intents: [{ type: "mark_read", message_id: h.plain.id }] } },
      {
        body: {
          intents: [{ type: "mark_unread", target: { channel_id: DM } }],
        },
      },
    ]),
  );
});

it("reading a thread's first message reads a reply marked in the channel and in the thread, in both", async () => {
  const h = markable();
  await h.unread.ensure();
  const both = message(h.peer, CHANNEL, "both", 13, [
    ["e", h.top.id, "", "reply"],
    ["broadcast", "1"],
  ]);
  h.receive([both]);
  for (const row of [conversationRow(CHANNEL), threadRow(h.top.id, CHANNEL)])
    h.relay.write(applied(1, [{ ...row, unread_from: both.id }]));
  h.relay.write(applied(4));
  const target = {
    kind: "message",
    channelId: CHANNEL,
    messageId: both.id,
  } as const;
  await h.unread.markUnreadLocal(target);
  await h.unread.markUnreadLocal(target, h.top.id);
  await h.unread.markMessageRead(CHANNEL, h.top.id);
  const through = () =>
    h.relay
      .writes()
      .flatMap(
        ({ body }) =>
          (body as { intents: { type: string; target: object }[] }).intents,
      )
      .filter(({ type }) => type === "mark_through")
      .map((intent) => intent.target);
  await vi.waitFor(() =>
    expect(through()).toEqual([
      { channel_id: CHANNEL },
      { channel_id: CHANNEL, root_id: h.top.id },
    ]),
  );
});

it("posting here leaves a mark and its hold in place when the relay names no message", async () => {
  const h = markable();
  await h.unread.ensure();
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  h.relay.write(applied(1, [{ ...row, unread_from: null }]));
  const reading = h.unread.reading(CHANNEL, undefined, {});
  await h.mark(CHANNEL, h.plain.id);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve));
  h.session.messages.send(CHANNEL, "mine");
  await vi.waitFor(() => expect(h.published).toHaveLength(1));
  h.receive(h.published, { phase: "live", channelId: CHANNEL });
  const now = Math.floor(Date.now() / 1000);
  const next = message(h.peer, CHANNEL, "next", now + 1);
  h.receive([next], { phase: "live", channelId: CHANNEL });
  await reading.catchUp(next.id);
  await new Promise((resolve) => setTimeout(resolve));
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBe(true);
  expect(h.relay.writes()).toHaveLength(1);
});

it("a mark already read on another device when the relay answers is cleared by the next list read", async () => {
  vi.useFakeTimers();
  const h = markable();
  await h.unread.ensure();
  const row = conversationRow(CHANNEL, {
    unread: false,
    preview: h.plain.id,
  });
  h.relay.write(applied(1, [row]));
  await h.mark(CHANNEL, h.plain.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBe(true);
  h.relay.read({ rows: [row], totals: totals(), marker: "200.1" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBeUndefined();
});

it("a read on another device clears only the mark the relay had", async () => {
  vi.useFakeTimers();
  const h = markable();
  await h.unread.ensure();
  const earlier = message(h.peer, CHANNEL, "earlier", 13);
  h.receive([earlier]);
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  h.relay.write(
    applied(1, [
      { ...row, unread_from: h.plain.id, read_through: { id: null, at: 13 } },
    ]),
  );
  h.relay.write({ outcomes: ["blocked"], rows: [] });
  await h.mark(CHANNEL, h.plain.id);
  await vi.advanceTimersByTimeAsync(0);
  await h.mark(CHANNEL, earlier.id);
  await vi.advanceTimersByTimeAsync(0);
  // Read elsewhere, then a new message: the row never shows read here.
  h.relay.read({
    rows: [
      {
        ...conversationRow(CHANNEL, { preview: hex("e") }),
        read_through: { id: h.plain.id, at: 14 },
      },
    ],
    totals: totals({ channel: 1 }),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBeUndefined();
  expect(h.unread.attention(CHANNEL, earlier.id).marked).toBe(true);
});

it.each([
  ["an earlier position", { read_through: { id: hex("a"), at: 5 } }, 9],
  // It marked the row unread from an earlier message in between.
  ["a position it moved back", { read_through: { id: null, at: 13 } }, 9],
  // Positions are whole seconds: this may be a message before the mark.
  ["the second it was marked at", { read_through: { id: null, at: 13 } }, 13],
])(
  "another device reading part of the way to a mark leaves it, from %s",
  async (_, before, at) => {
    vi.useFakeTimers();
    const h = markable();
    await h.unread.ensure();
    const row = conversationRow(CHANNEL, { preview: h.plain.id });
    const from = before.read_through.id ? null : h.plain.id;
    h.relay.write(applied(1, [{ ...row, ...before, unread_from: from }]));
    await h.mark(CHANNEL, h.plain.id);
    await vi.advanceTimersByTimeAsync(0);
    h.relay.read({
      rows: [{ ...row, read_through: { id: hex("b"), at } }],
      totals: totals({ channel: 1 }),
      marker: "200.1",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBe(true);
  },
);

it("a mark read before is not taken for another device's later one", async () => {
  const h = markable();
  await h.unread.ensure();
  const earlier = message(h.peer, CHANNEL, "earlier", 13);
  h.receive([earlier]);
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  h.relay.write(applied(1, [{ ...row, unread_from: earlier.id }]));
  const read = { unread: false, preview: h.plain.id };
  h.relay.write(applied(1, [conversationRow(CHANNEL, read)]));
  // Another device marks the row from `earlier` again.
  h.relay.write(applied(1, [{ ...row, unread_from: earlier.id }]));
  h.relay.write(applied(1));
  await h.mark(CHANNEL, earlier.id);
  await h.unread.markChannelRead(CHANNEL);
  await h.mark(CHANNEL, h.plain.id);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(3));
  await new Promise((resolve) => setTimeout(resolve));
  await h.unread.markMessageRead(CHANNEL, h.plain.id);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(4));
  expect(h.relay.writes()[3]).toMatchObject({
    body: { intents: [{ type: "mark_read", message_id: h.plain.id }] },
  });
  expect(h.relay.writes()[3]?.body).toHaveProperty("intents.length", 1);
});

it("a mark the relay never took is not taken for another device's", async () => {
  const h = markable();
  await h.unread.ensure();
  const earlier = message(h.peer, CHANNEL, "earlier", 13);
  h.receive([earlier]);
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  h.relay.write({ outcomes: ["blocked"], rows: [] });
  h.relay.write(applied(1, [row]));
  // Another device marked the row from `earlier` meanwhile.
  h.relay.write(applied(1, [{ ...row, unread_from: earlier.id }]));
  h.relay.write(applied(1));
  await h.mark(CHANNEL, earlier.id);
  await h.mark(CHANNEL, h.plain.id);
  await h.unread.markMessageRead(CHANNEL, earlier.id);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(3));
  await new Promise((resolve) => setTimeout(resolve));
  await h.unread.markMessageRead(CHANNEL, h.plain.id);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(4));
  expect(h.relay.writes()[3]?.body).toMatchObject({
    intents: [{ type: "mark_read", message_id: h.plain.id }],
  });
});

it("reading a mark the relay never took leaves the channel another device marked unread", async () => {
  vi.useFakeTimers();
  const h = markable();
  await h.unread.ensure();
  h.relay.write({ outcomes: ["blocked"], rows: [] });
  await h.mark(CHANNEL, h.plain.id);
  await vi.advanceTimersByTimeAsync(0);
  // Marking the whole channel names no message.
  h.relay.read({
    rows: [conversationRow(CHANNEL, { preview: h.plain.id })],
    totals: totals({ channel: 1 }),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  h.relay.write(applied(1));
  await h.unread.markMessageRead(CHANNEL, h.plain.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.relay.writes()[1]?.body).toEqual({
    intents: [expect.objectContaining({ type: "mark_read" })],
  });
});

it("a read on another device clears both marks when the later message was marked first", async () => {
  vi.useFakeTimers();
  const h = markable();
  await h.unread.ensure();
  const earlier = message(h.peer, CHANNEL, "earlier", 13);
  h.receive([earlier]);
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  for (const [from, at] of [
    [h.plain.id, 13],
    [earlier.id, 12],
  ] as const) {
    const read_through = { id: null, at };
    h.relay.write(applied(1, [{ ...row, unread_from: from, read_through }]));
    await h.mark(CHANNEL, from);
    await vi.advanceTimersByTimeAsync(0);
  }
  h.relay.read({
    rows: [{ ...row, read_through: { id: h.plain.id, at: 14 } }],
    totals: totals({ channel: 1 }),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.unread.attention(CHANNEL, earlier.id).marked).toBeUndefined();
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBeUndefined();
});

it("unmuting a channel keeps the mark made while it was muted", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  const id = "5a5a5a5a-0000-4000-8000-000000000001";
  const peer = keypair();
  const plain = message(peer, id, "plain", 14);
  const row = conversationRow(id, {
    unread: false,
    muted: true,
    preview: plain.id,
  });
  const list = { ...saved(false), rows: [row] };
  const h = setup(
    memoryStorage(list, CARRIED_FLAGS),
    "1",
    peer,
    keypair(),
    {},
    [],
  );
  await h.session.sidebarPreferences.ensure();
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: false });
  await vi.advanceTimersByTimeAsync(10_000);
  h.receive([
    roster(h.relayKey, id, [h.viewer.pubkey], 10),
    metadata(h.relayKey, id, id, 10),
    plain,
  ]);
  const { unread } = h.session;
  await unread.ensure();
  h.relay.write(applied(1, [row]));
  await unread.markUnreadLocal({
    kind: "message",
    channelId: id,
    messageId: plain.id,
  });
  await vi.advanceTimersByTimeAsync(0);
  for (let read = 0; read < 8; read++)
    h.relay.read({ rows: [row], totals: totals(), marker: "200.1" });
  await vi.advanceTimersByTimeAsync(60_000);
  const { host } = h.relay;
  const request = host.request;
  let release = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  // A list read under way does not have the row either.
  host.request = async (path, body, signal) => {
    if (body !== undefined) return request(path, body, signal);
    await waiting;
    return Response.json({ rows: [], totals: totals(), marker: "200.1" });
  };
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(1_500);
  // Applied, without the row.
  h.relay.write(applied(1));
  void h.session.relayActivity?.mute(id, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.relay.writes().at(-1)?.body).toMatchObject({
    intents: [{ type: "set_state", state: "default" }],
  });
  expect(unread.attention(id, plain.id).marked).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(unread.attention(id, plain.id).marked).toBe(true);
});

it("a channel read on another device keeps a mark being saved for the message's thread", async () => {
  vi.useFakeTimers();
  const h = markable();
  await h.unread.ensure();
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  h.relay.write(applied(1, [{ ...row, unread_from: h.plain.id }]));
  await h.mark(CHANNEL, h.plain.id);
  await vi.advanceTimersByTimeAsync(0);
  const release = h.holdSaves();
  const thread = h.unread.markUnreadLocal(
    { kind: "message", channelId: CHANNEL, messageId: h.plain.id },
    h.plain.id,
  );
  h.relay.read({
    rows: [{ ...row, unread: false }],
    totals: totals(),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  release();
  await thread;
  await vi.advanceTimersByTimeAsync(0);
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBe(true);
});

it("a channel read on another device keeps the mark another window made since", async () => {
  vi.useFakeTimers();
  const h = markable();
  await h.unread.ensure();
  const row = conversationRow(CHANNEL, { preview: h.plain.id });
  h.relay.write(applied(1, [{ ...row, unread_from: h.plain.id }]));
  const reading = h.unread.reading(CHANNEL, undefined, {});
  await h.mark(CHANNEL, h.plain.id);
  await vi.advanceTimersByTimeAsync(0);
  // In the message's thread.
  h.markUnreadElsewhere(`msg:${h.plain.id}`);
  h.relay.read({
    rows: [{ ...row, unread: false }],
    totals: totals(),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)?.unread,
  ).toBe(false);
  expect(h.localUnread()).toHaveProperty(`msg:${h.plain.id}`);
  // This window's mark is over: the channel is read again on arrival.
  h.relay.write(applied(1));
  const next = message(h.peer, CHANNEL, "next", 20);
  h.receive([next], { phase: "live", channelId: CHANNEL });
  await reading.catchUp(next.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.relay.writes()[1]?.body).toMatchObject({
    intents: [{ type: "mark_through", message_id: next.id }],
  });
  expect(h.localUnread()).toHaveProperty(`msg:${h.plain.id}`);
});

it.each(["another message", "the thread's first message alone"])(
  "reading %s sends nothing for a mark another read ends meanwhile",
  async (which) => {
    const h = markable();
    await h.unread.ensure();
    const both = message(h.peer, CHANNEL, "both", 13, [
      ["e", h.top.id, "", "reply"],
      ["broadcast", "1"],
    ]);
    h.receive([both]);
    h.relay.write(
      applied(1, [{ ...conversationRow(CHANNEL), unread_from: both.id }]),
    );
    h.relay.write(applied(1));
    h.relay.write(applied(1));
    await h.mark(CHANNEL, both.id);
    await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve));
    const thread = {
      kind: "thread",
      channelId: CHANNEL,
      rootId: h.top.id,
    } as const;
    const alone = which !== "another message";
    const messageId = alone ? h.top.id : h.plain.id;
    await Promise.all([
      h.unread.markThrough(thread, both.id),
      alone
        ? h.unread.markReadThrough([
            {
              target: { kind: "message", channelId: CHANNEL, messageId },
              messageId,
            },
          ])
        : h.unread.markMessageRead(CHANNEL, messageId),
    ]);
    await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(3));
    expect(h.unread.attention(CHANNEL, both.id).marked).toBeUndefined();
    expect(h.relay.writes().slice(1)).toMatchObject([
      { body: { intents: [{ type: "mark_through", message_id: both.id }] } },
      { body: { intents: [{ type: "mark_read", message_id: messageId }] } },
    ]);
  },
);

it("reading one marked message keeps the hold of another still being saved", async () => {
  const h = markable();
  await h.unread.ensure();
  const earlier = message(h.peer, CHANNEL, "earlier", 13);
  h.receive([earlier]);
  for (let i = 0; i < 4; i++) h.relay.write(applied(1));
  const reading = h.unread.reading(CHANNEL, undefined, {});
  // Each starts before the one before it is saved.
  await Promise.all([
    h.mark(CHANNEL, earlier.id),
    h.mark(CHANNEL, h.plain.id),
    h.unread.markMessageRead(CHANNEL, h.plain.id),
  ]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(3));
  const next = message(h.peer, CHANNEL, "next", 20);
  h.receive([next], { phase: "live", channelId: CHANNEL });
  await reading.catchUp(next.id);
  await new Promise((resolve) => setTimeout(resolve));
  expect(h.unread.attention(CHANNEL, earlier.id).marked).toBe(true);
  expect(h.relay.writes()).toHaveLength(3);
});

it("reading two marked messages together sends each once", async () => {
  const h = markable();
  await h.unread.ensure();
  h.relay.write(
    applied(1, [{ ...conversationRow(CHANNEL), unread_from: h.plain.id }]),
  );
  h.relay.write(
    applied(1, [{ ...threadRow(h.top.id, CHANNEL), unread_from: h.reply.id }]),
  );
  h.relay.write(applied(4));
  const ids = [h.plain.id, h.reply.id];
  for (const id of ids) await h.mark(CHANNEL, id);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  await new Promise((resolve) => setTimeout(resolve));
  await h.unread.markReadThrough(
    ids.map((messageId) => ({
      target: { kind: "message", channelId: CHANNEL, messageId },
      messageId,
    })),
  );
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(3));
  // Two rows read through again, and each message once.
  expect(h.relay.writes()[2]?.body).toHaveProperty("intents.length", 4);
});

it("a marked message dropped from memory still holds its channel", async () => {
  const h = markable();
  await h.unread.ensure();
  h.relay.write(applied(1));
  const reading = h.unread.reading(CHANNEL, undefined, {});
  await h.mark(CHANNEL, h.plain.id);
  const big = "x".repeat(1_000_000);
  const newer = Array.from({ length: 9 }, (_, i) =>
    message(h.peer, CHANNEL, `${i}${big}`, 20 + i),
  );
  for (const event of newer)
    h.receive([event], { phase: "live", channelId: CHANNEL });
  expect(h.unread.attention(CHANNEL, h.plain.id).status).toBe("unknown");
  h.relay.write(applied(1));
  await reading.catchUp(newer.at(-1)?.id ?? "");
  await new Promise((resolve) => setTimeout(resolve));
  expect(h.relay.writes()).toHaveLength(1);
});

it("a list read begun before a mark was applied does not end it", async () => {
  vi.useFakeTimers();
  const h = markable();
  await h.unread.ensure();
  const { host } = h.relay;
  const request = host.request;
  let release = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.request = async (path, body, signal) => {
    if (body === undefined) await waiting;
    return request(path, body, signal);
  };
  const row = conversationRow(CHANNEL, { preview: hex("e") });
  h.relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, preview: h.plain.id })],
    totals: totals(),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(1_500);
  h.relay.write(applied(1, [{ ...row, unread_from: h.plain.id }]));
  await h.mark(CHANNEL, h.plain.id);
  await vi.advanceTimersByTimeAsync(0);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.unread.attention(CHANNEL, h.plain.id).marked).toBe(true);
});

it("a thread's first message marked in both places stays marked when only the channel is read elsewhere", async () => {
  vi.useFakeTimers();
  const h = markable();
  await h.unread.ensure();
  const { id: messageId } = h.plain;
  const target = { kind: "message", channelId: CHANNEL, messageId } as const;
  const row = conversationRow(CHANNEL, { preview: messageId });
  const thread = threadRow(messageId, CHANNEL);
  h.relay.write(applied(1, [{ ...row, unread_from: messageId }]));
  h.relay.write(applied(1, [{ ...thread, unread_from: messageId }]));
  await h.unread.markUnreadLocal(target);
  await vi.advanceTimersByTimeAsync(0);
  await h.unread.markUnreadLocal(target, messageId);
  await vi.advanceTimersByTimeAsync(0);
  h.relay.read({
    rows: [{ ...row, unread: false }],
    totals: totals(),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.unread.attention(CHANNEL, messageId).marked).toBe(true);
  // Reading something else sends nothing for either place.
  h.relay.write(applied(1));
  await h.unread.markMessageRead(DM, h.dm.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.relay.writes().slice(2)).toMatchObject([
    { body: { intents: [{ type: "mark_read", target: { channel_id: DM } }] } },
  ]);
});

it.each([
  ["is cleared once its message loads", undefined],
  ["is cleared though its Solo chat became a channel", "solo"],
  ["stays when another window has marked it since", "window"],
  ["stays while its thread is unread from it", "thread"],
] as const)(
  "a mark read on another device while the app was closed %s",
  async (_, again) => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    const peer = keypair();
    const viewer = keypair();
    const plain = message(peer, CHANNEL, "plain", 14);
    const row = conversationRow(CHANNEL, { preview: plain.id });
    const start = (rows: unknown[], journal?: ReadJournal) =>
      setup(
        memoryStorage({ ...saved(true), rows }, CARRIED_FLAGS),
        "1",
        peer,
        viewer,
        {},
        undefined,
        journal,
      );
    const first = start([row]);
    first.receive([plain]);
    await first.session.unread.ensure();
    await first.session.unread.markUnreadLocal({
      kind: "message",
      channelId: CHANNEL,
      messageId: plain.id,
    });
    first.dispose();
    const kind = again === "solo" ? "solo" : "channel";
    const h = start([{ ...row, kind, unread_from: plain.id }], first.journal());
    await h.session.unread.ensure();
    if (again === "window") h.markUnreadElsewhere(`msg:${plain.id}`);
    const read = conversationRow(CHANNEL, {
      unread: false,
      preview: plain.id,
    });
    const thread = threadRow(plain.id, CHANNEL);
    h.relay.read({
      rows: [
        read,
        ...(again === "thread" ? [{ ...thread, unread_from: plain.id }] : []),
      ],
      totals: totals(),
      marker: "200.1",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    h.receive([plain]);
    await vi.advanceTimersByTimeAsync(0);
    expect(
      h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)
        ?.unread,
    ).toBe(false);
    expect(`msg:${plain.id}` in h.localUnread()).toBe(
      again === "window" || again === "thread",
    );
    if (again !== "thread") return;
    h.relay.read({
      rows: [read, { ...thread, unread: false }],
      totals: totals(),
      marker: "300.1",
    });
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.localUnread()).not.toHaveProperty(`msg:${plain.id}`);
  },
);

it("a mark another device made and read since a restart saves nothing here", async () => {
  vi.useFakeTimers();
  const plain = message(keypair(), CHANNEL, "plain", 14);
  const row = conversationRow(CHANNEL, { preview: plain.id });
  const h = setup(
    memoryStorage(
      { ...saved(true), rows: [{ ...row, unread_from: plain.id }] },
      CARRIED_FLAGS,
    ),
  );
  h.receive([plain]);
  await h.session.unread.ensure();
  const before = h.revision();
  h.relay.read({
    rows: [{ ...row, unread: false }],
    totals: totals(),
    marker: "200.1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)?.unread,
  ).toBe(false);
  expect(h.revision()).toBe(before);
});

it("a DM message marked unread here shows in Activity and lights its row until it is read", async () => {
  const h = markable();
  await h.unread.ensure();
  await h.unread.reading(DM).catchUp(h.dm.id);
  expect(h.unread.inbox().items.filter(hasUnread)).toEqual([]);
  await h.mark(DM, h.dm.id);
  expect(h.unread.inbox().items.filter(hasUnread)).toMatchObject([
    { channelId: DM, unreadCount: 1 },
  ]);
  const snapshot = h.unread.snapshot({ kind: "channel", channelId: DM });
  expect(snapshot.row).toMatchObject({ observedCount: 1, attentionCount: 1 });
  expect(rowUnread(snapshot, true, false)).toBe(true);
  // Reading it here ends the mark.
  await h.unread.markMessageRead(DM, h.dm.id);
  expect(h.unread.inbox().items.filter(hasUnread)).toEqual([]);
});

it("a device-marked DM thread reply opens the reply even with a newer NIP-RS-unread top-level message", async () => {
  const h = markable();
  const dmRoot = message(h.viewer, DM, "dm root", 15);
  const dmReply = message(h.peer, DM, "dm thread reply", 16, [
    ["e", dmRoot.id, "", "reply"],
  ]);
  h.receive([dmRoot, dmReply]);
  await h.unread.markMessageRead(DM, h.dm.id);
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
    ["e", dmRoot.id, "", "reply"],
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

it("a reply marked unread here keeps its thread in Activity", async () => {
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
  await h.unread.ensure();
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
    { channelId: DM, unreadCount: 1 },
  ]);
  expect(h.relay.reads()).toHaveLength(reads);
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

it("an untagged reply to your message or in a thread you follow asks the relay for its unlisted thread", async () => {
  vi.useFakeTimers();
  const h = setup();
  for (let read = 0; read < 8; read++)
    h.relay.read({ rows: [], totals: null, marker: "100.5" });
  await vi.advanceTimersByTimeAsync(30_000);
  const live = (event: RelayEvent) =>
    h.receive([event], { phase: "live", channelId: CHANNEL });
  const reads = () => h.relay.reads().length;
  const before = reads();
  const answer = (
    key: typeof h.peer,
    root: RelayEvent,
    parent: RelayEvent,
    at: number,
  ) =>
    message(key, CHANNEL, `answer ${at}`, at, [
      ["e", root.id, "", "root"],
      ["e", parent.id, "", "reply"],
    ]);
  // In a thread you started, an answer to someone else does not list it.
  const mine = message(h.viewer, CHANNEL, "mine", 18);
  const other = answer(h.peer, mine, mine, 19);
  h.receive([mine, other]);
  live(answer(h.peer, mine, other, 20));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(reads()).toBe(before);
  // In someone else's thread, an answer to your reply does.
  const theirs = message(h.peer, CHANNEL, "theirs", 21);
  const reply = answer(h.viewer, theirs, theirs, 22);
  h.receive([theirs, reply]);
  live(answer(h.peer, theirs, reply, 23));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(reads()).toBe(before + 1);
  // An answer in a public channel you are not in does not.
  const open = "1e675b64-f61b-402c-9b3a-937728ba5002";
  const old = message(h.viewer, open, "old", 24);
  h.receive([metadata(h.relayKey, open, open, 24, [["public"]]), old]);
  h.receive(
    [
      message(h.peer, open, "answer", 25, [
        ["e", old.id, "", "root"],
        ["e", old.id, "", "reply"],
      ]),
    ],
    { phase: "live", channelId: open },
  );
  await vi.advanceTimersByTimeAsync(2_000);
  expect(reads()).toBe(before + 1);
  // So does the first reply to a message you only follow, on a relay that
  // knows your follows.
  const quiet = message(h.peer, CHANNEL, "quiet", 26);
  h.receive([quiet]);
  await h.session.unread.follow(CHANNEL, quiet.id, true);
  await vi.advanceTimersByTimeAsync(2_000);
  const followed = reads();
  live(answer(h.peer, quiet, quiet, 27));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(reads()).toBe(followed);
  Object.assign(h.relay.host, { followSync: true });
  live(answer(h.peer, quiet, quiet, 28));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(reads()).toBe(followed + 1);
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
    preferredMutes: [],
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
  let writeTakes = 0;
  // The relay never counts or previews a message for agents only.
  const counted = ({ tags }: RelayEvent) =>
    !tags.some(([name, value]) => name === "audience" && value === "agents");
  /** What the relay holds, whatever this device last read of it. */
  const relayUnread = () => manual || arrived.slice(through + 1).some(counted);
  const row = () =>
    conversationRow(CHANNEL, {
      unread: relayUnread(),
      preview: (arrived.filter(counted).at(-1) as RelayEvent).id,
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
          if (writeTakes)
            await new Promise((done) => setTimeout(done, writeTakes));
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
    slowWrites(ms: number) {
      writeTakes = ms;
    },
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

it("agents-only messages at the bottom send a mark only when the relay may still list the channel unread", async () => {
  const h = await readAtBottom();
  const sent = h.marks.length;
  let at = h.now - 50;
  const forAgents = async (shown: string[]) => {
    const note = message(h.peer, CHANNEL, "for agents", ++at, [
      ["audience", "agents"],
    ]);
    h.arrived.push(note);
    h.receive([note], { phase: "live", channelId: CHANNEL });
    await h.dwell(note.id, shown);
    await vi.advanceTimersByTimeAsync(500);
    return note.id;
  };
  await forAgents([h.first.id]);
  await forAgents([h.first.id]);
  expect(h.marks).toHaveLength(sent);
  // A replayed post leaves the row as it was listed, and is not the newest.
  const missed = message(h.peer, CHANNEL, "missed", h.now - 110);
  h.arrived.push(missed);
  h.receive([missed], { phase: "replay", channelId: CHANNEL });
  const through = await forAgents([h.first.id, missed.id]);
  expect(h.marks.slice(sent)).toEqual([expect.arrayContaining([through])]);
  // The row now previews the replayed post, which is marked once by its own id.
  for (let more = 0; more < 3; more++) await forAgents([h.first.id, missed.id]);
  expect(h.marks.slice(sent + 1)).toEqual([[missed.id]]);
  // Another device may have marked it unread since an old list read.
  await vi.advanceTimersByTimeAsync(30_000);
  h.slowWrites(1_100);
  // On a slow link a second mark is queued before the first is applied. Once
  // it is, later messages need none, though the second is still pending.
  for (let more = 0; more < 6; more++) await forAgents([h.first.id, missed.id]);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(h.marks).toHaveLength(sent + 4);
});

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
/** `heldList` holds the Activity list until it resolves. */
function behindBusyChannels(flags?: unknown, heldList?: Promise<void>) {
  const peer = keypair();
  const viewer = keypair();
  const root = message(peer, CHANNEL, "a question", 10);
  const own = message(viewer, CHANNEL, "my answer", 11, [
    ["e", root.id, "", "reply"],
  ]);
  const reply = message(peer, CHANNEL, "quiet answer", 12, [
    ["e", root.id, "", "reply"],
  ]);
  const dm = message(peer, DM, "quiet helo", 13);
  const edit = signed(peer, {
    kind: 40003,
    content: "quiet hello",
    tags: [
      ["h", DM],
      ["e", dm.id],
    ],
  });
  const solo = message(peer, "chat", "quiet result", 14);
  const read = message(peer, "read-dm", "already read", 15);
  let channels: RelayEvent[] = [];
  const byId: string[][] = [];
  const edited: string[][] = [];
  const relay = {
    /** What the repair's read returns, once `heldSample` resolves. */
    sample: [] as RelayEvent[],
    heldSample: undefined as Promise<void> | undefined,
    samples: 0,
    /** Holds each read of edits until it resolves. */
    heldEdits: undefined as Promise<void> | undefined,
    fails: false,
    /** Holds each read by id until it resolves. */
    held: undefined as Promise<void> | undefined,
    /** Extra events returned on reads by id. */
    extra: [] as RelayEvent[],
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
      if (filters.some((filter) => filter["#h"] && filter.include_aux)) {
        relay.samples++;
        await relay.heldSample;
      }
      const edits = filters.find((filter) => filter.kinds?.includes(40003));
      if (edits?.["#e"]) {
        edited.push([...edits["#e"]]);
        await relay.heldEdits;
        return edits["#e"].includes(dm.id) ? [edit] : [];
      }
      return filters.flatMap((filter) => {
        if (filter.authors?.includes(viewer.pubkey) && filter["#e"])
          return [own];
        if (filter["#h"] && filter.include_aux) return relay.sample;
        if (filter.kinds?.some((kind) => kind === 39000 || kind === 39002))
          return channels;
        if (!filter.ids) return [];
        if (relay.fails) throw new Error("unavailable");
        return [root, reply, dm, solo, read, ...relay.extra].filter((event) =>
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
        await heldList;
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
    ...{ root, reply, dm, solo, byId, edited, marks, upstream: relay },
    unread: () => h.session.unread.inbox().items.filter(hasUnread),
    /** Something shows Activity, as in the selected community. */
    show: () => h.session.unread.subscribeInbox(() => {}),
  };
}

it("Activity lists unread conversations whose messages the newest sample missed, and reads them", async () => {
  const h = behindBusyChannels(CARRIED_FLAGS);
  const thread = { kind: "thread", channelId: CHANNEL, rootId: h.root.id };
  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(h.session.relayActivity?.snapshot().status).toBe("ready"),
  );
  const background = [h.root.id, h.reply.id].sort();
  await vi.waitFor(() =>
    expect(h.byId.map((ids) => [...ids].sort())).toEqual([background]),
  );
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  // Open only for its agents or its badge, the community reads only unmuted
  // threads, leaving DM and Solo rows for Activity.
  expect(h.byId.map((ids) => [...ids].sort())).toEqual([background]);
  h.show();
  await vi.waitFor(() =>
    expect(h.unread()).toMatchObject([
      { channelId: "chat", preview: "quiet result" },
      { channelId: DM, preview: "quiet hello" },
      { target: thread, preview: "quiet answer" },
    ]),
  );
  // One remaining read for DM and Solo, and nothing for read-dm.
  const deferred = [h.dm.id, h.solo.id].sort();
  expect(h.byId.map((ids) => [...ids].sort())).toEqual([background, deferred]);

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

it("a thread and a Solo chat read here show unread once the relay lists them unread again, until read again", async () => {
  vi.useFakeTimers();
  const h = behindBusyChannels(CARRIED_FLAGS);
  const listed = () => h.unread().map(({ preview }) => preview);
  const read = async () => {
    const [chat, , reply] = h.unread();
    if (!chat || !reply) throw new Error("not listed");
    await h.session.unread.markReadThrough(reply.readThrough);
    await h.session.unread.markTimelineRead("chat", chat.messageIds);
    await h.session.unread.prepareChannelRead(DM)();
  };
  await h.session.unread.ensure();
  h.show();
  await vi.advanceTimersByTimeAsync(1_000);
  const all = ["quiet result", "quiet hello", "quiet answer"];
  expect(listed()).toEqual(all);
  await read();
  expect(listed()).toEqual([]);
  // This relay's next list still has every row unread, as after a Mark as
  // unread on another device.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(listed()).toEqual(all);
  await read();
  expect(listed()).toEqual([]);
});

it("Mark as read clears a thread whose newest arrival has an older author time than the reply read before it", async () => {
  const h = behindBusyChannels(CARRIED_FLAGS);
  const late = message(h.peer, CHANNEL, "written offline", 11, [
    ["e", h.root.id, "", "reply"],
  ]);
  h.upstream.extra.push(late);
  h.upstream.rows = [threadRow(h.root.id, CHANNEL, { preview: late.id })];
  await h.session.unread.ensure();
  h.show();
  h.receive([h.root, h.reply, late]);
  await vi.waitFor(() =>
    expect(h.unread()).toMatchObject([
      { messageIds: expect.arrayContaining([h.reply.id, late.id]) },
    ]),
  );
  const [row] = h.unread();
  if (!row) throw new Error("not listed");
  for (const save of h.session.unread.prepareReadThrough(row.readThrough))
    await save();
  const target = { channel_id: CHANNEL, root_id: h.root.id };
  await vi.waitFor(() =>
    expect(h.marks).toEqual(
      [h.reply.id, late.id].map((message_id) => ({
        type: "mark_through",
        target,
        message_id,
      })),
    ),
  );
});

it("Mark as read clears a Solo chat whose newest message is the root of a thread listed on its own", async () => {
  const h = behindBusyChannels(CARRIED_FLAGS);
  const top = message(h.peer, "chat", "a new topic", 20);
  const tag = message(h.peer, "chat", "hi @viewer", 21, [
    ["e", top.id, "", "reply"],
    ["p", h.viewer.pubkey],
  ]);
  h.upstream.extra.push(top, tag);
  h.upstream.rows = [
    conversationRow("chat", { kind: "solo", preview: top.id }),
    threadRow(top.id, "chat", { preview: tag.id }),
  ];
  await h.session.unread.ensure();
  h.show();
  h.receive([h.solo, top, tag]);
  await vi.waitFor(() => expect(h.unread()).toHaveLength(2));
  const chat = h.unread().find((item) => item.timeline);
  if (!chat) throw new Error("not listed");
  expect(chat.messageIds).toEqual([h.solo.id]);
  await h.session.unread.markTimelineRead("chat", chat.messageIds);
  await vi.waitFor(() =>
    expect(h.marks).toContainEqual({
      type: "mark_through",
      target: { channel_id: "chat" },
      message_id: top.id,
    }),
  );
  // Its thread is still unread.
  expect(h.unread()).toMatchObject([{ target: { rootId: top.id } }]);
});

it("without an Activity subscriber, a missed thread tag still follows for background alerts and later Activity", async () => {
  const h = behindBusyChannels(CARRIED_FLAGS);
  const tagRoot = message(h.peer, CHANNEL, "tagged thread", 16);
  const tag = message(h.peer, CHANNEL, "hi @viewer", 17, [
    ["e", tagRoot.id, "", "root"],
    ["e", tagRoot.id, "", "reply"],
    ["p", h.viewer.pubkey],
  ]);
  const mutedRoot = message(h.peer, CHANNEL, "muted thread", 18);
  const mutedTag = message(h.peer, CHANNEL, "muted @viewer", 19, [
    ["e", mutedRoot.id, "", "root"],
    ["e", mutedRoot.id, "", "reply"],
    ["p", h.viewer.pubkey],
  ]);
  h.upstream.extra.push(tagRoot, tag, mutedRoot, mutedTag);
  h.upstream.rows = [
    conversationRow(DM, { kind: "dm", preview: h.dm.id }),
    conversationRow("chat", { kind: "solo", preview: h.solo.id }),
    threadRow(tagRoot.id, CHANNEL, { preview: tag.id }),
    {
      ...threadRow(mutedRoot.id, CHANNEL, { preview: mutedTag.id }),
      state: "muted",
    },
  ];

  await h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(h.byId.map((ids) => [...ids].sort())).toEqual([
      [tag.id, tagRoot.id].sort(),
    ]),
  );

  // Live untagged reply arrives while Activity is still unsubscribed, and
  // replaces the tag as the relay row's preview.
  const later = message(h.peer, CHANNEL, "follow-up", 20, [
    ["e", tagRoot.id, "", "root"],
    ["e", tag.id, "", "reply"],
  ]);
  h.receive([later], { phase: "live", channelId: CHANNEL });
  expect(h.session.unread.attention(CHANNEL, later.id)).toMatchObject({
    status: "eligible",
    category: "thread",
    rootId: tagRoot.id,
    unread: true,
  });

  // Own scheduled message replaces DM's preview while still unread in the
  // background; even if the first shown fetch fails, the saved incoming
  // preview survives until the next repair loads it.
  const scheduled = message(h.viewer, DM, "scheduled", 21);
  h.receive([scheduled], { phase: "live", channelId: DM });

  h.upstream.fails = true;
  h.show();
  await vi.waitFor(() => expect(h.byId).toHaveLength(2));
  h.upstream.fails = false;
  await h.session.unread.refresh();
  await vi.waitFor(() =>
    expect(h.unread()).toMatchObject([
      {
        target: { kind: "thread", channelId: CHANNEL, rootId: tagRoot.id },
        preview: "follow-up",
      },
      {
        target: { kind: "thread", channelId: CHANNEL, rootId: mutedRoot.id },
        preview: "muted @viewer",
      },
      { channelId: "chat", preview: "quiet result" },
      { channelId: DM, preview: "quiet hello" },
    ]),
  );
  const expectedDeferred = [
    h.dm.id,
    h.solo.id,
    mutedRoot.id,
    mutedTag.id,
  ].sort();
  expect(h.byId.slice(1).map((ids) => [...ids].sort())).toEqual([
    expectedDeferred,
    expectedDeferred,
  ]);
});

it("missed messages are read once carryover finishes, and again only after a list read or repair", async () => {
  vi.useFakeTimers();
  const h = behindBusyChannels();
  h.show();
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
  const hide = h.show();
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

  // Nothing shows Activity, as after switching community: a list read while
  // hidden keeps already-checked DM ids out of the next shown pass until a
  // repair, and a repair still reads unmuted threads while skipping DM/Solo.
  const goneDm = hex("f");
  h.upstream.rows[0] = conversationRow(DM, { kind: "dm", preview: goneDm });
  await listRead(22);
  expect(h.byId.slice(4)).toEqual([[goneDm]]);
  hide();
  await listRead(23);
  const hideAgain = h.show();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.byId).toHaveLength(5);
  hideAgain();
  await h.session.unread.refresh();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.byId.slice(5)).toEqual([[gone]]);
  const hideQueued = h.show();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.byId.slice(6)).toEqual([[goneDm]]);

  // Switching in while a background thread pass is queued keeps its mention id
  // even after a live untagged reply replaces the row's preview.
  hideQueued();
  hold();
  await h.session.unread.refresh();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.byId.slice(7)).toEqual([[gone]]);
  const queuedRoot = message(h.peer, CHANNEL, "queued thread", 24);
  const queuedTag = message(h.peer, CHANNEL, "queued @viewer", 25, [
    ["e", queuedRoot.id, "", "root"],
    ["e", queuedRoot.id, "", "reply"],
    ["p", h.viewer.pubkey],
  ]);
  h.upstream.extra.push(queuedRoot, queuedTag);
  h.upstream.rows.push(
    threadRow(queuedRoot.id, CHANNEL, { preview: queuedTag.id }),
  );
  await listRead(26);
  const queuedLater = message(h.peer, CHANNEL, "after tag", 27, [
    ["e", queuedRoot.id, "", "root"],
    ["e", queuedTag.id, "", "reply"],
  ]);
  h.receive([queuedLater], { phase: "live", channelId: CHANNEL });
  h.show();
  release();
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...(h.byId.at(-1) ?? [])].sort()).toEqual(
    [goneDm, queuedRoot.id, queuedTag.id].sort(),
  );
  expect(h.session.unread.attention(CHANNEL, queuedLater.id)).toMatchObject({
    status: "eligible",
    category: "thread",
    rootId: queuedRoot.id,
    unread: true,
  });
});

it("edits give way to message reads, and are not read after a repair that evicts", async () => {
  let releaseList = () => {};
  const list = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  const h = behindBusyChannels(CARRIED_FLAGS, list);
  h.show();
  const found = message(h.peer, CHANNEL, "in the sample", 16);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  let releaseIds = () => {};
  let releaseSample = () => {};
  h.upstream.sample = [found];
  h.upstream.heldEdits = new Promise(() => {});
  h.upstream.held = new Promise((resolve) => {
    releaseIds = resolve;
  });
  h.state({ status: "connected", routes: [] });
  await h.session.unread.ensure();
  await vi.waitFor(() => expect(h.edited).toEqual([[found.id]]));

  // The list names messages the sample missed, whose read takes that slot.
  releaseList();
  await vi.waitFor(() => expect(h.byId).toHaveLength(1));
  await settle();
  expect(h.edited).toHaveLength(1);
  releaseIds();
  await vi.waitFor(() => expect(h.edited).toHaveLength(2));
  expect(h.edited[1]).toEqual(expect.arrayContaining([found.id, h.dm.id]));

  // A dropped connection cancels that read; its edits wait for the next repair.
  h.state({ status: "retrying", routes: [] });
  await settle();
  expect(h.edited).toHaveLength(2);
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.waitFor(() => expect(h.edited).toHaveLength(3));
  expect(h.edited[2]).toEqual(expect.arrayContaining([found.id, h.dm.id]));

  // A repair takes the slot too.
  h.upstream.heldSample = new Promise((resolve) => {
    releaseSample = resolve;
  });
  const { samples } = h.upstream;
  const repair = h.session.unread.refresh();
  await vi.waitFor(() => expect(h.upstream.samples).toBe(samples + 1));
  await settle();
  expect(h.edited).toHaveLength(3);
  h.upstream.heldEdits = undefined;
  releaseSample();
  await repair;
  await vi.waitFor(() =>
    expect(h.unread()).toContainEqual(
      expect.objectContaining({ channelId: DM, preview: "quiet hello" }),
    ),
  );
  expect(h.edited).toHaveLength(4);

  // Eight of these fit in the 8 MiB window; twelve arrive.
  const large = Array.from({ length: 12 }, (_, i) =>
    message(h.peer, CHANNEL, "x".repeat(1_000_000), 20 + i),
  );
  h.receive(large.slice(0, 4));
  h.upstream.sample = large.slice(4);
  await h.session.unread.refresh();
  await settle();
  expect(h.edited).toHaveLength(4);
});

it("a tag makes later untagged replies count once the relay's list is read, except in threads it lists as muted", async () => {
  const peer = keypair();
  const viewer = keypair();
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
  const mutedRow = threadRow(mutedRoot.id, CHANNEL, {
    unread: false,
    preview: mutedLater.id,
  });
  const lookups: ReadFilter[] = [];
  let answer: (response: Response) => void = () => {};
  const answered = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  const h = setup(
    // Saved before the thread was muted on another device.
    memoryStorage(
      { v: 2, marker: "100.5", rows: [mutedRow], totals: totals() },
      CARRIED_FLAGS,
    ),
    "1",
    peer,
    viewer,
    {
      activityApi: { request: async () => (await answered).clone() },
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
  const live = { phase: "live", channelId: CHANNEL } as const;
  h.receive([activeRoot, activeTag, mutedRoot, mutedTag, mutedLater], live);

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
  // Until the relay answers, only the mentions themselves count.
  expect(h.session.unread.attention(CHANNEL, mutedTag.id)).toMatchObject({
    category: "mention",
    unread: true,
  });
  expect(h.session.unread.attention(CHANNEL, mutedLater.id).unread).toBe(false);
  expect(h.session.unread.following(CHANNEL, activeRoot.id)).toBe(false);

  answer(
    Response.json({
      rows: [{ ...mutedRow, state: "muted" }],
      totals: totals(),
      marker: "100.6",
      next: null,
    }),
  );
  await vi.waitFor(() =>
    expect(h.session.unread.following(CHANNEL, activeRoot.id)).toBe(true),
  );
  expect(h.session.unread.following(CHANNEL, mutedRoot.id)).toBe(false);
  h.receive([activeLater], live);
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
});

/** A connected session whose relay lists the read-state signal, after its
 * reconnect read. `random` fixes every random wait. */
async function signalled(random?: number) {
  vi.useFakeTimers();
  if (random !== undefined) {
    const spy = vi.spyOn(Math, "random").mockReturnValue(random);
    onTestFinished(() => spy.mockRestore());
  }
  const relay = scriptedRelay({ readStateSignal: true });
  for (let at = 0; at < 20; at++)
    relay.read({ rows: [], totals: null, marker: `100.${at + 6}` });
  const h = setup(
    memoryStorage(saved(true), CARRIED_FLAGS),
    "1",
    keypair(),
    keypair(),
    { activityApi: relay.host },
  );
  const connect = async () => {
    h.state({ status: "connected", routes: [] });
    h.establish(undefined, { route: "membership", continuous: true });
    await vi.advanceTimersByTimeAsync(0);
  };
  await connect();
  h.follows[0]?.sink.eose();
  await vi.advanceTimersByTimeAsync(12_000);
  return {
    ...h,
    relay,
    connect,
    signal: (content: string, author = h.relayKey) =>
      h.follows.at(-1)?.sink.event(
        signed(author, {
          kind: 24260,
          created_at: 1,
          tags: [["p", h.viewer.pubkey]],
          content,
        }),
      ),
  };
}

it("a read-state signal reads the list within two seconds, once for a burst", async () => {
  const h = await signalled();
  expect(h.follows.map(({ filters }) => filters)).toEqual([
    [{ kinds: [24260], "#p": [h.viewer.pubkey], limit: 0 }],
  ]);
  const before = h.relay.reads().length;
  h.signal("forged", h.peer);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.relay.reads()).toHaveLength(before);
  h.signal("elsewhere-1");
  h.signal("elsewhere-2");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(h.relay.reads()).toHaveLength(before + 1);
  h.signal("elsewhere-3");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(h.relay.reads()).toHaveLength(before + 2);
});

it("a reconnect asks for the signal again and reads after the relay has it", async () => {
  const h = await signalled();
  h.state({ status: "retrying", routes: [] });
  h.follows[0]?.sink.closed("disconnected: live connection lost");
  await h.connect();
  expect(h.follows).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(12_000);
  const before = h.relay.reads().length;
  // A slow answer: the reconnect read ran before the signal was live.
  h.follows[1]?.sink.eose();
  await vi.advanceTimersByTimeAsync(12_000);
  expect(h.relay.reads()).toHaveLength(before + 1);
});

it.each(["before", "after"] as const)(
  "a reconnect reads once when the signal is live seconds %s its other routes",
  async (order) => {
    // A short random wait: the first to settle must not read alone.
    const h = await signalled(0.05);
    const before = h.relay.reads().length;
    h.state({ status: "retrying", routes: [] });
    h.follows[0]?.sink.closed("disconnected: live connection lost");
    await vi.advanceTimersByTimeAsync(0);
    const live = async () => h.follows[1]?.sink.eose();
    for (const settle of order === "before"
      ? [live, h.connect]
      : [h.connect, live]) {
      await settle();
      await vi.advanceTimersByTimeAsync(3_000);
    }
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.relay.reads()).toHaveLength(before + 1);
  },
);

it("a reconnect whose signal is never answered still reads, and a signal's read replaces it", async () => {
  const h = await signalled(0.5);
  const drop = async () => {
    h.state({ status: "retrying", routes: [] });
    h.follows.at(-1)?.sink.closed("disconnected: live connection lost");
    await h.connect();
  };
  const before = h.relay.reads().length;
  await drop();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.relay.reads()).toHaveLength(before + 1);
  await drop();
  h.follows.at(-1)?.sink.eose();
  h.signal("elsewhere");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.relay.reads()).toHaveLength(before + 2);
});

// Messages replayed before the other routes settle never reach the rows.
it("a signal's read before the other routes settle does not replace the reconnect read", async () => {
  const h = await signalled(0.5);
  const before = h.relay.reads().length;
  h.state({ status: "retrying", routes: [] });
  h.follows[0]?.sink.closed("disconnected: live connection lost");
  await vi.advanceTimersByTimeAsync(0);
  h.follows[1]?.sink.eose();
  h.signal("elsewhere");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(h.relay.reads()).toHaveLength(before + 1);
  await h.connect();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.relay.reads()).toHaveLength(before + 2);
});

it.each([
  ["answered", 0, 1],
  ["still running", 1_000, 1],
  ["still running when another signal arrives", 1_000, 2],
] as const)(
  "a signal due with the check for your own message from elsewhere %s",
  async (when, takes, reads) => {
    const h = await signalled(0.9);
    await h.session.unread.ensure();
    h.receive([
      roster(h.relayKey, CHANNEL, [h.viewer.pubkey], 20),
      metadata(h.relayKey, CHANNEL, CHANNEL, 20),
    ]);
    const live = { phase: "live", channelId: CHANNEL } as const;
    h.receive([message(h.peer, CHANNEL, "newer", 30)], live);
    await vi.advanceTimersByTimeAsync(5_000);
    const before = h.relay.reads().length;
    const { request } = h.relay.host;
    h.relay.host.request = async (...args) => {
      const answer = await request(...args);
      await new Promise((done) => setTimeout(done, takes));
      return answer;
    };
    h.receive([message(h.viewer, CHANNEL, "from my phone", 40)], live);
    h.signal("elsewhere");
    // The check starts after 1 s, and the signal is due after 1.8 s.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.relay.reads()).toHaveLength(before + 1);
    if (when.endsWith("arrives")) h.signal("another");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(h.relay.reads()).toHaveLength(before + reads);
  },
);

it.each([
  ["before", 0.1],
  ["after", 0.9],
] as const)(
  "a signal due %s the read that follows this client's marks shares it",
  async (_, random) => {
    const h = await signalled(random);
    await h.session.unread.ensure();
    h.receive([
      roster(h.relayKey, CHANNEL, [h.viewer.pubkey], 20),
      metadata(h.relayKey, CHANNEL, CHANNEL, 20),
    ]);
    h.receive([message(h.peer, CHANNEL, "newer", 30)], {
      phase: "live",
      channelId: CHANNEL,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const before = h.relay.reads().length;
    h.relay.write({ outcomes: ["applied"], rows: [], signal: "mine" });
    await h.session.unread.markChannelRead(CHANNEL);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.relay.writes()).toHaveLength(1);
    // Another write joined this one's signal, so its content matches neither.
    h.signal("shared");
    await vi.advanceTimersByTimeAsync(1_100);
    // Late: a read that already covers "shared" is not repeated for it.
    h.signal("mine");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.relay.reads()).toHaveLength(before + 1);
  },
);

it("a renewal, which replaces the socket without a reconnect, asks again", async () => {
  const h = await signalled();
  h.follows[0]?.sink.closed("disconnected: live connection lost");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.follows).toHaveLength(2);
  h.follows[1]?.sink.closed("disconnected: live connection lost");
  h.dispose();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.follows).toHaveLength(2);
});

it("a slow answer to this client's own mark holds back its own signal, not another device's", async () => {
  const h = await signalled();
  await h.session.unread.ensure();
  let answer = () => {};
  const { request } = h.relay.host;
  h.relay.host.request = async (path, body, signal) => {
    if (body !== undefined)
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
    return request(path, body, signal);
  };
  h.relay.write({ outcomes: ["applied"], rows: [], signal: "mine" });
  // The empty roster read on connect dropped the channel; joining it reads.
  h.receive([
    roster(h.relayKey, CHANNEL, [h.viewer.pubkey], 20),
    metadata(h.relayKey, CHANNEL, CHANNEL, 20),
  ]);
  await vi.advanceTimersByTimeAsync(5_000);
  const before = h.relay.reads().length;
  h.receive([message(h.peer, CHANNEL, "newer", 30)], {
    phase: "live",
    channelId: CHANNEL,
  });
  await h.session.unread.markChannelRead(CHANNEL);
  await vi.advanceTimersByTimeAsync(0);
  h.signal("mine");
  await vi.advanceTimersByTimeAsync(1_900);
  expect(h.relay.reads()).toHaveLength(before);
  answer();
  // Only the read that follows every write.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.relay.writes()).toHaveLength(1);
  expect(h.relay.reads()).toHaveLength(before + 1);

  h.relay.write({ outcomes: ["applied"], rows: [], signal: "mine-2" });
  h.receive([message(h.peer, CHANNEL, "newest", 40)], {
    phase: "live",
    channelId: CHANNEL,
  });
  await h.session.unread.markChannelRead(CHANNEL);
  await vi.advanceTimersByTimeAsync(0);
  // Never answered.
  for (let at = 0; at < 40; at++) h.signal(`elsewhere-${at}`);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.relay.reads()).toHaveLength(before + 2);
});

it("this client's own signal waits for its answer when it arrives during a read an earlier signal waits for", async () => {
  const h = await signalled(0.9);
  await h.session.unread.ensure();
  h.receive([
    roster(h.relayKey, CHANNEL, [h.viewer.pubkey], 20),
    metadata(h.relayKey, CHANNEL, CHANNEL, 20),
  ]);
  await vi.advanceTimersByTimeAsync(5_000);
  const before = h.relay.reads().length;
  const { request } = h.relay.host;
  let writeTakes = 0;
  h.relay.host.request = async (...args) => {
    const answer = await request(...args);
    const takes = args[1] === undefined ? 2_000 : writeTakes;
    await new Promise((done) => setTimeout(done, takes));
    return answer;
  };
  const mark = async (text: string, at: number, signal: string) => {
    h.relay.write({ outcomes: ["applied"], rows: [], signal });
    h.receive([message(h.peer, CHANNEL, text, at)], {
      phase: "live",
      channelId: CHANNEL,
    });
    await h.session.unread.markChannelRead(CHANNEL);
  };
  h.signal("elsewhere");
  // The read after this mark covers that signal, and runs as it is due.
  await mark("newer", 30, "mine-1");
  await vi.advanceTimersByTimeAsync(2_500);
  expect(h.relay.reads()).toHaveLength(before + 1);
  writeTakes = 1_500;
  await mark("newest", 40, "mine-2");
  h.signal("mine-2");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.relay.writes()).toHaveLength(2);
  // Only the read after each mark.
  expect(h.relay.reads()).toHaveLength(before + 2);
});

it("does not ask for the signal on a relay that does not list it", async () => {
  vi.useFakeTimers();
  const h = setup();
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.follows).toEqual([]);
});

it("live deletions without local target evidence or h-tags, and live mentions in muted channels, reconcile via since", async () => {
  vi.useFakeTimers();
  const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
  onTestFinished(() => randomSpy.mockRestore());
  const root = hex("d");
  const initial = {
    v: 2,
    marker: "100.5",
    rows: [
      conversationRow(CHANNEL, { unread: true, preview: hex("a") }),
      threadRow(root, CHANNEL, { unread: true, preview: hex("b") }),
    ],
    totals: totals({ channel: 1, thread: 1 }),
  };
  const relay = scriptedRelay();
  relay.read({ rows: [], totals: null, marker: "100.6" });
  relay.read({ rows: [], totals: null, marker: "100.6" });
  const h = setup(
    memoryStorage(initial, CARRIED_FLAGS),
    "on",
    undefined,
    undefined,
    { activityApi: relay.host },
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.relayActivity?.snapshot().status).toBe("ready");
  const before = relay.reads().length;

  // Kind 5 deletion with no h-tag (arriving with sourceChannels) targeting a
  // preview never loaded locally (so visibility drops it from `visible`).
  // Also mute CHANNEL in the relay answer so the mention check below runs on
  // an already-muted conversation.
  relay.read({
    rows: [
      conversationRow(CHANNEL, {
        unread: false,
        muted: true,
        preview: hex("0"),
      }),
    ],
    totals: totals({ thread: 1 }),
    marker: "100.7",
  });
  h.receive(
    [signed(h.peer, { kind: 5, content: "", tags: [["e", hex("a")]] })],
    { phase: "live", sourceChannels: [CHANNEL] },
  );
  await vi.advanceTimersByTimeAsync(1_500);
  expect(relay.reads()).toHaveLength(before + 1);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)?.unread,
  ).toBe(false);

  // Kind 9005 deletion with h-tag clearing a thread row's preview.
  relay.read({
    rows: [threadRow(root, CHANNEL, { unread: false, preview: hex("1") })],
    totals: totals(),
    marker: "100.8",
  });
  h.receive(
    [
      signed(h.peer, {
        kind: 9005,
        content: "",
        tags: [
          ["h", CHANNEL],
          ["e", hex("b")],
        ],
      }),
    ],
    { phase: "live", channelId: CHANNEL },
  );
  await vi.advanceTimersByTimeAsync(1_500);
  expect(relay.reads()).toHaveLength(before + 2);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`thread:${root}`)?.unread,
  ).toBe(false);

  // Live mention in the already-muted channel reconciles totals.mention.
  relay.read({
    rows: [],
    totals: totals({ mention: 1 }),
    marker: "100.9",
  });
  h.receive(
    [
      signed(h.peer, {
        kind: 9,
        content: "ping",
        created_at: 1796742950,
        tags: [
          ["h", CHANNEL],
          ["p", h.viewer.pubkey],
        ],
      }),
    ],
    { phase: "live", channelId: CHANNEL },
  );
  expect(
    h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)?.unread,
  ).toBe(false);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(relay.reads()).toHaveLength(before + 3);
  expect(h.session.relayActivity?.snapshot().totals?.mention).toBe(1);
});

it("deleting a non-preview mention drops totals.mention without focusing, while known non-mention deletions skip reads", async () => {
  vi.useFakeTimers();
  const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.25);
  onTestFinished(() => randomSpy.mockRestore());
  const relay = scriptedRelay();
  const initial = {
    v: 2,
    marker: "100.5",
    rows: [conversationRow(CHANNEL, { unread: false, preview: hex("0") })],
    totals: totals(),
  };
  relay.read({ rows: [], totals: null, marker: "100.5" });
  relay.read({ rows: [], totals: null, marker: "100.5" });
  const h = setup(
    memoryStorage(initial, CARRIED_FLAGS),
    "on",
    undefined,
    undefined,
    { activityApi: relay.host },
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.relayActivity?.snapshot().status).toBe("ready");
  const before = relay.reads().length;

  // 1. Peer tags viewer, then posts a plain message after it (becoming the
  //    channel's preview).
  const mention = signed(h.peer, {
    kind: 9,
    content: "hey @you",
    created_at: 1796742950,
    tags: [
      ["h", CHANNEL],
      ["p", h.viewer.pubkey],
    ],
  });
  const plain = signed(h.peer, {
    kind: 9,
    content: "follow up",
    created_at: 1796742951,
    tags: [["h", CHANNEL]],
  });
  const newer = signed(h.peer, {
    kind: 9,
    content: "latest",
    created_at: 1796742952,
    tags: [["h", CHANNEL]],
  });
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: true, preview: newer.id })],
    totals: totals({ channel: 1, mention: 1 }),
    marker: "100.6",
  });
  h.receive([mention, plain, newer], { phase: "live", channelId: CHANNEL });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(relay.reads()).toHaveLength(before + 1);
  expect(h.session.relayActivity?.snapshot().totals?.mention).toBe(1);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`channel:${CHANNEL}`)?.preview
      ?.id,
  ).toBe(newer.id);

  // 2. Deleting a known non-mention (plain), a non-eligible kind (unreact
  //    k=7), or a bare kind 5 targeting an unheld event (mobile/MCP/CLI
  //    unreaction with neither h nor k) does not trigger a read while
  //    totals.mention > 0.
  h.receive(
    [
      signed(h.peer, {
        kind: 5,
        content: "",
        tags: [
          ["h", CHANNEL],
          ["e", plain.id],
          ["k", "9"],
        ],
      }),
      signed(h.peer, {
        kind: 5,
        content: "",
        tags: [
          ["h", CHANNEL],
          ["e", hex("c")],
          ["k", "7"],
        ],
      }),
      signed(h.peer, {
        kind: 5,
        content: "",
        tags: [["e", hex("e")]],
      }),
    ],
    { phase: "live", sourceChannels: [CHANNEL] },
  );
  await vi.advanceTimersByTimeAsync(5_000);
  expect(relay.reads()).toHaveLength(before + 1);

  // 3. Deleting the known non-preview mention (even with a bare kind 5)
  //    triggers a jittered since check. In the quiet-account case where since
  //    returns totals: null, the store falls back to limit=1 and drops
  //    totals.mention to 0 without window focus.
  relay.read({
    rows: [],
    totals: null,
    marker: "100.7",
  });
  relay.read({
    rows: [conversationRow(CHANNEL, { unread: true, preview: newer.id })],
    totals: totals({ channel: 1, mention: 0 }),
    marker: "999.9",
  });
  h.receive(
    [
      signed(h.peer, {
        kind: 5,
        content: "",
        tags: [["e", mention.id]],
      }),
    ],
    { phase: "live", sourceChannels: [CHANNEL] },
  );
  await vi.advanceTimersByTimeAsync(1_499);
  expect(relay.reads()).toHaveLength(before + 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(relay.reads()).toHaveLength(before + 3);
  expect(relay.reads()[before + 1]?.path).toBe("/me/activity?since=100.6");
  expect(relay.reads()[before + 2]?.path).toBe("/me/activity?limit=1");
  expect(h.session.relayActivity?.snapshot().totals?.mention).toBe(0);

  // 4. An unheld message deletion with channel scope (`h`, no `k`) still
  //    reconciles when totals.mention > 0, including when since returns
  //    totals: null.
  const offlineRelay = scriptedRelay();
  const offlineInitial = {
    v: 2,
    marker: "100.5",
    rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
    totals: totals({ channel: 1, mention: 1 }),
  };
  offlineRelay.read({ rows: [], totals: null, marker: "100.5" });
  offlineRelay.read({ rows: [], totals: null, marker: "100.5" });
  const offline = setup(
    memoryStorage(offlineInitial, CARRIED_FLAGS),
    "on",
    undefined,
    undefined,
    { activityApi: offlineRelay.host },
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(offline.session.relayActivity?.snapshot().totals?.mention).toBe(1);
  const readsBeforeOfflineDelete = offlineRelay.reads().length;

  offlineRelay.read({
    rows: [],
    totals: null,
    marker: "100.6",
  });
  offlineRelay.read({
    rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
    totals: totals({ channel: 1, mention: 0 }),
    marker: "999.9",
  });
  offline.receive(
    [
      signed(offline.peer, {
        kind: 5,
        content: "",
        tags: [
          ["h", CHANNEL],
          ["e", hex("d")],
        ],
      }),
    ],
    { phase: "live", channelId: CHANNEL },
  );
  await vi.advanceTimersByTimeAsync(1_500);
  expect(offlineRelay.reads()).toHaveLength(readsBeforeOfflineDelete + 2);
  expect(offlineRelay.reads()[readsBeforeOfflineDelete]?.path).toBe(
    "/me/activity?since=100.5",
  );
  expect(offlineRelay.reads()[readsBeforeOfflineDelete + 1]?.path).toBe(
    "/me/activity?limit=1",
  );
  expect(offline.session.relayActivity?.snapshot().totals?.mention).toBe(0);
});

/** A relay-unread session with one unread DM and scripted DM visibility. */
function hiddenDmSession(initialHidden: readonly string[]) {
  const viewer = keypair();
  const peer = keypair();
  let hidden = initialHidden;
  let mentionTotal = 0;
  let preview = hex("a");
  let previewAuthor = peer.pubkey;
  let previewAt = 1796742805;
  let visibilityAt = 100;
  let relayKey!: ReturnType<typeof keypair>;
  let nextReadGate: Promise<void> | undefined;
  const reads: string[] = [];
  const writes: unknown[] = [];
  const savedDm = {
    v: 2,
    marker: "100.5",
    rows: [
      conversationRow(CHANNEL, { unread: true, preview: hex("c") }),
      conversationRow(DM_UUID, { kind: "dm", unread: true, preview: hex("a") }),
    ],
    totals: totals({ channel: 1, dm: initialHidden.includes(DM_UUID) ? 0 : 1 }),
  };
  const h = setup(memoryStorage(savedDm, CARRIED_FLAGS), "1", peer, viewer, {
    activityApi: {
      async request(path, body) {
        if (body !== undefined) {
          writes.push(body);
          return new Response(
            JSON.stringify({ outcomes: ["applied"], rows: [] }),
          );
        }
        reads.push(path);
        const snapshot = {
          rows: [
            conversationRow(DM_UUID, {
              kind: "dm",
              unread: true,
              preview,
              author: previewAuthor,
              createdAt: previewAt,
            }),
          ],
          removed: [],
          totals: totals({
            dm: hidden.includes(DM_UUID) ? 0 : 1,
            mention: hidden.includes(DM_UUID) ? 0 : mentionTotal,
          }),
          next: null,
          marker: hidden.includes(DM_UUID) ? "100.6" : "100.5",
        };
        const gate = nextReadGate;
        nextReadGate = undefined;
        if (gate) await gate;
        return new Response(JSON.stringify(snapshot));
      },
    },
    query: async (filters) => {
      if (filters.some((f) => f.kinds?.includes(DM_VISIBILITY_KIND)))
        return [
          signed(relayKey, {
            kind: DM_VISIBILITY_KIND,
            created_at: visibilityAt++,
            tags: [
              ["d", viewer.pubkey],
              ["p", viewer.pubkey],
              ...hidden.map((id) => ["h", id]),
            ],
            content: "",
          }),
        ];
      return [];
    },
  });
  relayKey = h.relayKey;
  h.receive([
    roster(h.relayKey, DM_UUID, [viewer.pubkey, peer.pubkey], 10),
    metadata(h.relayKey, DM_UUID, "dm", 10, [["t", "dm"]]),
  ]);
  return {
    ...h,
    reads,
    writes,
    setHidden(next: readonly string[]) {
      hidden = next;
    },
    setMentions(count: number) {
      mentionTotal = count;
    },
    setPreview(id: string, author: string, at: number) {
      preview = id;
      previewAuthor = author;
      previewAt = at;
    },
    holdNextRead() {
      let release!: () => void;
      nextReadGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

it("hiding an unread DM triggers a since read that drops totals.dm without focus", async () => {
  vi.useFakeTimers();
  const h = hiddenDmSession([]);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.relayActivity?.snapshot().status).toBe("ready");
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(1);
  const readsBefore = h.reads.length;

  // Refreshing visibility with an unchanged hidden set starts no list read.
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsBefore);

  // Hiding the unread DM updates visibility and triggers a since read for totals.
  h.setHidden([DM_UUID]);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(0);
  expect(h.reads).toHaveLength(readsBefore + 1);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`dm:${DM_UUID}`)?.unread,
  ).toBe(true);

  // Another unchanged visibility refresh starts no extra list read.
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsBefore + 1);
});

it("a new message resurfacing a hidden unread DM triggers a since read that restores totals.dm without focus", async () => {
  vi.useFakeTimers();
  const h = hiddenDmSession([DM_UUID]);
  onTestFinished(resurfaceHiddenDms(h.session, h.viewer.pubkey));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.relayActivity?.snapshot().status).toBe("ready");
  const readsBefore = h.reads.length;

  // The first ready visibility snapshot with an already-hidden DM sets the
  // baseline without starting an extra list read.
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsBefore);
  expect(h.session.channelLifecycle.snapshot().hidden).toEqual([DM_UUID]);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(0);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`dm:${DM_UUID}`)?.unread,
  ).toBe(true);

  // A new message from someone else resurfaces the DM; the row stays unread, so
  // live observe leaves totals.dm at 0 until the visibility change reads since.
  const incoming = message(h.peer, DM_UUID, "back", 30);
  h.setHidden([]);
  h.setPreview(incoming.id, h.peer.pubkey, 30);
  h.receive([incoming], { phase: "live", channelId: DM_UUID });
  await vi.advanceTimersByTimeAsync(0);

  expect(h.session.channelLifecycle.snapshot().hidden).toEqual([]);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(1);
  expect(h.reads).toHaveLength(readsBefore + 1);
  expect(
    h.session.relayActivity?.snapshot().rows.get(`dm:${DM_UUID}`),
  ).toMatchObject({
    unread: true,
    preview: { id: incoming.id },
  });
});

it("folds hidden-DM visibility changes during interruption and reconnect wait into the jittered catch-up", async () => {
  vi.useFakeTimers();
  const win = new EventTarget();
  vi.stubGlobal("window", win);
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  onTestFinished(() => {
    random.mockRestore();
    vi.unstubAllGlobals();
  });

  const h = hiddenDmSession([DM_UUID]);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(0);

  // Drop connection, then confirm a DM resurfaced before reconnect arms its timer.
  h.state({ status: "retrying", routes: [] });
  const readsBefore = h.reads.length;
  h.setHidden([]);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsBefore);

  // Reconnect waits out the random 5 s delay and runs one single catch-up read.
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.reads).toHaveLength(readsBefore);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(h.reads).toHaveLength(readsBefore + 1);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(1);

  // On a later reconnect, an earlier in-flight focus read that started before
  // visibility confirmed must not hide the visibility change when the wait ends.
  await vi.advanceTimersByTimeAsync(15_000);
  h.state({ status: "retrying", routes: [] });
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.advanceTimersByTimeAsync(0);
  const readsAtReconnect = h.reads.length;

  const releaseFocusRead = h.holdNextRead();
  win.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsAtReconnect + 1);

  // Visibility confirms while that focus read is still in flight with old totals.
  h.setHidden([DM_UUID]);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  releaseFocusRead();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.reads).toHaveLength(readsAtReconnect + 1);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(1);

  // The reconnect timer still runs a fresh read because the cutoff advanced.
  await vi.advanceTimersByTimeAsync(1_500);
  expect(h.reads).toHaveLength(readsAtReconnect + 2);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(0);

  // A second drop during the reconnect wait cancels the armed timer so no read
  // runs during the outage; the next reconnect runs one catch-up read.
  h.state({ status: "retrying", routes: [] });
  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.advanceTimersByTimeAsync(2_000);
  const readsAtSecondDrop = h.reads.length;
  h.state({ status: "retrying", routes: [] });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.reads).toHaveLength(readsAtSecondDrop);

  h.setHidden([]);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsAtSecondDrop);

  h.state({ status: "connected", routes: [] });
  h.establish(undefined, { route: "membership", continuous: true });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.reads).toHaveLength(readsAtSecondDrop);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(h.reads).toHaveLength(readsAtSecondDrop + 1);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(1);
});

it("visibility change consumes an eligible post-write sync timer while keeping the own-message settle window", async () => {
  vi.useFakeTimers();
  const h = hiddenDmSession([]);
  await h.session.unread.ensure();
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);

  // Marking a channel read succeeds and arms the 1 s post-write sync timer.
  h.receive([message(h.peer, CHANNEL, "hi", 20)], {
    phase: "live",
    channelId: CHANNEL,
  });
  await h.session.unread.markChannelRead(CHANNEL);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.writes).toHaveLength(1);
  const readsAfterWrite = h.reads.length;

  // Visibility confirms before the post-write timer fires: one read, not two.
  await vi.advanceTimersByTimeAsync(200);
  h.setHidden([DM_UUID]);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsAfterWrite + 1);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(0);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(h.reads).toHaveLength(readsAfterWrite + 1);

  // An own message from elsewhere on an unread channel arms a 1 s settle check;
  // visibility confirmation shares that check without cutting the settle
  // deadline short or issuing a second read.
  h.receive([message(h.peer, CHANNEL, "unread again", 25)], {
    phase: "live",
    channelId: CHANNEL,
  });
  h.receive([message(h.viewer, CHANNEL, "from phone", 30)], {
    phase: "live",
    channelId: CHANNEL,
  });
  await vi.advanceTimersByTimeAsync(200);
  const readsBeforeUnhide = h.reads.length;
  h.setHidden([]);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(799);
  expect(h.reads).toHaveLength(readsBeforeUnhide);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.reads).toHaveLength(readsBeforeUnhide + 1);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(h.reads).toHaveLength(readsBeforeUnhide + 1);
});

it("a tagged message resurfacing a hidden DM shares the one-second mention check, even across an older in-flight read", async () => {
  vi.useFakeTimers();
  const win = new EventTarget();
  vi.stubGlobal("window", win);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });

  const h = hiddenDmSession([DM_UUID]);
  onTestFinished(resurfaceHiddenDms(h.session, h.viewer.pubkey));
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session.relayActivity?.snapshot().totals).toMatchObject({
    dm: 0,
    mention: 0,
  });

  const tagged = (body: string, at: number) =>
    signed(h.peer, {
      kind: 9,
      content: body,
      created_at: at,
      tags: [
        ["h", DM_UUID],
        ["p", h.viewer.pubkey],
      ],
    });

  // Tagged DM resurfaces within the 1 s mention check: one read at 1 s, not two.
  const first = tagged("ping 1", 30);
  const readsBeforeFirst = h.reads.length;
  h.setHidden([]);
  h.setMentions(1);
  h.setPreview(first.id, h.peer.pubkey, 30);
  h.receive([first], { phase: "live", channelId: DM_UUID });
  await vi.advanceTimersByTimeAsync(999);
  expect(h.session.channelLifecycle.snapshot().hidden).toEqual([]);
  expect(h.reads).toHaveLength(readsBeforeFirst);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.reads).toHaveLength(readsBeforeFirst + 1);
  expect(h.session.relayActivity?.snapshot().totals).toMatchObject({
    dm: 1,
    mention: 1,
  });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(h.reads).toHaveLength(readsBeforeFirst + 1);

  // Older in-flight read finishing before the 1 s check cannot suppress it.
  h.setHidden([DM_UUID]);
  h.setMentions(0);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(0);

  const readsBeforeEarlyFinish = h.reads.length;
  const releaseEarly = h.holdNextRead();
  win.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsBeforeEarlyFinish + 1);

  const second = tagged("ping 2", 40);
  h.setHidden([]);
  h.setMentions(1);
  h.setPreview(second.id, h.peer.pubkey, 40);
  h.receive([second], { phase: "live", channelId: DM_UUID });
  await vi.advanceTimersByTimeAsync(200);
  releaseEarly();
  await vi.advanceTimersByTimeAsync(799);
  expect(h.reads).toHaveLength(readsBeforeEarlyFinish + 1);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.reads).toHaveLength(readsBeforeEarlyFinish + 2);
  expect(h.session.relayActivity?.snapshot().totals).toMatchObject({
    dm: 1,
    mention: 1,
  });

  // Older in-flight read still running when the 1 s check fires still queues a
  // follow-up read once it finishes.
  h.setHidden([DM_UUID]);
  h.setMentions(0);
  await h.session.channelLifecycle.refreshVisibility();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(h.session.relayActivity?.snapshot().totals?.dm).toBe(0);

  const readsBeforeLateFinish = h.reads.length;
  const releaseLate = h.holdNextRead();
  win.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsBeforeLateFinish + 1);

  const third = tagged("ping 3", 50);
  h.setHidden([]);
  h.setMentions(1);
  h.setPreview(third.id, h.peer.pubkey, 50);
  h.receive([third], { phase: "live", channelId: DM_UUID });
  await vi.advanceTimersByTimeAsync(1_200);
  expect(h.reads).toHaveLength(readsBeforeLateFinish + 1);
  releaseLate();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.reads).toHaveLength(readsBeforeLateFinish + 2);
  expect(h.session.relayActivity?.snapshot().totals).toMatchObject({
    dm: 1,
    mention: 1,
  });
});
