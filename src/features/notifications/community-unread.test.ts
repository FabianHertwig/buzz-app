import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Communities } from "../communities/service";
import type { RelayData } from "../relay/service";
import type { RelaySession } from "../relay/session";
import type { UnreadSnapshot } from "../relay/unread";
import {
  BACKGROUND_JITTER_MS,
  BACKGROUND_UNREAD_LIMIT,
  createCommunityUnreads,
  observeCommunityUnread,
  relayCommunityUnread,
  type CommunityUnread,
  type UnreadGates,
} from "./community-unread";
import { soloConversation } from "../../bundled/focus/status";
import type {
  ActivityRow,
  ActivityTarget,
  ActivityTotals,
} from "../relay/activity-api";
import type { ActivityState } from "../relay/activity-store";

const viewer = "a".repeat(64);
const one = "https://one.example";
const two = "https://two.example";
const cleanups: (() => void)[] = [];
// Background admission waits a random 0–3 s; tests start each at once.
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function signal() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
    get size() {
      return listeners.size;
    },
  };
}

/** A community session reduced to what the sidebar's unread rows read. */
function fakeSession() {
  let preferences: { status: string; data?: { muted: string[] } } = {
    status: "ready",
    data: { muted: [] },
  };
  let channels: {
    id: string;
    members?: string[];
    viewerMembership?: { pubkey: string; joined: boolean };
    huddle?: true;
    cached?: true;
    channelType?: string;
  }[] = [];
  let listStatus = "loading";
  const unread = new Map<string, Partial<UnreadSnapshot>>();
  const snapshots: string[] = [];
  let liveStatus = "connected";
  const ensure = vi.fn(async () => {});
  const prefs = signal(),
    list = signal(),
    live = signal();
  const watchers = new Map<string, Set<() => void>>();
  const rows = {
    get size() {
      return [...watchers.values()].reduce((sum, set) => sum + set.size, 0);
    },
  };
  const session = {
    channelLifecycle: {
      snapshot: () => ({ hidden: [] }),
      subscribe: signal().subscribe,
    },
    live: {
      snapshot: () => ({ status: liveStatus, routes: [] }),
      subscribe: live.subscribe,
    },
    sidebarPreferences: {
      snapshot: () => preferences,
      subscribe: prefs.subscribe,
    },
    channels: {
      list: () => ({ status: listStatus, channels }),
      subscribeList: list.subscribe,
    },
    unread: {
      snapshot: ({ channelId }: { channelId: string }) => {
        snapshots.push(channelId);
        return {
          manual: "none",
          observedCount: 0,
          attentionCount: 0,
          coverage: "observed",
          freshness: "observed",
          ...unread.get(channelId),
        };
      },
      // Each channel's listeners hear only that channel's changes, as in the
      // real capability.
      subscribe: (
        { channelId }: { channelId: string },
        listener: () => void,
      ) => {
        const set = watchers.get(channelId) ?? new Set<() => void>();
        watchers.set(channelId, set);
        set.add(listener);
        return () => {
          set.delete(listener);
        };
      },
      ensure,
    },
  } as unknown as RelaySession;
  return {
    session,
    ensure,
    rows,
    live,
    connection(status: string) {
      liveStatus = status;
      live.emit();
    },
    /** Lists fresh joined channels while the roster is still loading. */
    load(...ids: string[]) {
      channels = ids.map((id) => ({ id, members: [viewer] }));
      list.emit();
    },
    /** Lists channels repair cannot read while the roster is still loading. */
    loadUnreadable(channel: { id: string; members: string[]; cached?: true }) {
      channels = [channel];
      list.emit();
    },
    /** Explicit viewer evidence overrides a roster retained for its peers. */
    membership(channel: (typeof channels)[number]) {
      channels = [channel];
      list.emit();
    },
    /** Adds a joined channel of `type` to the roster. */
    channelType(id: string, type: string) {
      channels = [...channels, { id, members: [viewer], channelType: type }];
      list.emit();
    },
    join(...ids: string[]) {
      channels = ids.map((id) => ({ id, members: [viewer] }));
      listStatus = "ready";
      list.emit();
    },
    set(id: string, snapshot: Partial<UnreadSnapshot>) {
      unread.set(id, snapshot);
      for (const listener of [...(watchers.get(id) ?? [])]) listener();
    },
    /** The channels whose unread was read since the last call. */
    reads() {
      return snapshots.splice(0);
    },
    preferences(next: typeof preferences) {
      preferences = next;
      prefs.emit();
    },
  };
}

function observe(
  fake: ReturnType<typeof fakeSession>,
  allows?: (id: string) => boolean,
) {
  const publish = vi.fn<(state: CommunityUnread | undefined) => void>();
  const gates = allows && {
    allows: (target: { channelId?: string }) => allows(target.channelId ?? ""),
    subscribe: () => () => {},
  };
  cleanups.push(
    observeCommunityUnread(
      fake.session,
      viewer,
      one,
      publish,
      gates as Parameters<typeof observeCommunityUnread>[4],
    ),
  );
  return () => publish.mock.lastCall?.[0];
}

