import { afterEach, expect, test, vi } from "vitest";
import {
  carryIntents,
  createCarryover,
  evidenceReady,
  followMutes,
  nipRsSettled,
  type CarryoverSource,
  watchRelayPeers,
} from "./activity-carryover";
import type { IntentOutcome } from "./activity-api";
import { type ActivityStore, createActivityStore } from "./activity-store";
import {
  applied,
  CHANNEL,
  conversationRow,
  DM,
  hex,
  ME,
  memoryStorage,
  ROOT,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";
import { EMPTY_READ_STATE, type ReadState } from "./read-state-model";
import type { UnreadCapability, UnreadSnapshot } from "./unread";

afterEach(() => vi.useRealTimers());

const QUIET = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";

type Evidence = Readonly<{
  sampled?: true | undefined;
  freshness?: UnreadSnapshot["freshness"];
  coverage?: UnreadSnapshot["coverage"];
}>;

/** How NIP-RS sync stands, and per-channel evidence that differs from the
 * sampled, fresh default. */
type NipRsState = Readonly<{
  status?: "loading" | "pending" | "reconciled" | "error";
  evidence?: Record<string, Evidence>;
  completeness?: "unknown" | "snapshot";
  /** Channels whose last repair batch filled its limit past their read
   * position. */
  cutOff?: string[];
}>;

/** NIP-RS as the carryover reads it: which channels show unread, and which
 * threads it lists with unread replies. Evidence is sampled and fresh unless
 * `evidence` says otherwise for a channel. */
function nipRs(
  unread: Record<string, boolean>,
  threads: Record<string, string[]> = {},
  {
    status = "reconciled",
    evidence = {},
    completeness = "snapshot",
    cutOff = [],
  }: NipRsState = {},
) {
  const snapshot = (channelId: string) =>
    ({
      target: { kind: "channel", channelId },
      observedCount: unread[channelId] ? 2 : 0,
      attentionCount: 0,
      coverage: "observed",
      freshness: "observed",
      sampled: true,
      manual: "none",
      ...evidence[channelId],
    }) as UnreadSnapshot;
  return {
    snapshot: (target: { channelId: string }) => snapshot(target.channelId),
    activity: (channelId: string) => ({
      channelId,
      coverage: "observed",
      freshness: "observed",
      items: (threads[channelId] ?? []).map((rootId) => ({
        channelId,
        rootId,
        latestMessageId: rootId,
        authorId: rootId,
        createdAt: 1,
        preview: "",
        unreadCount: 1,
      })),
    }),
    cutOff: (channelId: string) => cutOff.includes(channelId),
    sync: () => ({ capability: "frontier-sync", status, completeness }),
    ensure: async () => {},
    subscribeSync: () => () => {},
  } as unknown as UnreadCapability;
}

function source(
  base: UnreadCapability,
  state: ReadState,
  muted: ReadonlySet<string> | undefined,
  confirmed = true,
): CarryoverSource {
  return {
    base,
    readState: () => state,
    channels: () => [
      { id: CHANNEL, dm: false },
      { id: DM, dm: true },
      { id: QUIET, dm: false },
    ],
    confirmed: () => confirmed,
    muted: () => muted,
    viewer: ME,
  };
}

async function loadedStore(rows: unknown[]) {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  relay.read({ rows, totals: totals(), next: null, marker: "1.0" });
  const store = createActivityStore({ host: relay.host, storage });
  await store.sync();
  return { relay, store, storage };
}

const rows = [
  conversationRow(CHANNEL, { unread: false }),
  conversationRow(DM, { kind: "dm", unread: false }),
  conversationRow(QUIET, { unread: false }),
  threadRow(ROOT, CHANNEL, { unread: false }),
];
// CHANNEL and DM have NIP-RS state; QUIET has none.
const stored: ReadState = {
  frontiers: { [CHANNEL]: 5, [DM]: 5 },
  overrides: {},
};

test("only scopes NIP-RS shows unread and stores state for are carried", async () => {
  const { store } = await loadedStore(rows);
  const base = nipRs(
    { [CHANNEL]: true, [DM]: false, [QUIET]: true },
    {
      [CHANNEL]: [ROOT],
    },
  );
  expect(carryIntents(source(base, stored, new Set()), store)).toEqual([
    { type: "carry_unread", target: { channelId: CHANNEL } },
    { type: "carry_unread", target: { channelId: CHANNEL, rootId: ROOT } },
  ]);
  // No stored state anywhere: nothing is carried, however unread it looks.
  expect(
    carryIntents(source(base, EMPTY_READ_STATE, new Set()), store),
  ).toEqual([]);
});

test("a scope the relay does not list is never carried", async () => {
  const { store } = await loadedStore([conversationRow(DM, { kind: "dm" })]);
  const base = nipRs({ [CHANNEL]: true }, { [CHANNEL]: [ROOT] });
  expect(carryIntents(source(base, stored, new Set()), store)).toEqual([]);
});

test("a listed thread with no relay row yet is carried", async () => {
  const { store } = await loadedStore([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  const base = nipRs({}, { [CHANNEL]: [ROOT] });
  expect(carryIntents(source(base, stored, new Set()), store)).toEqual([
    { type: "carry_unread", target: { channelId: CHANNEL, rootId: ROOT } },
  ]);
});

test("mutes move first, then the carryover, each once", async () => {
  const { relay, store } = await loadedStore(rows);
  const base = nipRs({ [CHANNEL]: true });
  const carryover = createCarryover(source(base, stored, new Set([DM])), store);
  relay.write(applied(1));
  relay.write(applied(1));
  await carryover.run();
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "set_state", target: { channel_id: DM }, state: "muted" },
      ],
    },
    { intents: [{ type: "carry_unread", target: { channel_id: CHANNEL } }] },
  ]);
  expect(store.snapshot()).toMatchObject({ carried: true, mutesMoved: true });
  await carryover.run();
  expect(relay.writes()).toHaveLength(2);
});

