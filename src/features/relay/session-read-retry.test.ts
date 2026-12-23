import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import { ReadError } from "./errors";
import { keypair, profile } from "./testing";
import type { ReadFilter, RelayEvent } from "./events";
import type { LiveCallbacks } from "./live";

const owners: ReturnType<typeof createRelaySession>[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function setup(
  options?: Parameters<typeof createRelaySession>[1],
  mentionReaderGroups = false,
) {
  const viewer = keypair(),
    relay = keypair();
  const query = vi.fn(
    async (_filters: readonly ReadFilter[], _signal?: AbortSignal) =>
      [] as RelayEvent[],
  );
  let live: LiveCallbacks | undefined;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      ...(mentionReaderGroups
        ? { groups: true as const, mentionReaderGroups: true as const }
        : {}),
      query,
      media: () => undefined,
      subscribe: (callbacks) => {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    options,
  );
  owners.push(owner);
  const filter = [{ kinds: [0], authors: [viewer.pubkey], limit: 1 }];
  /** Connects and completes the first reconnect refresh. */
  const establish = async () => {
    live?.state({ status: "connected", routes: [] });
    live?.established?.(undefined);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { owner, query, viewer, filter, establish, live: () => live };
}

it("retries a finite public read without changing transport edge classification", async () => {
  const h = setup();
  h.query.mockRejectedValueOnce(new ReadError("unavailable", "edge", 403));
  const pending = h.owner.session.read(h.filter);
  await vi.advanceTimersByTimeAsync(749);
  expect(h.query).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toEqual([]);
  expect(h.query).toHaveBeenCalledTimes(2);
});

it("retains observed data and coalesces refreshes during finite recovery", async () => {
  const h = setup();
  const row = profile(h.viewer, { name: "Kept" });
  h.query.mockResolvedValueOnce([row]);
  const view = h.owner.session.observe(h.filter);
  await view.refresh();
  h.query.mockRejectedValueOnce(new TypeError("offline"));
  const pending = view.refresh();
  await vi.advanceTimersByTimeAsync(0);
  await view.refresh();
  expect(h.query).toHaveBeenCalledTimes(2);
  expect(view.snapshot().status).toBe("loading");
  expect(view.snapshot().events.map((event) => event.id)).toContain(row.id);
  await vi.advanceTimersByTimeAsync(750);
  await pending;
  expect(view.snapshot().status).toBe("ready");
  expect(h.query).toHaveBeenCalledTimes(3);
  view.dispose();
});

it("leaves roster errors transient for their existing recovery owner", async () => {
  const h = setup();
  h.query.mockRejectedValue(new ReadError("unavailable", "offline", 503));
  h.owner.session.channels.refreshList?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.owner.session.live.snapshot().roster).toMatchObject({
    state: "error",
    transient: true,
  });
  expect(h.query).toHaveBeenCalledOnce();
});

/** The full roster scan: every roster naming the viewer, not a system or exact pass. */
const fullRoster = (filters: readonly ReadFilter[]) =>
  !!filters[0]?.kinds?.includes(39002) &&
  !!filters[0]["#p"] &&
  !filters[0]["#t"] &&
  !filters[0]["#d"];
it("lets a slow full roster page finish instead of retrying it forever", async () => {
  const h = setup();
  let respond!: (events: RelayEvent[]) => void;
  h.query.mockImplementation(async (filters) =>
    fullRoster(filters)
      ? new Promise<RelayEvent[]>((resolve) => {
          respond = resolve;
        })
      : [],
  );
  h.owner.session.channels.refreshList?.();
  // Past the ordinary ten-second read deadline: a large roster page is still
  // downloading, not stalled.
  await vi.advanceTimersByTimeAsync(15_000);
  expect(h.owner.session.live.snapshot().roster.state).not.toBe("error");
  respond([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.owner.session.live.snapshot().roster.state).toBe("verified");
  expect(
    h.query.mock.calls.filter(([filters]) => fullRoster(filters)),
  ).toHaveLength(1);
});

it("still bounds a stalled full roster page", async () => {
  const h = setup();
  h.query.mockImplementation(async (filters, signal) =>
    fullRoster(filters)
      ? new Promise<RelayEvent[]>((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        )
      : [],
  );
  h.owner.session.channels.refreshList?.();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(h.owner.session.live.snapshot().roster.state).not.toBe("error");
  await vi.advanceTimersByTimeAsync(1);
  expect(h.owner.session.live.snapshot().roster).toMatchObject({
    state: "error",
    transient: true,
  });
});

it.each(["caller", "clearCache", "dispose"] as const)(
  "%s cancels a finite public read's backoff",
  async (action) => {
    const h = setup();
    const caller = new AbortController();
    h.query.mockRejectedValue(new TypeError("offline"));
    const pending = h.owner.session.read(h.filter, { signal: caller.signal });
    const rejected = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    await vi.advanceTimersByTimeAsync(0);
    const before = h.query.mock.calls.filter(([filters]) =>
      filters[0]?.kinds?.includes(0),
    ).length;
    if (action === "caller") caller.abort();
    else if (action === "clearCache") await h.owner.clearCache();
    else h.owner.dispose();
    await rejected;
    await vi.advanceTimersByTimeAsync(7000);
    expect(
      h.query.mock.calls.filter(([filters]) => filters[0]?.kinds?.includes(0)),
    ).toHaveLength(before);
  },
);

it("surfaces a cached-only inbox failure without retrying it", async () => {
  const h = setup({ cachedOnly: true });
  await h.owner.session.inboxFeed.ensure();
  expect(h.owner.session.inboxFeed.snapshot().status).toBe("error");
  expect(vi.getTimerCount()).toBe(0);
  expect(h.query).not.toHaveBeenCalled();
});

it("recovers Activity feeds only on demand, one read per recovery tick", async () => {
  const h = setup();
  const reads = (kind: number) =>
    h.query.mock.calls.filter(([filters]) =>
      filters.some((filter) => filter["#p"] && filter.kinds?.includes(kind)),
    ).length;
  // Session recovery owns reads that start after the first reconnect refresh.
  await h.establish();
  // Nobody asked for Activity: a credential change reads neither feed.
  h.owner.session.recovery?.retryAll();
  await vi.advanceTimersByTimeAsync(5_000);
  expect([reads(40002), reads(7)]).toEqual([0, 0]);
  h.query.mockRejectedValue(new ReadError("unavailable", "offline", 503));
  void h.owner.session.inboxFeed.refresh();
  await vi.advanceTimersByTimeAsync(5_250);
  expect(reads(40002)).toBe(4);
  expect(h.owner.session.inboxFeed.snapshot()).toMatchObject({
    status: "error",
    transient: true,
  });
  // Each tick reads once; recovery's own backoff spaces them.
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reads(40002)).toBe(5);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(reads(40002)).toBe(5);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads(40002)).toBe(6);
  expect(reads(7)).toBe(0);
});

it("retries a transient inbox read through the session", async () => {
  const h = setup();
  h.query.mockRejectedValueOnce(new TypeError("offline"));
  const pending = h.owner.session.inboxFeed.ensure();
  await vi.advanceTimersByTimeAsync(750);
  await pending;
  expect(h.owner.session.inboxFeed.snapshot().status).toBe("ready");
});

const activityReads = (
  query: ReturnType<typeof setup>["query"],
  kind: number,
) =>
  query.mock.calls.filter(([filters]) =>
    filters.some((filter) => filter["#p"] && filter.kinds?.includes(kind)),
  ).length;
const signIn = () =>
  new ReadError("denied", "Federated sign-in is required", 403);

it.each([
  ["feed", 40002],
  ["reactions", 7],
] as const)(
  "rereads a refused %s read when credentials change",
  async (name, kind) => {
    const h = setup();
    const source =
      name === "feed"
        ? h.owner.session.inboxFeed
        : h.owner.session.inboxFeed.reactions;
    // Settle the roster first, so a credential change has only this to read.
    h.owner.session.channels.refreshList?.();
    await vi.advanceTimersByTimeAsync(0);
    let denied = true;
    h.query.mockImplementation(async (filters) => {
      if (denied && filters.some((filter) => filter.kinds?.includes(kind)))
        throw signIn();
      return [];
    });
    await source.refresh();
    expect(source.snapshot().status).toBe("error");
    denied = false;
    h.owner.session.recovery?.retryAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(source.snapshot().status).toBe("ready");
  },
);

it.each([
  ["feed", 40002],
  ["reactions", 7],
] as const)(
  "rereads a %s read refused while credentials changed",
  async (name, kind) => {
    const h = setup();
    const source =
      name === "feed"
        ? h.owner.session.inboxFeed
        : h.owner.session.inboxFeed.reactions;
    let release!: () => void;
    let held = true;
    h.query.mockImplementation(async (filters) => {
      if (held && filters.some((filter) => filter.kinds?.includes(kind))) {
        held = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw signIn();
      }
      return [];
    });
    const pending = source.refresh();
    await vi.advanceTimersByTimeAsync(0);
    h.owner.session.recovery?.retryAll();
    release();
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(source.snapshot().status).toBe("ready");
    expect(activityReads(h.query, kind)).toBe(2);
  },
);

it("reads group mentions once in recovery's background retry, and leaves their failure on Retry", async () => {
  const h = setup(undefined, true);
  const feed = h.owner.session.inboxFeed;
  h.owner.session.channels.refreshList?.();
  await vi.advanceTimersByTimeAsync(0);
  let failure: () => Error = signIn;
  let asked = 0;
  h.query.mockImplementation(async (filters) => {
    if (!filters[0]?.["#t"]?.includes("buzz:mentions-groups")) return [];
    asked++;
    throw failure();
  });
  await feed.refresh();
  expect(feed.snapshot().status).toBe("error");
  expect(asked).toBe(1);
  // Recovery owns the backoff, so its reads aren't retried on their own, as
  // the direct mentions read isn't.
  failure = unavailable;
  h.owner.session.recovery?.retryAll();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(asked).toBe(2);
  // Only the first read's failure is recovery's; this one waits for Retry.
  expect(feed.snapshot()).toMatchObject({
    status: "error",
    transient: undefined,
  });
});

const unavailable = () => new ReadError("unavailable", "offline", 503);
/** Which Activity feed a query is the initial read of: 0 feed, 1 reactions. */
const initialRead = (filters: readonly ReadFilter[]) =>
  !filters[0]?.["#p"]
    ? -1
    : filters[0].kinds?.includes(7)
      ? 1
      : filters[0].kinds?.includes(40002)
        ? 0
        : -1;

it.each(["first", "second"])(
  "recovers both feeds when startup reads fail after the %s connection is established",
  async (connection) => {
    const h = setup();
    const { inboxFeed: feed } = h.owner.session;
    if (connection === "second") {
      await h.establish();
      h.live()?.state({ status: "retrying", routes: [] });
    }
    let down = true;
    const attempts = [0, 0];
    const held: (() => void)[] = [];
    h.query.mockImplementation(async (filters) => {
      const index = initialRead(filters);
      if (index < 0 || !down) return [];
      attempts[index] = (attempts[index] ?? 0) + 1;
      // The last finite attempt is still running when replay finishes.
      if (attempts[index] === 4) {
        await new Promise<void>((resolve) => held.push(resolve));
        throw unavailable();
      }
      throw unavailable();
    });
    void feed.refresh();
    void feed.reactions.refresh();
    for (let i = 0; i < 100 && held.length < 2; i++)
      await vi.advanceTimersByTimeAsync(100);
    expect(held).toHaveLength(2);
    // The reconnect refresh joins the reads still running.
    await h.establish();
    down = false;
    for (const release of held) release();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(feed.snapshot().status).toBe("ready");
    expect(feed.reactions.snapshot().status).toBe("ready");
  },
);

it("recovers reactions when the pass queued by establishment fails", async () => {
  const h = setup();
  const { reactions } = h.owner.session.inboxFeed;
  // A dropped connection: the next replay has not finished.
  await h.establish();
  h.live()?.state({ status: "retrying", routes: [] });
  let down = true;
  let reads = 0;
  let release!: () => void;
  h.query.mockImplementation(async (filters) => {
    if (initialRead(filters) !== 1) return [];
    reads++;
    // The startup read succeeds after establishment queues another pass.
    if (reads === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    else if (down) throw unavailable();
    return [];
  });
  void reactions.refresh();
  await vi.advanceTimersByTimeAsync(0);
  await h.establish();
  release();
  await vi.advanceTimersByTimeAsync(5_250);
  expect(reactions.snapshot()).toMatchObject({
    status: "error",
    transient: true,
  });
  down = false;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reactions.snapshot().status).toBe("ready");
});