it("counts items that need you and reports ordinary unread as a dot", () => {
  const fake = fakeSession();
  const state = observe(fake);
  fake.join("a", "b");
  expect(state()).toEqual({ unread: false, attention: 0 });
  fake.set("a", { observedCount: 3 });
  expect(state()).toEqual({ unread: true, attention: 0 });
  fake.set("b", { observedCount: 2, attentionCount: 2 });
  expect(state()).toEqual({ unread: true, attention: 2 });
});

it("keeps the totals right as channels change, leave and are muted, without rereading the others", () => {
  const fake = fakeSession();
  const state = observe(fake);
  const ids = Array.from({ length: 50 }, (_, i) => `c${i}`);
  fake.join(...ids);
  fake.reads();
  fake.set("c7", { observedCount: 2, attentionCount: 2 });
  fake.set("c9", { observedCount: 1, attentionCount: 1 });
  expect(state()).toEqual({ unread: true, attention: 3 });
  expect(fake.reads()).toEqual(["c7", "c9"]);
  fake.join(...ids);
  expect(fake.reads()).toEqual([]);
  fake.set("c7", { observedCount: 0, attentionCount: 0 });
  expect(state()).toEqual({ unread: true, attention: 1 });
  fake.join(...ids.filter((id) => id !== "c9"));
  expect(state()).toEqual({ unread: false, attention: 0 });
  fake.set("c9", { observedCount: 4, attentionCount: 4 });
  expect(state()).toEqual({ unread: false, attention: 0 });
  fake.set("c3", { observedCount: 5, attentionCount: 0 });
  expect(state()).toEqual({ unread: true, attention: 0 });
  fake.preferences({ status: "ready", data: { muted: ["c3"] } });
  expect(state()).toEqual({ unread: false, attention: 0 });
  fake.set("c3", { observedCount: 6, attentionCount: 0 });
  expect(state()).toEqual({ unread: false, attention: 0 });
  fake.set("c3", { observedCount: 6, attentionCount: 1 });
  expect(state()).toEqual({ unread: true, attention: 1 });
});

it("follows the sidebar row a visit quieted, and keeps manual unread", () => {
  const fake = fakeSession();
  const state = observe(fake);
  fake.join("a");
  fake.set("a", {
    observedCount: 4,
    attentionCount: 1,
    row: {
      observedCount: 0,
      attentionCount: 0,
      threadCount: 0,
      markedCount: 0,
    },
  });
  expect(state()).toEqual({ unread: false, attention: 0 });
  fake.set("a", { observedCount: 0, manual: "local-only" });
  expect(state()).toEqual({ unread: true, attention: 0 });
});

it("viewer membership excludes a removed viewer even when peer rosters remain", () => {
  const fake = fakeSession();
  const state = observe(fake);
  fake.membership({
    id: "a",
    members: [viewer, "peer"],
    viewerMembership: { pubkey: viewer, joined: false },
  });
  fake.set("a", { observedCount: 3 });
  expect(state()).toEqual({ unread: false, attention: 0 });
});

it("viewer membership includes a joined viewer without a peer-roster entry", () => {
  const fake = fakeSession();
  const state = observe(fake);
  fake.membership({
    id: "a",
    members: ["peer"],
    viewerMembership: { pubkey: viewer, joined: true },
  });
  fake.set("a", { observedCount: 3 });
  expect(state()).toEqual({ unread: true, attention: 0 });
});

it("counts muted channels as their sidebar rows do, and leaves out channels notification settings exclude", () => {
  const fake = fakeSession();
  const state = observe(fake, (id) => id !== "quiet");
  fake.join("muted", "quiet", "open");
  fake.channelType("dm", "dm");
  fake.preferences({ status: "ready", data: { muted: ["muted", "dm"] } });
  fake.set("muted", { observedCount: 5, attentionCount: 0 });
  fake.set("quiet", { observedCount: 5, attentionCount: 5 });
  expect(state()).toEqual({ unread: false, attention: 0 });
  // A muted channel's mention still shows, as in its sidebar row.
  fake.set("muted", { observedCount: 5, attentionCount: 1 });
  expect(state()).toEqual({ unread: true, attention: 1 });
  fake.set("muted", { observedCount: 0, attentionCount: 0 });
  expect(state()).toEqual({ unread: false, attention: 0 });
  // A muted DM still shows.
  fake.set("dm", { observedCount: 1, attentionCount: 0 });
  expect(state()).toEqual({ unread: true, attention: 0 });
  fake.set("dm", { observedCount: 0 });
  fake.set("open", { observedCount: 1 });
  expect(state()).toEqual({ unread: true, attention: 0 });
});

it("asks a gate again on each roster publish, even for an unchanged row", () => {
  const fake = fakeSession();
  const blocked = new Set<string>();
  const state = observe(fake, (id) => !blocked.has(id));
  fake.join("open");
  fake.set("open", { observedCount: 1, attentionCount: 1 });
  expect(state()).toEqual({ unread: true, attention: 1 });
  blocked.add("open");
  fake.channelType("dm", "dm");
  expect(state()).toEqual({ unread: false, attention: 0 });
  blocked.delete("open");
  fake.channelType("other", "dm");
  expect(state()).toEqual({ unread: true, attention: 1 });
});