test("the carryover waits for NIP-RS and the sidebar mutes", async () => {
  const { relay, store } = await loadedStore(rows);
  for (const [base, muted] of [
    [
      nipRs(
        { [CHANNEL]: true },
        {},
        { status: "loading", completeness: "unknown" },
      ),
      new Set<string>(),
    ],
    [
      nipRs(
        { [CHANNEL]: true },
        {},
        { status: "error", completeness: "unknown" },
      ),
      new Set<string>(),
    ],
    [nipRs({ [CHANNEL]: true }), undefined],
  ] as const) {
    await createCarryover(source(base, stored, muted), store).run();
  }
  expect(relay.writes()).toEqual([]);
  expect(store.snapshot().carried).toBe(false);
});

test("an unknown outcome is sent again; still unknown, the carryover backs off", async () => {
  vi.useFakeTimers();
  const { relay, store, storage } = await loadedStore(rows);
  const base = nipRs({ [CHANNEL]: true, [DM]: true });
  const unknown = { status: "unknown", retryable: true };
  relay.write({ outcomes: ["applied", unknown] });
  for (let attempt = 0; attempt < 2; attempt++)
    relay.write({ outcomes: [unknown] });
  // Each carry reads `since` afterwards.
  for (let read = 0; read < 8; read++)
    relay.read({ rows: [], totals: null, marker: "1.0" });
  const carryover = createCarryover(
    source(base, stored, new Set()),
    store,
    () => 1,
  );
  await carryover.run();
  const sent = () =>
    relay
      .writes()
      .map(
        (request) => (request.body as { intents: unknown[] }).intents.length,
      );
  expect(sent()).toEqual([2, 1, 1]);
  expect(store.snapshot().carried).toBe(false);
  // A restart part-way carries over again, from what NIP-RS shows then.
  const restarted = createActivityStore({ host: relay.host, storage });
  expect(restarted.snapshot().carried).toBe(false);
  // The read that carry started asks again at once; the backoff holds it.
  await carryover.run();
  expect(sent()).toEqual([2, 1, 1]);
  // After it, the move runs again from what NIP-RS and the relay show.
  relay.write(applied(2));
  await vi.advanceTimersByTimeAsync(2000);
  await carryover.run();
  expect(sent()).toEqual([2, 1, 1, 2]);
  expect(store.snapshot().carried).toBe(true);
});

