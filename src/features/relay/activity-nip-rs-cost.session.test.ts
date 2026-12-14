import { afterEach, expect, it, vi } from "vitest";
import type { ReadFilter, RelayEvent } from "./events";
import type { LiveCallbacks } from "./live";
import { readJournal, type ReadJournal } from "./read-state-storage";
import { createRelaySession } from "./session";
import {
  conversationRow,
  hex,
  memoryStorage,
  scriptedRelay,
  totals,
} from "./activity-relay-fixture";
import { keypair, message, metadata, roster } from "./testing";
// The real host codec with an ephemeral identity, as read-state.test.ts does.
import {
  decodeReadState,
  signReadState,
  // @ts-expect-error Node-only host module
} from "../../../browser-host/read-state.mjs";

/**
 * What NIP-RS costs a `/buzz/v1` session: read-state requests and decrypts at
 * start, before and after the one-time carryover, and on a reconnect. The
 * account has read state from several installs (Stable, mobile, other
 * desktops), each its own slot. Until the carryover every slot is decrypted
 * on each read; after it only this installation's own (publish-only).
 */

const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

const CHANNEL = "other";
const INSTALLS = 6;
/** What the store saved; without `list`, only the flags (as after a clear). */
const saved = (list: boolean) =>
  list
    ? {
        v: 1,
        marker: "100.5",
        rows: [conversationRow(CHANNEL, { unread: false, preview: hex("a") })],
        totals: totals({}),
      }
    : undefined;