it("is unknown, never all read, until confirmed mutes are known", () => {
  const fake = fakeSession();
  fake.preferences({ status: "loading" });
  const state = observe(fake);
  fake.join("a");
  fake.set("a", { observedCount: 1 });
  expect(state()).toBeUndefined();
  fake.preferences({ status: "unsupported" });
  expect(state()).toEqual({ unread: true, attention: 0 });
});

it("stops observing every channel when disposed", () => {
  const fake = fakeSession();
  const publish = vi.fn();
  const stop = observeCommunityUnread(fake.session, viewer, one, publish);
  fake.join("a", "b");
  expect(fake.rows.size).toBe(2);
  stop();
  expect(fake.rows.size).toBe(0);
  publish.mockClear();
  fake.set("a", { observedCount: 1 });
  fake.join("a", "b", "c");
  expect(publish).not.toHaveBeenCalled();
});

it("keys every joined community's unread, opening its session and repair once", async () => {
  const [first, second] = [fakeSession(), fakeSession()];
  const sessions = new Map<string, { relay: RelayData }>(
    (
      [
        [one, first],
        [two, second],
      ] as const
    ).map(([id, fake]) => {
      const changes = signal();
      const relay = {
        snapshot: () => ({ status: "ready", viewer, session: fake.session }),
        subscribe: changes.subscribe,
      } as unknown as RelayData;
      return [id, { relay }] as const;
    }),
  );
  let open = new Set<string>([one]);
  const client = signal();
  let snapshot = {
    viewer,
    selected: one,
    memberships: [{ id: one }, { id: two }],
  };
  const opened = vi.fn((id: string) =>
    open.has(id) ? sessions.get(id)?.relay : undefined,
  );
  const communities = {
    snapshot: () => snapshot,
    subscribe: client.subscribe,
    open: opened,
    relay: { snapshot: () => ({ status: "ready" }), subscribe: () => () => {} },
  } as unknown as Communities;
  const unreads = createCommunityUnreads(communities);
  cleanups.push(unreads.dispose);
  // Badges wait for the selected community's first repair.
  expect(opened).not.toHaveBeenCalledWith(two, true);
  // Repair reads the roster's channels, so it waits for one it can read.
  expect(first.ensure).not.toHaveBeenCalled();
  first.loadUnreadable({ id: "a", members: [viewer], cached: true });
  expect(first.ensure).not.toHaveBeenCalled();
  first.loadUnreadable({ id: "a", members: ["someone-else"] });
  expect(first.ensure).not.toHaveBeenCalled();
  first.membership({
    id: "a",
    members: [viewer],
    viewerMembership: { pubkey: viewer, joined: false },
  });
  expect(first.ensure).not.toHaveBeenCalled();
  first.membership({
    id: "a",
    viewerMembership: { pubkey: viewer, joined: true },
  });
  expect(first.ensure).toHaveBeenCalledTimes(1);
  expect(opened).not.toHaveBeenCalledWith(two, true);
  await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(two, true));
  first.join("a");
  first.set("a", { observedCount: 1, attentionCount: 1 });
  expect([...unreads.snapshot()]).toEqual([
    [one, { unread: true, attention: 1 }],
  ]);
  expect(opened).toHaveBeenCalledWith(two, true);
  expect(first.ensure).toHaveBeenCalledTimes(1);
  // A community whose session opens later is picked up when memberships change.
  open = new Set([one, two]);
  snapshot = { ...snapshot, selected: two };
  client.emit();
  second.join("b");
  second.set("b", { observedCount: 2 });
  expect(unreads.snapshot().get(two)).toEqual({ unread: true, attention: 0 });
  // Its session acts on it only once a repair has sampled what it counts: a
  // live arrival alone leaves older unread still on its way.
  expect(unreads.session(two)).toBeUndefined();
  second.set("b", { observedCount: 2, sampled: true });
  expect(unreads.snapshot().get(two)).toEqual({ unread: true, attention: 0 });
  expect(unreads.session(two)).toBe(second.session);
  second.set("b", { observedCount: 2, sampled: true, freshness: "stale" });
  expect(unreads.session(two)).toBeUndefined();
  second.set("b", { observedCount: 2, sampled: true });
  expect(unreads.session(two)).toBe(second.session);
  // Leaving drops it.
  snapshot = { ...snapshot, selected: one, memberships: [{ id: one }] };
  client.emit();
  expect([...unreads.snapshot().keys()]).toEqual([one]);
  expect(unreads.session(two)).toBeUndefined();
  expect(first.ensure).toHaveBeenCalledTimes(1);
  expect(second.rows.size).toBe(0);
});