test("a mute or unmute after the move is sent as set_state", async () => {
  const { relay, store } = await loadedStore([
    conversationRow(CHANNEL, { muted: true }),
    conversationRow(DM, { kind: "dm" }),
  ]);
  store.settleMutes();
  let muted = new Set([CHANNEL]);
  const changed = followMutes(store, () => muted);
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

test("NIP-RS is settled once a fetch has loaded it, or when the relay has no NIP-RS", () => {
  const sync = (
    status: string,
    completeness = "snapshot",
    capability = "frontier-sync",
  ) => ({ capability, status, completeness }) as never;
  // `error` too: a saved capacity or clear warning shows as `error` over a
  // state that was fetched.
  for (const status of [
    "local",
    "pending",
    "accepted",
    "reconciled",
    "error",
  ]) {
    expect(nipRsSettled(sync(status))).toBe(true);
    // No fetch has landed: a failed first load, or a local mark before one.
    expect(nipRsSettled(sync(status, "unknown"))).toBe(false);
  }
  expect(nipRsSettled(sync("loading", "unknown"))).toBe(false);
  expect(nipRsSettled(sync("stale", "unknown"))).toBe(false);
  expect(nipRsSettled(sync("loading", "unknown", "unsupported"))).toBe(true);
});

test("a saved NIP-RS warning does not hold the move", async () => {
  const { relay, store } = await loadedStore(rows);
  // Capacity or an unstampable clear restored from the journal shows as
  // `error` over state that was fetched.
  const warned = nipRs({ [CHANNEL]: true }, {}, { status: "error" });
  relay.write(applied(1));
  await createCarryover(source(warned, stored, new Set()), store).run();
  expect(relay.writes()).toHaveLength(1);
  expect(store.snapshot().carried).toBe(true);
});

test("a failed first load and a local mark move nothing until a fetch lands", async () => {
  const { relay, store } = await loadedStore(rows);
  // The first load failed, then a local mark left a revision to send.
  const failed = nipRs(
    { [CHANNEL]: true },
    {},
    { status: "pending", completeness: "unknown" },
  );
  await createCarryover(source(failed, stored, new Set()), store).run();
  expect(relay.writes()).toEqual([]);
  expect(store.snapshot().carried).toBe(false);
  // A refresh succeeds: now the move runs.
  relay.write(applied(1));
  const loaded = nipRs({ [CHANNEL]: true }, {}, { status: "pending" });
  await createCarryover(source(loaded, stored, new Set()), store).run();
  expect(relay.writes()).toHaveLength(1);
  expect(store.snapshot().carried).toBe(true);
});

test("a saved list does not settle the carryover before the first read of this session", async () => {
  // The saved list predates QUIET, a channel joined since with stored state.
  const relay = scriptedRelay();
  const storage = memoryStorage({
    v: 1,
    marker: "1.0",
    rows: [conversationRow(CHANNEL, { unread: false })],
    totals: totals(),
  });
  const request = relay.host.request;
  let release = () => {};
  relay.host.request = async (path, body, signal) => {
    if (body === undefined)
      await new Promise<void>((go) => {
        release = go;
      });
    return request(path, body, signal);
  };
  relay.read({
    rows: [conversationRow(QUIET, { unread: false })],
    totals: totals(),
    marker: "2.0",
  });
  const store = createActivityStore({ host: relay.host, storage });
  expect(store.snapshot()).toMatchObject({ status: "ready", refreshed: false });
  const state: ReadState = { frontiers: { [QUIET]: 5 }, overrides: {} };
  const carryover = createCarryover(
    source(nipRs({ [QUIET]: true }), state, new Set()),
    store,
  );
  const reading = store.sync();
  // Everything else is ready, and the cached list still shows.
  await carryover.run();
  expect(relay.writes()).toEqual([]);
  expect(store.snapshot().carried).toBe(false);
  expect(storage.flags.value).toBeUndefined();

  relay.write(applied(1));
  release();
  await reading;
  await carryover.run();
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [{ type: "carry_unread", target: { channel_id: QUIET } }] },
  ]);
  expect(storage.flags.value).toMatchObject({ carried: true });
});