const savedFlags = (carried: boolean) => ({
  v: 1,
  carried,
  mutesMoved: carried,
});
const page = () => ({
  rows: [],
  totals: totals({}),
  next: null,
  marker: "101.0",
});
const idle = async () => {
  for (let turn = 0; turn < 20; turn++)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Whether `event` matches `filter`: kind, `#h`/`#d` scope and `since`. */
const matches = (filter: ReadFilter, event: RelayEvent) =>
  !!filter.kinds?.includes(event.kind) &&
  (["h", "d"] as const).every((name) => {
    const wanted = filter[`#${name}`];
    const value = event.tags.find(([tag]) => tag === name)?.[1];
    return !wanted || (value !== undefined && wanted.includes(value));
  }) &&
  event.created_at >= (filter.since ?? 0);

/** The relay's answer: read state from the installs, anything else from
 * `events` as the filters scope it. */
function answer(
  filters: readonly ReadFilter[],
  events: readonly RelayEvent[],
  readState: (filters: readonly ReadFilter[]) => Promise<RelayEvent[]>,
) {
  if (filters.some((filter) => filter.kinds?.includes(30078)))
    return readState(filters);
  return events.filter((event) =>
    filters.some((filter) => matches(filter, event)),
  );
}

/** `listReads`: how many `/buzz/v1` list reads succeed; the rest fail.
 * `savedList`: whether a list was saved from an earlier session. */
function setup(carried: boolean, listReads = 10, savedList = true) {
  const viewer = keypair();
  const relayKey = keypair();
  const peer = keypair();
  const relay = scriptedRelay();
  for (let read = 0; read < listReads; read++) relay.read(page());
  const remote: RelayEvent[] = Array.from({ length: INSTALLS }, (_, at) =>
    signReadState(
      {
        slot: at.toString(16).padStart(2, "0").repeat(16),
        createdAt: 1_700_000_100 + at,
        blob: { v: 1, client_id: `install-${at}`, contexts: { [CHANNEL]: 50 } },
      },
      viewer.secret,
      1_700_000_100 + at,
    ),
  );
  const decode = vi.fn(async (events: readonly RelayEvent[]) =>
    decodeReadState(events, viewer.secret),
  );
  const ownReads = vi.fn(async (filters?: readonly ReadFilter[]) => {
    // A relay answers a coordinate read with those coordinates only.
    const named = filters?.flatMap((filter) => filter["#d"] ?? []);
    const d = (event: RelayEvent) => event.tags.find(([n]) => n === "d")?.[1];
    return named?.length
      ? remote.filter((event) => named.includes(d(event) ?? ""))
      : remote;
  });
  // The viewer's roster, as a complete roster read returns it: the carryover
  // moves only once one has committed (`rosterAsOf`). An empty answer would
  // drop the channel, leaving the evidence gate nothing to check.
  const listed = [
    roster(relayKey, CHANNEL, [viewer.pubkey, peer.pubkey], 10),
    metadata(relayKey, CHANNEL, CHANNEL, 10),
  ];
  // What the unread repair reads in the channel: one message from another
  // member, read by the installs' position (50). It gives NIP-RS sampled
  // evidence there, the carryover's other gate.
  const history = [message(peer, CHANNEL, "hello", 40)];
  const query = vi.fn(async (filters: readonly ReadFilter[]) =>
    answer(filters, [...listed, ...history], ownReads),
  );
  const readStateSnapshot = vi.fn(async () => ownReads());
  let live: LiveCallbacks | undefined;
  let journal: ReadJournal | undefined;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relayKey.pubkey,
      query,
      media: () => undefined,
      activityApi: relay.host,
      readState: {
        decode,
        // Thread follows: their own slot shape, read from the same snapshot.
        decodeFollows: async () => [],
        communityId: "test-community",
      },
      readStateSnapshot,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      activityStorage: memoryStorage(saved(savedList), savedFlags(carried)),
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
  live?.receive(listed);
  // Connected, as the app is at start. The roster catch-up commits a complete
  // read (the carryover's roster gate) and the unread repair samples the
  // channel (its evidence gate), so an uncarried session moves at start.
  live?.state({ status: "connected", routes: [] });
  live?.established();
  /** NIP-RS work since the last call: read-state reads and decrypts. */
  let last = { reads: 0, decrypts: 0 };
  const cost = () => {
    const now = {
      reads: ownReads.mock.calls.length,
      decrypts: decode.mock.calls.reduce(
        (sum, [events]) => sum + events.length,
        0,
      ),
    };
    const spent = {
      reads: now.reads - last.reads,
      decrypts: now.decrypts - last.decrypts,
    };
    last = now;
    return spent;
  };
  return {
    ...owner,
    cost,
    reconnect() {
      if (!live) throw new Error("No live connection");
      live.state({ status: "connected", routes: [] });
      live.state({ status: "retrying", routes: [] });
      live.state({ status: "connected", routes: [] });
      live.established();
    },
  };
}

/** Start the way the app does (connect, then the sidebar asks for unread),
 * then reconnect. */
async function measure(
  carried: boolean,
  listReads?: number,
  savedList?: boolean,
) {
  const h = setup(carried, listReads, savedList);
  await idle();
  const connect = h.cost();
  await h.session.unread.ensure();
  await idle();
  const start = h.cost();
  const sync = h.session.unread.sync();
  h.reconnect();
  await idle();
  const reconnect = h.cost();
  return { connect, start, reconnect, sync };
}

it("after the carryover, NIP-RS decrypts no other install's read state, at start or on reconnect", async () => {
  const before = await measure(false);
  const after = await measure(true);
  // Connecting reads no NIP-RS: the sidebar's ask does, as before.
  expect(before.connect).toEqual({ reads: 0, decrypts: 0 });
  expect(after.connect).toEqual({ reads: 0, decrypts: 0 });
  // Before the carryover, NIP-RS must load in full: the move reads it.
  expect(before.start.reads).toBe(1);
  expect(before.start.decrypts).toBe(INSTALLS);
  // The move finished at start, so even that session's reconnect is
  // publish-only. The snapshot is still read (thread follows and the shared
  // capacity check need it), but no other install is decrypted.
  expect(before.reconnect).toEqual({ reads: 1, decrypts: 0 });
  expect(after.start).toEqual({ reads: 1, decrypts: 0 });
  expect(after.reconnect).toEqual({ reads: 1, decrypts: 0 });
  // Its own state loads complete, so the notification gate and the "new"
  // divider open on it as before (both wait on this completeness).
  expect(after.sync).toMatchObject({
    status: "reconciled",
    completeness: "snapshot",
  });
});

it("a carried session merges every install's reads until the relay's list loads, not while a loaded one goes stale", async () => {
  // A saved list answers, and still does once its reads fail: NIP-RS stands
  // in for none of its rows, so other installs stay undecrypted.
  const stale = await measure(true, 0);
  expect(stale.start).toEqual({ reads: 1, decrypts: 0 });
  expect(stale.reconnect).toEqual({ reads: 1, decrypts: 0 });
  // With no list yet (none saved, as after an access change clears it, and
  // none readable), NIP-RS answers for every row and needs every device.
  const unloaded = await measure(true, 0, false);
  expect(unloaded.start).toEqual({ reads: 1, decrypts: INSTALLS });
  expect(unloaded.reconnect).toEqual({ reads: 1, decrypts: INSTALLS });
});