it("Focus judges each community's conversations in that community, whatever is selected", async () => {
  const [first, second] = [fakeSession(), fakeSession()];
  const fakes = new Map([
    [one, first],
    [two, second],
  ]);
  const relays = new Map(
    [...fakes].map(([id, fake]) => [
      id,
      {
        snapshot: () => ({ status: "ready", viewer, session: fake.session }),
        subscribe: () => () => {},
      } as unknown as RelayData,
    ]),
  );
  const client = signal();
  let snapshot: {
    viewer: string;
    selected: string | null;
    memberships: { id: string }[];
  } = {
    viewer,
    selected: one,
    memberships: [{ id: one }, { id: two }],
  };
  const communities = {
    snapshot: () => snapshot,
    subscribe: client.subscribe,
    open: (id: string) => relays.get(id),
    relay: { snapshot: () => ({ status: "ready" }), subscribe: () => () => {} },
  } as unknown as Communities;
  // Focus's gate, looking each target up as the community reader does.
  const gates: UnreadGates = {
    allows: (target) =>
      soloConversation(
        target.kind === "conversation"
          ? relays.get(target.scope.communityOrigin)?.snapshot()
          : undefined,
        target,
      ),
    subscribe: () => () => {},
  };
  const unreads = createCommunityUnreads(communities, gates);
  cleanups.push(unreads.dispose);
  // The same channel id is a stream in one and a Solo chat in two.
  first.join();
  first.channelType("x", "stream");
  first.set("x", { observedCount: 1, attentionCount: 1 });
  second.join();
  second.channelType("x", "solo");
  second.set("x", { observedCount: 1, attentionCount: 1 });
  await vi.waitFor(() =>
    expect(unreads.snapshot().get(two)).toEqual({ unread: true, attention: 1 }),
  );
  // One counts no channel, so its unread is not known: never a badge.
  expect(unreads.snapshot().get(one)).toBeUndefined();
  for (const selected of [two, null]) {
    snapshot = { ...snapshot, selected };
    client.emit();
    expect(unreads.snapshot().get(one)).toBeUndefined();
    expect(unreads.snapshot().get(two)).toEqual({ unread: true, attention: 1 });
  }
  // Its own roster change is judged again in its own community.
  second.join();
  second.channelType("x", "stream");
  expect(unreads.snapshot().get(two)).toBeUndefined();
});

function observeKnown(fake: ReturnType<typeof fakeSession>) {
  const publish = vi.fn<(state: CommunityUnread | undefined) => void>();
  cleanups.push(
    observeCommunityUnread(fake.session, viewer, one, publish, undefined, {
      known: true,
    }),
  );
  return () => publish.mock.lastCall?.[0];
}

it("hides a known community's badge while its connection is down, and restores it after reconnecting", () => {
  const fake = fakeSession();
  const state = observeKnown(fake);
  fake.join("a", "b");
  fake.set("a", { observedCount: 1, attentionCount: 1 });
  expect(state()).toEqual({ unread: true, attention: 1 });
  // A dropped connection marks the session's unread stale.
  fake.set("a", { observedCount: 1, attentionCount: 1, freshness: "stale" });
  expect(state()).toBeUndefined();
  // The reconnect's read observes it again.
  fake.set("a", { observedCount: 1, attentionCount: 1 });
  expect(state()).toEqual({ unread: true, attention: 1 });
});

it("is unknown when no channel has observed evidence, and counts the ones that do", () => {
  const fake = fakeSession();
  const state = observeKnown(fake);
  const unknown = {
    coverage: "unknown",
    observedCount: null,
    attentionCount: null,
  } as const;
  fake.join("a", "b");
  fake.set("a", unknown);
  fake.set("b", unknown);
  expect(state()).toBeUndefined();
  fake.set("b", { observedCount: 2, attentionCount: 1 });
  expect(state()).toEqual({ unread: true, attention: 1 });
  fake.set("b", { observedCount: 0, attentionCount: 0 });
  expect(state()).toEqual({ unread: false, attention: 0 });
});

it("hides the badge while the live connection is down, even when reads still succeed", () => {
  const fake = fakeSession();
  // Startup: HTTP reads observed unread, but the socket never connected.
  fake.connection("retrying");
  const state = observeKnown(fake);
  fake.join("a");
  fake.set("a", { observedCount: 1, attentionCount: 1 });
  expect(state()).toBeUndefined();
  fake.connection("connected");
  expect(state()).toEqual({ unread: true, attention: 1 });
  // A drop, then a successful finite refresh while the socket is still down.
  fake.connection("retrying");
  expect(state()).toBeUndefined();
  fake.set("a", { observedCount: 2, attentionCount: 2 });
  expect(state()).toBeUndefined();
  fake.connection("connected");
  expect(state()).toEqual({ unread: true, attention: 2 });
});

it("stops listening to the live connection when disposed", () => {
  const fake = fakeSession();
  const stop = observeCommunityUnread(
    fake.session,
    viewer,
    one,
    () => {},
    undefined,
    { known: true },
  );
  expect(fake.live.size).toBe(1);
  stop();
  expect(fake.live.size).toBe(0);
});