test("the carryover waits for a confirmed roster and sampled, fresh evidence", async () => {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore(rows);
  // The repair never read: nothing shows unread, so carrying now would lose it.
  for (const [evidence, confirmed] of [
    [{ [CHANNEL]: { sampled: undefined } }, true],
    [{ [DM]: { freshness: "stale" } }, true],
    [{}, false],
  ] as const) {
    const base = nipRs({}, {}, { evidence });
    const carryover = createCarryover(
      source(base, stored, new Set(), confirmed),
      store,
    );
    await carryover.run();
    carryover.dispose();
  }
  expect(relay.writes()).toEqual([]);
  expect(store.snapshot().carried).toBe(false);
  // A channel with no evidence at all is decided by a repair that sampled
  // the others: there was nothing there.
  relay.write(applied(1));
  const base = nipRs(
    { [CHANNEL]: true },
    {},
    {
      evidence: { [QUIET]: { sampled: undefined, coverage: "unknown" } },
    },
  );
  await createCarryover(source(base, stored, new Set()), store).run();
  expect(relay.writes()).toHaveLength(1);
  expect(store.snapshot().carried).toBe(true);
});

test("evidence that stays stale holds the carryover only for the wait", async () => {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore(rows);
  // Past its capacity the repair stays stale until a manual refresh.
  const base = nipRs(
    { [CHANNEL]: true },
    {},
    { evidence: { [DM]: { freshness: "stale" } } },
  );
  for (let read = 0; read < 20; read++)
    relay.read({ rows: [], totals: null, marker: "1.0" });
  const carryover = createCarryover(
    source(base, stored, new Set()),
    store,
    () => 1,
  );
  await carryover.run();
  // Its tenth attempt comes 13.5 minutes in, without jitter.
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(relay.writes()).toEqual([]);
  expect(store.snapshot().carried).toBe(false);
  // After the tenth, what evidence shows is carried, so marks are no longer
  // held. Stale DM is decided by its relay row: a newer message than NIP-RS
  // read.
  relay.write(applied(2));
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "carry_unread", target: { channel_id: CHANNEL } },
        { type: "carry_unread", target: { channel_id: DM } },
      ],
    },
  ]);
  expect(store.snapshot().carried).toBe(true);
  carryover.dispose();
});

/** NIP-RS showing CHANNEL unread, with DM cut off by a full repair batch and
 * no evidence for it. */
const cutOffDm = () =>
  nipRs(
    { [CHANNEL]: true },
    {},
    {
      cutOff: [DM],
      evidence: { [DM]: { sampled: undefined, coverage: "unknown" } },
    },
  );

test("a channel the repair cut off is decided by its relay row, without waiting", async () => {
  // A full repair batch left out older rows of DM, which has no evidence:
  // its unread, if any, is older than the cut. Its relay row's newest
  // message is someone else's and newer than its NIP-RS read position.
  const { relay, store } = await loadedStore(rows);
  const base = cutOffDm();
  relay.write(applied(2));
  await createCarryover(source(base, stored, new Set()), store).run();
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "carry_unread", target: { channel_id: CHANNEL } },
        { type: "carry_unread", target: { channel_id: DM } },
      ],
    },
  ]);
  expect(store.snapshot().carried).toBe(true);
});