it("opens at most the background limit, plus communities selected this launch", () => {
  const ids = Array.from(
    { length: BACKGROUND_UNREAD_LIMIT + 3 },
    (_, index) => `https://c${index}.example`,
  );
  const client = signal();
  let snapshot = {
    viewer,
    selected: ids[0] as string,
    memberships: ids.map((id) => ({ id })),
  };
  const opened = vi.fn((_id: string) => undefined);
  const communities = {
    snapshot: () => snapshot,
    subscribe: client.subscribe,
    open: opened,
    // The selected community's session is unavailable, so badges do not wait.
    relay: { snapshot: () => ({ status: "error" }), subscribe: () => () => {} },
  } as unknown as Communities;
  const unreads = createCommunityUnreads(communities);
  cleanups.push(unreads.dispose);
  const asked = () => new Set(opened.mock.calls.map(([id]) => id));
  vi.runOnlyPendingTimers();
  expect(asked()).toEqual(new Set(ids.slice(0, BACKGROUND_UNREAD_LIMIT)));
  // Selecting one past the limit keeps observing it after it is left.
  const late = ids.at(-1) as string;
  snapshot = { ...snapshot, selected: late };
  client.emit();
  snapshot = { ...snapshot, selected: ids[0] as string };
  opened.mockClear();
  client.emit();
  expect(asked()).toEqual(
    new Set([...ids.slice(0, BACKGROUND_UNREAD_LIMIT), late]),
  );
});

it("badges wait for a restored selection's first repair, not the loading snapshot", async () => {
  const [first, second] = [fakeSession(), fakeSession()];
  let release = () => {};
  first.ensure.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const relays = new Map<string, RelayData>(
    (
      [
        [one, first],
        [two, second],
      ] as const
    ).map(([id, fake]) => [
      id,
      {
        snapshot: () => ({ status: "ready", viewer, session: fake.session }),
        subscribe: () => () => {},
      } as unknown as RelayData,
    ]),
  );
  const client = signal();
  // Before hydration nothing is selected yet; that is not Personal space.
  let snapshot: {
    status: string;
    viewer?: string;
    selected: string | null;
    memberships: { id: string }[];
  } = { status: "loading", selected: null, memberships: [] };
  const opened = vi.fn((id: string) => relays.get(id));
  const communities = {
    snapshot: () => snapshot,
    subscribe: client.subscribe,
    open: opened,
    relay: { snapshot: () => ({ status: "ready" }), subscribe: () => () => {} },
  } as unknown as Communities;
  const unreads = createCommunityUnreads(communities);
  cleanups.push(unreads.dispose);
  snapshot = {
    status: "ready",
    viewer,
    selected: one,
    memberships: [{ id: one }, { id: two }],
  };
  client.emit();
  first.load("a");
  expect(first.ensure).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  expect(opened).not.toHaveBeenCalledWith(two, true);
  release();
  await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(two, true));
});

it("badges open at once when nothing is selected after loading", () => {
  const fake = fakeSession();
  const relay = {
    snapshot: () => ({ status: "ready", viewer, session: fake.session }),
    subscribe: () => () => {},
  } as unknown as RelayData;
  const opened = vi.fn((_id: string) => relay);
  const communities = {
    snapshot: () => ({
      status: "ready",
      viewer,
      selected: null,
      memberships: [{ id: two }],
    }),
    subscribe: () => () => {},
    open: opened,
    relay: { snapshot: () => ({ status: "ready" }), subscribe: () => () => {} },
  } as unknown as Communities;
  const unreads = createCommunityUnreads(communities);
  cleanups.push(unreads.dispose);
  vi.runOnlyPendingTimers();
  expect(opened).toHaveBeenCalledWith(two, true);
});

it("opens background communities after a bounded random delay, never the selected one", () => {
  vi.mocked(Math.random).mockReturnValue(0.5);
  const three = "https://three.example";
  const client = signal();
  let snapshot: {
    viewer: string;
    selected: string | null;
    memberships: { id: string }[];
  } = {
    viewer,
    selected: one,
    memberships: [{ id: one }, { id: two }, { id: three }],
  };
  const opened = vi.fn((_id: string) => undefined);
  const communities = {
    snapshot: () => snapshot,
    subscribe: client.subscribe,
    open: opened,
    relay: { snapshot: () => ({ status: "error" }), subscribe: () => () => {} },
  } as unknown as Communities;
  const unreads = createCommunityUnreads(communities);
  cleanups.push(unreads.dispose);
  const asked = () => opened.mock.calls.map(([id]) => id);
  // The selected community opens at once; the rest wait 1.5 s.
  expect(asked()).toEqual([one]);
  vi.advanceTimersByTime(1000);
  // Ordinary updates don't restart the deadline.
  client.emit();
  expect(asked()).not.toContain(two);
  // Selecting a pending community opens it at once.
  snapshot = { ...snapshot, selected: two };
  client.emit();
  expect(asked()).toContain(two);
  expect(asked()).not.toContain(three);
  vi.advanceTimersByTime(499);
  expect(asked()).not.toContain(three);
  vi.advanceTimersByTime(1);
  expect(asked()).toContain(three);
});