test.each([
  ["is the viewer's own", { author: ME }],
  ["is not newer than its read position", { createdAt: 5 }],
])(
  "a cut-off channel whose newest message %s is not carried",
  async (_, preview) => {
    const { relay, store } = await loadedStore([
      conversationRow(CHANNEL, { unread: false }),
      conversationRow(DM, { kind: "dm", unread: false, ...preview }),
    ]);
    const base = nipRs(
      { [CHANNEL]: true },
      {},
      {
        cutOff: [DM],
        evidence: { [DM]: { sampled: undefined, coverage: "unknown" } },
      },
    );
    relay.write(applied(1));
    await createCarryover(source(base, stored, new Set()), store).run();
    expect(relay.writes().map((request) => request.body)).toEqual([
      { intents: [{ type: "carry_unread", target: { channel_id: CHANNEL } }] },
    ]);
    expect(store.snapshot().carried).toBe(true);
  },
);

test("a cut-off channel NIP-RS holds marked unread is carried, whatever its relay row shows", async () => {
  const { relay, store } = await loadedStore([
    conversationRow(CHANNEL, { unread: false }),
    conversationRow(DM, { kind: "dm", unread: false, createdAt: 5 }),
  ]);
  const markedUnread: ReadState = {
    ...stored,
    overrides: { [DM]: { set: 6, clear: 0, baseline: 5 } },
  };
  relay.write(applied(2));
  await createCarryover(
    source(cutOffDm(), markedUnread, new Set()),
    store,
  ).run();
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "carry_unread", target: { channel_id: CHANNEL } },
        { type: "carry_unread", target: { channel_id: DM } },
      ],
    },
  ]);
});

test("a muted cut-off channel NIP-RS holds marked unread is still carried", async () => {
  const { relay, store } = await loadedStore(rows);
  const markedUnread: ReadState = {
    ...stored,
    overrides: { [DM]: { set: 6, clear: 0, baseline: 5 } },
  };
  store.settleMutes();
  relay.write(applied(2));
  await createCarryover(
    source(cutOffDm(), markedUnread, new Set([DM])),
    store,
  ).run();
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "carry_unread", target: { channel_id: CHANNEL } },
        { type: "carry_unread", target: { channel_id: DM } },
      ],
    },
  ]);
});

test("a muted cut-off channel is not carried by its relay row", async () => {
  const { relay, store } = await loadedStore(rows);
  const base = cutOffDm();
  store.settleMutes();
  relay.write(applied(1));
  await createCarryover(source(base, stored, new Set([DM])), store).run();
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [{ type: "carry_unread", target: { channel_id: CHANNEL } }] },
  ]);
});

/** NIP-RS with a full repair batch that cut CHANNEL off and left no evidence
 * of it or of any thread. */
const cutOffChannel = () =>
  nipRs(
    {},
    {},
    {
      cutOff: [CHANNEL],
      evidence: { [CHANNEL]: { sampled: undefined, coverage: "unknown" } },
    },
  );

/** A carryover for `cutOffChannel` whose backoff waits the full delay. */
const cutOffCarryover = (store: ActivityStore) =>
  createCarryover(source(cutOffChannel(), stored, new Set()), store, () => 1);

test("a cut-off channel and thread the relay lists as read are carried by their rows", async () => {
  // The batch left out the unread messages, so there is no local item. The
  // relay lists both as read (they predate the account), but their newest
  // messages are someone else's and newer than NIP-RS's positions.
  const { relay, store } = await loadedStore(rows);
  relay.write(applied(2));
  await createCarryover(
    source(cutOffChannel(), stored, new Set()),
    store,
  ).run();
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "carry_unread", target: { channel_id: CHANNEL } },
        {
          type: "carry_unread",
          target: { channel_id: CHANNEL, root_id: ROOT },
        },
      ],
    },
  ]);
  expect(store.snapshot().carried).toBe(true);
});

test("a cut-off scope whose newest message was read by itself is not carried", async () => {
  const { store } = await loadedStore(rows);
  const readIndividually: ReadState = {
    ...stored,
    frontiers: {
      ...stored.frontiers,
      [`msg:${hex("a")}`]: 1796742805,
      [`msg:${hex("b")}`]: 1796742805,
    },
  };
  expect(
    carryIntents(source(cutOffChannel(), readIndividually, new Set()), store),
  ).toEqual([]);
  // A read of an older message does not cover a newer preview.
  const readEarlier: ReadState = {
    ...stored,
    frontiers: { ...stored.frontiers, [`msg:${hex("a")}`]: 9 },
  };
  expect(
    carryIntents(source(cutOffChannel(), readEarlier, new Set()), store),
  ).toHaveLength(2);
});

test("a cut-off scope the relay shows no preview for holds the carryover", async () => {
  vi.useFakeTimers();
  const unrebuilt = { preview: null };
  const rebuiltRows = [
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ];
  for (const listed of [
    [{ ...conversationRow(CHANNEL, { unread: false }), ...unrebuilt }],
    [
      conversationRow(CHANNEL, { unread: false }),
      { ...threadRow(ROOT, CHANNEL, { unread: false }), ...unrebuilt },
    ],
  ]) {
    const { relay, store } = await loadedStore(listed);
    const base = cutOffChannel();
    expect(evidenceReady(source(base, stored, new Set()), store)).toBe(false);
    const carryover = createCarryover(source(base, stored, new Set()), store);
    await carryover.run();
    expect(relay.writes()).toEqual([]);
    expect(store.snapshot().carried).toBe(false);
    carryover.dispose();
  }
  // Once the relay has rebuilt them, a later read lists their previews.
  const { store } = await loadedStore(rebuiltRows);
  expect(evidenceReady(source(cutOffChannel(), stored, new Set()), store)).toBe(
    true,
  );
});

/** Starts `cutOffCarryover` over `listed` rows with no preview, answers
 * later list reads with `later`, and checks the first run carries nothing. */
async function waitingCarryover(
  listed: unknown[],
  later: Parameters<ReturnType<typeof scriptedRelay>["read"]>[0][],
) {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore(listed);
  for (const read of later) relay.read(read);
  relay.write(applied(listed.length));
  const carryover = cutOffCarryover(store);
  await carryover.run();
  expect(relay.writes()).toEqual([]);
  return { relay, store, carryover };
}

const unrebuilt = <Row extends object>(row: Row) => ({ ...row, preview: null });

test("the evidence wait reads the relay list again, so a preview listed later decides the carry", async () => {
  // The second read lists the rebuilt row: its newest message is unread.
  const { relay, store, carryover } = await waitingCarryover(
    [unrebuilt(conversationRow(CHANNEL, { unread: false }))],
    [
      {
        rows: [conversationRow(CHANNEL, { unread: false })],
        totals: null,
        marker: "2.0",
      },
    ],
  );
  await vi.advanceTimersByTimeAsync(2000);
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [{ type: "carry_unread", target: { channel_id: CHANNEL } }] },
  ]);
  expect(store.snapshot().carried).toBe(true);
  carryover.dispose();
});

test("a run the evidence wait's own read starts waits for that read, spending no attempt and arming no second timer", async () => {
  const { relay, store, carryover } = await waitingCarryover(
    [unrebuilt(conversationRow(CHANNEL, { unread: false }))],
    [
      {
        rows: [conversationRow(CHANNEL, { unread: false })],
        totals: null,
        marker: "2.0",
      },
    ],
  );
  // As the binding does: every store change runs the carryover.
  const stop = store.subscribe(() => void carryover.run());
  const request = relay.host.request;
  const held: (() => void)[] = [];
  relay.host.request = async (path, body, signal) => {
    if (body === undefined) await new Promise<void>((go) => held.push(go));
    return request(path, body, signal);
  };
  await vi.advanceTimersByTimeAsync(2000);
  expect(held).toHaveLength(1);
  for (const go of held.splice(0)) go();
  await vi.advanceTimersByTimeAsync(10);
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [{ type: "carry_unread", target: { channel_id: CHANNEL } }] },
  ]);
  // A run on the old list would have armed a second wait, left pending.
  expect(vi.getTimerCount()).toBe(0);
  stop();
  carryover.dispose();
});