it("cancels a pending admission on leave, viewer change and dispose", () => {
  vi.mocked(Math.random).mockReturnValue(0.5);
  const client = signal();
  let snapshot = {
    viewer,
    selected: one as string | null,
    memberships: [{ id: one }, { id: two }],
  };
  const opened = vi.fn((_id: string) => undefined);
  const communities = {
    snapshot: () => snapshot,
    subscribe: client.subscribe,
    open: opened,
    relay: { snapshot: () => ({ status: "error" }), subscribe: () => () => {} },
  } as unknown as Communities;
  const unreads = createCommunityUnreads(communities);
  const asked = () => opened.mock.calls.map(([id]) => id);
  // Leaving before the delay ends never opens it, and rejoining waits again.
  snapshot = { ...snapshot, memberships: [{ id: one }] };
  client.emit();
  vi.advanceTimersByTime(BACKGROUND_JITTER_MS);
  expect(asked()).not.toContain(two);
  snapshot = { ...snapshot, memberships: [{ id: one }, { id: two }] };
  client.emit();
  vi.advanceTimersByTime(1000);
  // Another account with the same community ids draws a fresh delay.
  snapshot = { ...snapshot, viewer: "b".repeat(64) };
  client.emit();
  vi.advanceTimersByTime(1000);
  expect(asked()).not.toContain(two);
  vi.advanceTimersByTime(500);
  expect(asked()).toContain(two);
  // And one admitted for the old account isn't carried over.
  opened.mockClear();
  snapshot = { ...snapshot, viewer };
  client.emit();
  expect(asked()).not.toContain(two);
  // Disposing cancels what is still pending.
  unreads.dispose();
  vi.advanceTimersByTime(BACKGROUND_JITTER_MS);
  expect(asked()).not.toContain(two);
});

const relayTotals = (fields: Partial<ActivityTotals> = {}): ActivityTotals => ({
  channel: 0,
  dm: 0,
  solo: 0,
  thread: 0,
  mention: 0,
  ...fields,
});
const relayState = (
  totals: ActivityTotals | null,
  status: ActivityState["status"] = "ready",
): ActivityState => ({
  status,
  totals,
  rows: new Map(),
});

it("on /buzz/v1, attention sums DMs, solo chats, threads and mentions", () => {
  expect(
    relayCommunityUnread(
      relayState(
        relayTotals({ channel: 4, dm: 1, solo: 2, thread: 3, mention: 5 }),
      ),
    ),
  ).toEqual({ unread: true, attention: 11 });
});

it("on /buzz/v1, channels alone are a dot, and nothing is nothing", () => {
  expect(relayCommunityUnread(relayState(relayTotals({ channel: 2 })))).toEqual(
    {
      unread: true,
      attention: 0,
    },
  );
  expect(relayCommunityUnread(relayState(relayTotals()))).toEqual({
    unread: false,
    attention: 0,
  });
});

it("on /buzz/v1, an unloaded list or no totals leave the NIP-RS count", () => {
  expect(relayCommunityUnread(relayState(relayTotals(), "empty"))).toBe(
    undefined,
  );
  expect(relayCommunityUnread(relayState(null))).toBe(undefined);
});

it("a session on /buzz/v1 waits for carryover before publishing relay totals and switches once carried", () => {
  const fake = fakeSession();
  const changes = signal();
  let carried = false;
  let state = relayState(relayTotals());
  Object.assign(fake.session, {
    relayActivity: {
      mode: "on",
      get carried() {
        return carried;
      },
      snapshot: () => state,
      subscribe: changes.subscribe,
    },
  });
  const published = observe(fake);
  fake.join("a");
  fake.set("a", { observedCount: 1, attentionCount: 2 });
  // While carryover is still running (`carried: false`), keep publishing NIP-RS
  // totals instead of the relay's initial zero totals.
  expect(published()).toEqual({ unread: true, attention: 2 });

  // Once carryover finishes and notifies subscribers, switch to relay totals.
  carried = true;
  state = relayState(relayTotals({ dm: 1 }));
  changes.emit();
  expect(published()).toEqual({ unread: true, attention: 1 });
});

it("a session on /buzz/v1 publishes from its totals and follows their changes", () => {
  const fake = fakeSession();
  const changes = signal();
  let state = relayState(relayTotals({ dm: 1 }));
  Object.assign(fake.session, {
    relayActivity: {
      mode: "on",
      snapshot: () => state,
      subscribe: changes.subscribe,
    },
  });
  const published = observe(fake);
  fake.join("a");
  // NIP-RS evidence says otherwise; the relay's totals win.
  fake.set("a", { observedCount: 3, attentionCount: 3 });
  expect(published()).toEqual({ unread: true, attention: 1 });
  state = relayState(relayTotals());
  changes.emit();
  expect(published()).toEqual({ unread: false, attention: 0 });
});

it("on /buzz/v1, a gate leaves out the conversations it blocks until it lifts", () => {
  const fake = fakeSession();
  const changes = signal();
  const gate = signal();
  const row = (kind: ActivityRow["kind"], id: string, channelId = id) =>
    ({ kind, id, channelId, unread: true }) as ActivityRow;
  const rows = (...listed: ActivityRow[]) =>
    new Map(listed.map((item) => [item.id, item]));
  const team = row("channel", "team");
  let state: ActivityState = {
    ...relayState(relayTotals({ channel: 1, mention: 1 })),
    rows: rows(team),
  };
  Object.assign(fake.session, {
    relayActivity: {
      mode: "on",
      snapshot: () => state,
      subscribe: changes.subscribe,
    },
  });
  let focus = false;
  const publish = vi.fn<(state: CommunityUnread | undefined) => void>();
  cleanups.push(
    observeCommunityUnread(fake.session, viewer, one, publish, {
      allows: (target) =>
        !focus ||
        (target.kind === "conversation" && target.channelId === "solo"),
      subscribe: gate.subscribe,
    }),
  );
  const published = () => publish.mock.lastCall?.[0];
  fake.join("team", "solo");
  expect(published()).toEqual({ unread: true, attention: 1 });
  focus = true;
  gate.emit();
  expect(published()).toEqual({ unread: false, attention: 0 });
  // A thread reply in an allowed chat still counts.
  state = {
    ...relayState(relayTotals({ channel: 1, thread: 2, mention: 1 })),
    rows: rows(
      team,
      row("thread", "reply", "solo"),
      row("thread", "other", "team"),
    ),
  };
  changes.emit();
  expect(published()).toEqual({ unread: true, attention: 1 });
  focus = false;
  gate.emit();
  expect(published()).toEqual({ unread: true, attention: 3 });
});

it("a gate keeps hidden DMs and their threads out of relay badges", () => {
  const fake = fakeSession();
  fake.join("team");
  fake.channelType("dm", "dm");
  const visibility = signal();
  const changes = signal();
  let hidden: string[] = [];
  const rows = new Map<string, ActivityRow>([
    ["dm", { kind: "dm", channelId: "dm", unread: true } as ActivityRow],
    ["reply", { kind: "thread", channelId: "dm", unread: true } as ActivityRow],
  ]);
  let state = { ...relayState(relayTotals()), rows };
  Object.assign(fake.session, {
    channelLifecycle: {
      snapshot: () => ({ hidden }),
      subscribe: visibility.subscribe,
    },
    relayActivity: {
      mode: "on",
      snapshot: () => state,
      subscribe: changes.subscribe,
    },
  });
  const published = observe(fake, (id) => id !== "team");
  // Before visibility loads, the relay already excludes hidden rows.
  expect.soft(published()).toEqual({ unread: false, attention: 0 });
  // Positive totals can belong to other conversations outside this page.
  state = { ...relayState(relayTotals({ dm: 1, thread: 1 })), rows };
  changes.emit();
  expect(published()).toEqual({ unread: true, attention: 2 });
  hidden = ["dm"];
  visibility.emit();
  expect.soft(published()).toEqual({ unread: false, attention: 0 });
  hidden = [];
  visibility.emit();
  expect(published()).toEqual({ unread: true, attention: 2 });
});

it("a session in shadow mode keeps publishing the NIP-RS badge", () => {
  const fake = fakeSession();
  const changes = signal();
  const state = relayState(relayTotals({ dm: 5 }));
  Object.assign(fake.session, {
    relayActivity: {
      mode: "shadow",
      snapshot: () => state,
      subscribe: changes.subscribe,
    },
  });
  const published = observe(fake);
  fake.join("a");
  fake.set("a", { observedCount: 0, attentionCount: 0 });
  expect(published()).toEqual({ unread: false, attention: 0 });
  fake.set("a", { observedCount: 2, attentionCount: 1 });
  expect(published()).toEqual({ unread: true, attention: 1 });
});

it("counts manual unread on unmuted DM and Solo chats as attention, but not muted or stream channels", () => {
  const fake = fakeSession();
  const state = observe(fake);
  fake.join("stream");
  fake.channelType("dm", "dm");
  fake.channelType("solo", "solo");
  expect(state()).toEqual({ unread: false, attention: 0 });

  fake.set("dm", { observedCount: 0, attentionCount: 0, manual: "remote" });
  expect(state()).toEqual({ unread: true, attention: 1 });

  fake.set("solo", {
    observedCount: 0,
    attentionCount: 0,
    manual: "local-only",
  });
  expect(state()).toEqual({ unread: true, attention: 2 });

  fake.set("stream", { observedCount: 0, attentionCount: 0, manual: "remote" });
  expect(state()).toEqual({ unread: true, attention: 2 });

  fake.set("dm", { observedCount: 2, attentionCount: 2, manual: "remote" });
  expect(state()).toEqual({ unread: true, attention: 3 });

  fake.set("dm", { observedCount: 0, attentionCount: 0, manual: "remote" });
  fake.preferences({ status: "ready", data: { muted: ["dm", "solo"] } });
  expect(state()).toEqual({ unread: true, attention: 0 });

  fake.preferences({ status: "ready", data: { muted: ["dm"] } });
  expect(state()).toEqual({ unread: true, attention: 1 });

  fake.membership({ id: "solo", members: [viewer], channelType: "stream" });
  expect(state()).toEqual({ unread: true, attention: 0 });
});