test("a scope still showing no preview when the evidence wait runs out is carried, not dropped", async () => {
  const { relay, store, carryover } = await waitingCarryover(
    [
      unrebuilt(conversationRow(CHANNEL, { unread: false })),
      unrebuilt(threadRow(ROOT, CHANNEL, { unread: false })),
    ],
    Array.from({ length: 20 }, () => ({
      rows: [],
      totals: null,
      marker: "1.0",
    })),
  );
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(relay.writes()).toEqual([]);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        { type: "carry_unread", target: { channel_id: CHANNEL } },
        {
          type: "carry_unread",
          target: { channel_id: CHANNEL, root_id: ROOT },
        },
      ],
    },
  ]);
  expect(store.snapshot().carried).toBe(true);
  carryover.dispose();
});

test("a cut-off channel with no preview is decided without one when muted or marked unread", async () => {
  const { store } = await loadedStore([
    { ...conversationRow(DM, { kind: "dm", unread: false }), preview: null },
    conversationRow(CHANNEL, { unread: false }),
  ]);
  const base = cutOffDm();
  expect(evidenceReady(source(base, stored, new Set()), store)).toBe(false);
  // Muted: its timeline is never unread, whatever it holds.
  expect(evidenceReady(source(base, stored, new Set([DM])), store)).toBe(true);
  // NIP-RS holds a Mark as unread: carried without the relay's row.
  const markedUnread: ReadState = {
    ...stored,
    overrides: { [DM]: { set: 6, clear: 0, baseline: 5 } },
  };
  expect(evidenceReady(source(base, markedUnread, new Set()), store)).toBe(
    true,
  );
  // No stored state for it: it is never carried, so nothing is missing.
  const onlyChannel: ReadState = { frontiers: { [CHANNEL]: 5 }, overrides: {} };
  expect(evidenceReady(source(base, onlyChannel, new Set()), store)).toBe(true);
});

test("evidence ready on one attempt starts the wait over", async () => {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore(rows);
  const evidence: Record<string, Evidence> = { [DM]: { freshness: "stale" } };
  const base = nipRs({ [CHANNEL]: true }, {}, { evidence });
  for (let read = 0; read < 20; read++)
    relay.read({ rows: [], totals: null, marker: "1.0" });
  const carryover = createCarryover(
    source(base, stored, new Set()),
    store,
    () => 1,
  );
  await carryover.run();
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  // The tenth attempt finds evidence ready, but the write's outcome stays
  // unknown (no answer), so it backs off.
  delete evidence[DM];
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  const tried = relay.writes().length;
  expect(tried).toBeGreaterThan(0);
  // Stale again: the count starts over, so the next attempt carries nothing.
  evidence[DM] = { freshness: "stale" };
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(relay.writes()).toHaveLength(tried);
  expect(store.snapshot().carried).toBe(false);
  carryover.dispose();
});

test("failed writes before it do not stretch the evidence wait", async () => {
  vi.useFakeTimers();
  const { relay, store } = await loadedStore(rows);
  const base = nipRs(
    { [CHANNEL]: true },
    {},
    { evidence: { [DM]: { freshness: "stale" } } },
  );
  for (let read = 0; read < 40; read++)
    relay.read({ rows: [], totals: null, marker: "1.0" });
  const carryover = createCarryover(
    source(base, stored, new Set([CHANNEL])),
    store,
    () => 1,
  );
  // The mute's writes go unanswered for six attempts (about two minutes).
  await carryover.run();
  await vi.advanceTimersByTimeAsync(62_000);
  expect(store.snapshot().mutesMoved).toBe(false);
  relay.write(applied(1));
  await vi.advanceTimersByTimeAsync(64_000);
  expect(store.snapshot().mutesMoved).toBe(true);
  // The evidence wait still starts from its first step.
  relay.write(applied(1));
  await vi.advanceTimersByTimeAsync(14 * 60_000);
  expect(store.snapshot().carried).toBe(true);
  carryover.dispose();
});