// Each tag counts once, as the NIP-RS badge counts it: under its own unread
// DM, solo chat or thread, or by itself when no such row counts it.
it.each<{
  tag: string;
  focus: boolean;
  /** Whether this session holds the tag's message. */
  held?: boolean;
  row: Partial<ActivityRow> & Pick<ActivityRow, "kind">;
  /** An unread row left in the list that the relay no longer counts. */
  old?: Pick<ActivityRow, "kind" | "id">;
  attention: number;
}>([
  { tag: "a DM", focus: false, row: { kind: "dm" }, attention: 1 },
  { tag: "a solo chat", focus: false, row: { kind: "solo" }, attention: 1 },
  {
    tag: "a thread reply",
    focus: false,
    row: { kind: "thread", rootId: "root" },
    attention: 1,
  },
  {
    tag: "a thread reply, beside an old thread,",
    focus: false,
    row: { kind: "thread", rootId: "root" },
    old: { kind: "thread", id: "old" },
    attention: 1,
  },
  { tag: "a channel", focus: true, row: { kind: "channel" }, attention: 1 },
  {
    tag: "a channel that was a solo chat",
    focus: true,
    row: { kind: "channel" },
    old: { kind: "solo", id: "here" },
    attention: 1,
  },
  {
    tag: "a muted channel",
    focus: true,
    row: { kind: "channel", unread: false, muted: true },
    attention: 1,
  },
  {
    tag: "a blocked channel",
    focus: true,
    row: { kind: "channel", channelId: "blocked" },
    attention: 0,
  },
  {
    tag: "a thread read up to an earlier message",
    focus: false,
    row: { kind: "thread", rootId: "root", unread: false },
    attention: 1,
  },
  {
    tag: "a muted channel, its message not held,",
    focus: false,
    held: false,
    row: { kind: "channel", unread: false, muted: true },
    attention: 1,
  },
])(
  "on /buzz/v1, a tag in $tag counts $attention (focus: $focus)",
  ({ focus, held = true, row, old, attention }) => {
    const fake = fakeSession();
    const channelId = row.channelId ?? "here";
    const { rootId, kind, unread = true } = row;
    const id = rootId ?? channelId;
    const state: ActivityState = {
      ...relayState(relayTotals({ [kind]: Number(unread), mention: 1 })),
      rows: new Map(
        [
          { ...row, id, unread },
          ...(old ? [{ ...old, unread: true }] : []),
        ].map((row) => [
          `${row.kind}:${row.id}`,
          { ...row, channelId } as ActivityRow,
        ]),
      ),
      mentions: ["tag"],
    };
    Object.assign(fake.session, {
      relayActivity: {
        mode: "on",
        snapshot: () => state,
        subscribe: signal().subscribe,
        messageScope: () => (held ? { channelId, rootId } : undefined),
        eventsRevision: () => 0,
      },
    });
    const published = observe(fake, (id) => !focus || id !== "blocked");
    fake.join("here", "blocked");
    expect(published()).toEqual({ unread: attention > 0, attention });
  },
);

it("on /buzz/v1, a tag is placed when its message arrives, DM tags only when hidden DMs explain the relay's total, and tags past 99 by id", () => {
  const fake = fakeSession();
  const changes = signal();
  const visibility = signal();
  let hidden: string[] = [];
  let revision = 0;
  const scopes = new Map<string, ActivityTarget>();
  const dm = { kind: "dm", id: "dm", channelId: "dm", unread: true };
  let state: ActivityState = {
    ...relayState(relayTotals({ dm: 1, mention: 1 })),
    rows: new Map([["dm:dm", dm as ActivityRow]]),
    mentions: ["tag0"],
  };
  Object.assign(fake.session, {
    channelLifecycle: {
      snapshot: () => ({ hidden }),
      subscribe: visibility.subscribe,
    },
    relayActivity: {
      mode: "on",
      snapshot: () => state,
      subscribe: changes.subscribe,
      messageScope: (id: string) => scopes.get(id),
      eventsRevision: () => revision,
    },
  });
  const published = observe(fake, () => true);
  fake.channelType("dm", "dm");
  expect(published()).toEqual({ unread: true, attention: 2 });

  scopes.set("tag0", { channelId: "dm" });
  revision++;
  fake.set("dm", {});
  expect(published()).toEqual({ unread: true, attention: 1 });

  // The relay leaves one tag out of its total. That could be the DM's, hidden on
  // another device, until this session can tell which one it is.
  state = { ...state, mentions: ["tag0", "tag1"] };
  changes.emit();
  expect(published()).toEqual({ unread: true, attention: 2 });
  scopes.set("tag1", { channelId: "away" });
  hidden = ["away"];
  visibility.emit();
  expect(published()).toEqual({ unread: true, attention: 1 });

  // The relay's total stops at 99: 99 tags in one thread, 3 in its channel.
  fake.channelType("team", "stream");
  const thread = { kind: "thread", id: "root", channelId: "team" };
  const mentions = Array.from({ length: 102 }, (_, i) => `tag${i}`);
  mentions.forEach((id, i) => {
    scopes.set(id, { channelId: "team", ...(i < 99 && { rootId: "root" }) });
  });
  state = {
    ...state,
    totals: relayTotals({ thread: 1, mention: 99 }),
    rows: new Map([
      ["thread:root", { ...thread, unread: true } as ActivityRow],
    ]),
    mentions,
  };
  changes.emit();
  expect(published()).toEqual({ unread: true, attention: 4 });
});