test("an account with no NIP-RS state moves without waiting for evidence", async () => {
  const { relay, store } = await loadedStore(rows);
  const base = nipRs(
    {},
    {},
    {
      evidence: { [CHANNEL]: { sampled: undefined } },
    },
  );
  await createCarryover(source(base, EMPTY_READ_STATE, new Set()), store).run();
  expect(relay.writes()).toEqual([]);
  expect(store.snapshot().carried).toBe(true);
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
  // Unmuted during the backoff: the relay row says muted, so it is unmuted.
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

const setState = (channel: string, state: "muted" | "default") => ({
  type: "set_state",
  target: { channel_id: channel },
  state,
});

test("a follower brings relay rows to preferences in both directions, once", async () => {
  // A client that wrote preferences but not set_state, while this one was
  // closed, unmuted CHANNEL and muted DM; QUIET agrees; threads are skipped.
  const { relay, store } = await loadedStore([
    conversationRow(CHANNEL, { muted: true }),
    conversationRow(DM, { kind: "dm" }),
    conversationRow(QUIET, { muted: true }),
    threadRow(ROOT, DM),
  ]);
  store.settleMutes();
  const changed = followMutes(store, () => new Set([DM, QUIET]));
  relay.write(applied(2));
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [setState(CHANNEL, "default"), setState(DM, "muted")] },
  ]);
  // The rows now agree: another trigger sends nothing.
  changed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(relay.writes()).toHaveLength(1);
  changed.dispose();
});

test("a restart reconciles a mute whose outcome was unknown when the last session ended", async () => {
  vi.useFakeTimers();
  const { relay, store, storage } = await loadedStore(rows);
  store.settleMutes();
  const first = followMutes(
    store,
    () => new Set([CHANNEL]),
    () => 1,
  );
  relay.write({ outcomes: [{ status: "unknown", retryable: true }] });
  relay.read({ rows: [], totals: null, marker: "1.0" });
  first();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay.writes()).toHaveLength(1);
  // The client quits; what it had in memory is lost, and the relay row
  // still shows the channel unmuted.
  first.dispose();
  relay.read({ rows, totals: totals(), next: null, marker: "1.0" });
  const restarted = createActivityStore({ host: relay.host, storage });
  relay.write(applied(1));
  const second = followMutes(restarted, () => new Set([CHANNEL]));
  // The saved list is not what the relay lists now: nothing goes before a read.
  second();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay.writes()).toHaveLength(1);
  await restarted.sync();
  second();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay.writes().map((request) => request.body)).toEqual([
    { intents: [setState(CHANNEL, "muted")] },
    { intents: [setState(CHANNEL, "muted")] },
  ]);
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
  let muted = new Set([CHANNEL]);
  const changed = followMutes(
    store,
    () => muted,
    () => 1,
  );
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
  const changed = followMutes(store, () => new Set([CHANNEL]));
  changed();
  changed.dispose();
  answer?.(["unknown"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
});

test("other installs' reads stay off while a loaded list answers, stale too, and come back once a clear forgets it", async () => {
  const relay = scriptedRelay();
  const store = createActivityStore({
    host: relay.host,
    storage: memoryStorage(
      {
        v: 1,
        marker: "100.5",
        rows: [conversationRow(CHANNEL, { unread: false })],
        totals: totals({}),
      },
      { v: 1, carried: true, mutesMoved: true },
    ),
  });
  const refresh = vi.fn();
  const off = watchRelayPeers(store, refresh);
  expect(off()).toBe(true);
  // The relay has no answer queued: the read fails and the list goes stale.
  await store.sync();
  expect(store.snapshot().status).toBe("stale");
  expect(off()).toBe(true);
  expect(refresh).not.toHaveBeenCalled();
  store.clear();
  expect(off()).toBe(false);
  expect(refresh).toHaveBeenCalledTimes(1);
  relay.read({ rows: [], totals: totals({}), next: null, marker: "101.0" });
  await store.sync();
  expect(off()).toBe(true);
  expect(refresh).toHaveBeenCalledTimes(1);
  store.dispose();
});
