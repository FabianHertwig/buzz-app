import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadFilter, RelayEvent } from "./events";
import {
  createReminders,
  isReminderDeletion,
  parseNotBefore,
  parseReminder,
  type ReminderDeletionIntent,
  type ReminderIntent,
} from "./reminders";

const event = (tags: string[][]): RelayEvent =>
  ({
    id: "e1",
    pubkey: "p",
    kind: 30300,
    created_at: 5,
    tags,
    content: "",
    sig: "",
  }) as unknown as RelayEvent;
const tagged = event([
  ["d", "abc"],
  ["not_before", "100"],
]);
const target = {
  eventId: "m",
  channelId: "c",
  preview: "hi",
  authorPubkey: "a",
};

describe("NIP-ER reminder parsing", () => {
  it("accepts target and note-only reminders in every status", () => {
    expect(parseReminder(tagged, { target, status: "pending" })).toEqual({
      id: "abc",
      eventId: "e1",
      createdAt: 5,
      status: "pending",
      notBefore: 100,
      target,
    });
    expect(
      parseReminder(tagged, { note: "call", status: "pending" })?.note,
    ).toBe("call");
    for (const status of ["done", "cancelled"] as const)
      expect(parseReminder(tagged, { target, status })?.status).toBe(status);
    expect(
      parseReminder(tagged, { target, status: "pending", extra: 1 }),
    ).toBeDefined();
    // Label ids mirror the native rule: 1-64 of `a-z`, `0-9` and `-`.
    for (const label of [
      "reply",
      "0b8e2a3c-1d4f-4a5b-8c6d-7e8f9a0b1c2d",
      "a".repeat(64),
    ])
      expect(
        parseReminder(tagged, { target, status: "pending", label })?.label,
      ).toBe(label);
  });

  it("rejects a due time it can't read rather than treat the item as undated", () => {
    const content = { target, status: "pending" };
    const due = (...values: string[]) =>
      event([["d", "abc"], ...values.map((value) => ["not_before", value])]);
    expect(parseReminder(due(), content)).toBeDefined();
    expect(parseReminder(due(), content)).not.toHaveProperty("notBefore");
    for (const raw of ["", "soon", "-1", "01", "1.5", "9".repeat(17)])
      expect(parseReminder(due(raw), content)).toBeUndefined();
    expect(parseReminder(due("100", "100"), content)).toBeUndefined();
    expect(parseReminder(due("100", "200"), content)).toBeUndefined();
  });

  it("fails closed on off-shape plaintext", () => {
    for (const content of [
      null,
      "text",
      [],
      { target, status: "snoozed" },
      { status: "pending" },
      { note: "", status: "pending" },
      { note: 3, status: "pending" },
      { target: { ...target, eventId: 1 }, status: "pending" },
      { target: { id: "x", a: "y", relays: [] }, status: "pending" },
      ...[
        "",
        "a".repeat(65),
        "Reply",
        "0B8E2A3C-1D4F-4A5B-8C6D-7E8F9A0B1C2D",
        "café",
        null,
        1,
      ].map((label) => ({ target, status: "pending", label })),
    ])
      expect(parseReminder(tagged, content)).toBeUndefined();
    expect(
      parseReminder(event([]), { target, status: "pending" }),
    ).toBeUndefined();
  });

  it("mirrors the relay's not_before validator", () => {
    expect(parseNotBefore("1700000000")).toBe(1_700_000_000);
    expect(parseNotBefore("0")).toBe(0);
    for (const raw of [
      "01",
      "1e9",
      "-1",
      "1.5",
      "",
      undefined,
      "9007199254740992",
    ])
      expect(parseNotBefore(raw)).toBeUndefined();
  });
});

const viewer = "v";
const wire = (
  id: string,
  createdAt: number,
  status: string,
  d = "r1",
  label?: string,
  notBefore?: number,
): RelayEvent =>
  ({
    id,
    pubkey: viewer,
    kind: 30300,
    created_at: createdAt,
    tags: [
      ["d", d],
      ...(notBefore !== undefined ? [["not_before", String(notBefore)]] : []),
    ],
    content: JSON.stringify({ target, status, label }),
    sig: "",
  }) as unknown as RelayEvent;

function harness(history: RelayEvent[] = []) {
  const signed: ReminderIntent[] = [];
  let fail = false;
  let query = () => Promise.resolve(history);
  const model = createReminders({
    viewer,
    signal: new AbortController().signal,
    host: {
      decode: async (events) =>
        events.map((e) => ({ eventId: e.id, content: JSON.parse(e.content) })),
      sign: async (intent) => {
        signed.push(intent);
        return {
          ...wire(
            `e${signed.length}`,
            intent.createdAt,
            intent.content.status,
            intent.d,
            intent.content.label,
            intent.notBefore,
          ),
          content: JSON.stringify(intent.content),
        };
      },
    },
    query: () => query(),
    publish: async () => {
      await Promise.resolve();
      if (fail) {
        fail = false;
        throw new Error("rejected");
      }
    },
  });
  return {
    model,
    signed,
    failNextPublish() {
      fail = true;
    },
    setHistory(events: RelayEvent[]) {
      query = () => Promise.resolve(events);
    },
    head: () =>
      model.capability.snapshot().reminders.find((r) => r.id === "r1"),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Answers the store's catch-up read of deletions with none, so a test of
 * how it reads saved items counts only those reads. */
const savedOnly =
  (
    query: (
      filters: ReadFilter[],
      signal: AbortSignal,
    ) => Promise<RelayEvent[]>,
  ) =>
  (filters: ReadFilter[], signal: AbortSignal) =>
    filters[0]?.kinds?.includes(5)
      ? Promise.resolve([])
      : query(filters, signal);

describe("reminder writes and reconciliation", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps the relay's winner whichever order versions arrive in", async () => {
    for (const order of [
      ["ffff", "0000"],
      ["0000", "ffff"],
    ]) {
      const { model, head } = harness();
      for (const id of order)
        model.receive([wire(id, 100, id === "0000" ? "pending" : "done")]);
      await settle();
      expect(head()).toMatchObject({ eventId: "0000", status: "pending" });
      model.receive([wire("aaaa", 99, "cancelled")]);
      await settle();
      expect(head()?.eventId).toBe("0000");
    }
  });

  it("adopts the relay's equal-time winner on refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 50_000 });
    const h = harness([wire("e0", 40, "pending")]);
    await h.model.capability.refresh();
    await h.model.capability.complete("r1");
    expect(h.head()).toMatchObject({ eventId: "e1", createdAt: 50 });
    h.setHistory([wire("0000", 50, "pending")]);
    await h.model.capability.refresh();
    expect(h.head()).toMatchObject({ eventId: "0000", status: "pending" });
  });

  it("runs overlapping Done and Snooze one after the other, keeping the label", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const h = harness([wire("e0", 90, "pending", "r1", "bookmark")]);
    await h.model.capability.refresh();
    await Promise.all([
      h.model.capability.complete("r1"),
      h.model.capability.snooze("r1", 500),
    ]);
    expect(
      h.signed.map((i) => [i.createdAt, i.content.status, i.content.label]),
    ).toEqual([
      [100, "done", "bookmark"],
      [101, "pending", "bookmark"],
    ]);
    expect(h.head()).toMatchObject({
      createdAt: 101,
      status: "pending",
      label: "bookmark",
    });
  });

  it("saves undated labeled items and keeps the due time across relabels", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const h = harness();
    await h.model.capability.refresh();
    await h.model.capability.create(target, undefined, undefined, "bookmark");
    const [created] = h.signed;
    expect(created).toMatchObject({
      content: { target, status: "pending", label: "bookmark" },
    });
    expect(created).not.toHaveProperty("notBefore");
    const id = created?.d ?? "";
    await h.model.capability.snooze(id, 500);
    await h.model.capability.relabel(id, "reply");
    await h.model.capability.relabel(id, undefined);
    await h.model.capability.snooze(id, undefined);
    expect(
      h.signed.slice(1).map((i) => [i.notBefore, i.content.label]),
    ).toEqual([
      [500, "bookmark"],
      [500, "reply"],
      [500, undefined],
      [undefined, undefined],
    ]);
  });

  it("applies a suggestion in one write, and only its label once the user has changed the item", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const h = harness();
    await h.model.capability.refresh();
    const revisionOf = (id: string) =>
      h.model.capability.snapshot().reminders.find((r) => r.id === id)
        ?.eventId ?? "";
    const id = await h.model.capability.create(target);
    const asked = revisionOf(id);
    await h.model.capability.suggest(id, asked, {
      label: "reply",
      notBefore: 700,
    });
    expect(h.signed[1]).toMatchObject({
      d: id,
      notBefore: 700,
      content: { status: "pending", label: "reply" },
    });
    // A second answer for the same save changes nothing.
    await h.model.capability.suggest(id, asked, { label: "bookmark" });
    expect(h.signed).toHaveLength(2);
    // One that arrives after the user's edit files the label but keeps the
    // edit's due time: one set, and one taken away.
    const snoozed = await h.model.capability.create(target);
    const asked1 = revisionOf(snoozed);
    await h.model.capability.snooze(snoozed, 900);
    await h.model.capability.suggest(snoozed, asked1, {
      label: "reply",
      notBefore: 1,
    });
    expect(h.signed[4]).toMatchObject({
      d: snoozed,
      notBefore: 900,
      content: { label: "reply" },
    });
    const cleared = await h.model.capability.create(target, 900);
    const before = revisionOf(cleared);
    await h.model.capability.snooze(cleared, undefined);
    await h.model.capability.suggest(cleared, before, {
      label: "bookmark",
      notBefore: 1,
    });
    expect(h.signed[7]).toMatchObject({
      d: cleared,
      content: { label: "bookmark" },
    });
    expect(h.signed[7]?.notBefore).toBeUndefined();
    // Nor after another device's edit that only the relay has seen yet.
    const elsewhere = await h.model.capability.create(target);
    const asked2 = revisionOf(elsewhere);
    h.setHistory([wire("other", 100_500, "cancelled", elsewhere)]);
    await h.model.capability.suggest(elsewhere, asked2, { label: "reply" });
    expect(h.signed).toHaveLength(9);
    expect(revisionOf(elsewhere)).toBe("other");
    h.setHistory([]);
    // A dated save keeps its own due time.
    const dated = await h.model.capability.create(target, 900);
    await h.model.capability.suggest(dated, revisionOf(dated), {
      label: "bookmark",
      notBefore: 1,
    });
    expect(h.signed[10]).toMatchObject({
      notBefore: 900,
      content: { label: "bookmark" },
    });
  });

  it("never applies a suggestion to a closed or labeled item, even at the revision it names", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const h = harness();
    await h.model.capability.refresh();
    const revisionOf = (id: string) =>
      h.model.capability.snapshot().reminders.find((r) => r.id === id)
        ?.eventId ?? "";
    // Done or dismissed elsewhere while the save was in flight: the caller
    // reads the newer head, so the revision matches.
    const done = await h.model.capability.create(target);
    await h.model.capability.complete(done);
    const dismissed = await h.model.capability.create(target);
    await h.model.capability.cancel(dismissed);
    // Filed by hand before the answer arrived.
    const labeled = await h.model.capability.create(target);
    await h.model.capability.relabel(labeled, "keep");
    const written = h.signed.length;
    for (const id of [done, dismissed, labeled])
      await h.model.capability.suggest(id, revisionOf(id), {
        label: "to-do",
        notBefore: 700,
      });
    expect(h.signed).toHaveLength(written);
    expect(
      [done, dismissed, labeled].map((id) => {
        const item = h.model.capability
          .snapshot()
          .reminders.find((r) => r.id === id);
        return [item?.status, item?.label];
      }),
    ).toEqual([
      ["done", undefined],
      ["cancelled", undefined],
      ["pending", "keep"],
    ]);
  });

  it("edits an item's due time and note in one write, reopening a closed one and keeping its label", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const h = harness([wire("e0", 90, "done", "r1", "reply")]);
    await h.model.capability.refresh();
    await h.model.capability.edit("r1", {
      notBefore: 500,
      note: "  Call back\nafter lunch ",
    });
    await h.model.capability.edit("r1", { notBefore: undefined, note: " " });
    expect(h.signed).toEqual([
      {
        d: "r1",
        createdAt: 100,
        notBefore: 500,
        content: {
          target,
          note: "Call back\nafter lunch",
          status: "pending",
          label: "reply",
        },
      },
      {
        d: "r1",
        createdAt: 101,
        content: { target, status: "pending", label: "reply" },
      },
    ]);
  });

  it("keeps a note on an item without a message", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const h = harness();
    await h.model.capability.refresh();
    const id = await h.model.capability.create(undefined, 400, "Buy milk");
    await expect(
      h.model.capability.edit(id, { notBefore: undefined, note: "" }),
    ).rejects.toThrow("needs a message or a note");
    await h.model.capability.edit(id, {
      notBefore: undefined,
      note: "Buy oat milk",
    });
    expect(h.signed).toHaveLength(2);
    expect(
      h.model.capability.snapshot().reminders.find((r) => r.id === id),
    ).toMatchObject({ note: "Buy oat milk", status: "pending" });
    expect(
      h.model.capability.snapshot().reminders.find((r) => r.id === id),
    ).not.toHaveProperty("notBefore");
  });

  it("restores a dismissed item as undated and pending", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const h = harness([wire("e0", 90, "cancelled", "r1", "reply")]);
    await h.model.capability.refresh();
    await h.model.capability.restore("r1");
    expect(h.signed).toEqual([
      expect.objectContaining({
        d: "r1",
        content: { target, status: "pending", label: "reply" },
      }),
    ]);
    expect(h.signed[0]).not.toHaveProperty("expiration");
    expect(h.head()).toMatchObject({ status: "pending", label: "reply" });
  });

  it("recovers after a failed write", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const h = harness([wire("e0", 90, "pending")]);
    await h.model.capability.refresh();
    h.failNextPublish();
    const failed = h.model.capability.complete("r1");
    const after = h.model.capability.snooze("r1", 500);
    await expect(failed).rejects.toThrow("rejected");
    await after;
    expect(h.head()).toMatchObject({ createdAt: 100, status: "pending" });
  });
});

it("does not mark a disposed session ready from a late empty history reply", async () => {
  const controller = new AbortController();
  let answer: (events: RelayEvent[]) => void = () => {};
  const model = createReminders({
    viewer,
    signal: controller.signal,
    host: {
      decode: async () => [],
      sign: async () => wire("e", 1, "pending", "d"),
    },
    query: () => new Promise((resolve) => (answer = resolve)),
    publish: async () => {},
  });
  const read = model.recover();
  controller.abort();
  answer([]);
  await read;
  expect(model.capability.snapshot().status).toBe("loading");
});

it("does not mark a session ready when it is disposed while an empty reply is accepted", async () => {
  const controller = new AbortController();
  let answer: (events: RelayEvent[]) => void = () => {};
  const model = createReminders({
    viewer,
    signal: controller.signal,
    host: {
      decode: async () => [],
      sign: async () => wire("e", 1, "pending", "d"),
    },
    query: () => new Promise((resolve) => (answer = resolve)),
    publish: async () => {},
  });
  const read = model.recover();
  answer([]);
  // Lands after the reply passes the first abort check, before readiness.
  queueMicrotask(() => controller.abort());
  await read;
  expect(model.capability.snapshot().status).toBe("loading");
});

describe("reminder history paging", () => {
  // Distinct coordinates, newest first, as the relay returns heads.
  const heads = (prefix: string, count: number, newest: number) =>
    Array.from({ length: count }, (_, i) =>
      wire(
        `${prefix}${String(i).padStart(3, "0")}`,
        newest - i,
        "done",
        `${prefix}${i}`,
      ),
    );
  function walker(
    serve: (filter: ReadFilter) => RelayEvent[] | Promise<RelayEvent[]>,
  ) {
    const filters: ReadFilter[] = [];
    const statuses: string[] = [];
    const decoded: string[] = [];
    const model = createReminders({
      viewer,
      signal: new AbortController().signal,
      host: {
        decode: async (events) => {
          decoded.push(...events.map((e) => e.id));
          return events.map((e) => ({
            eventId: e.id,
            content: JSON.parse(e.content),
          }));
        },
        sign: async () => wire("e", 1, "pending", "d"),
      },
      query: savedOnly(async ([filter]) => {
        if (!filter) return [];
        filters.push(filter);
        return serve(filter);
      }),
      publish: async () => {},
    });
    model.capability.subscribe(() =>
      statuses.push(model.capability.snapshot().status),
    );
    return {
      model,
      filters,
      statuses,
      decoded,
      snapshot: model.capability.snapshot,
    };
  }
  // Scripted replies in order, whatever the filter asks.
  const paged = (...replies: (RelayEvent[] | Promise<RelayEvent[]>)[]) =>
    walker(() => replies.shift() ?? []);
  // A relay holding `all`: serves pages in its query order by cursor and limit.
  const served = (events: RelayEvent[]) => {
    const all = [...events].sort(
      (a, b) =>
        b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return walker((filter) =>
      all
        .filter(
          (e) =>
            filter.until === undefined ||
            e.created_at < filter.until ||
            (e.created_at === filter.until && e.id > (filter.before_id ?? "")),
        )
        .slice(0, filter.limit),
    );
  };
  function deferred() {
    let resolve: (events: RelayEvent[]) => void = () => {};
    let reject: (error: Error) => void = () => {};
    const promise = new Promise<RelayEvent[]>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("reads one page when the list fits in a page, even exactly", async () => {
    const h = paged(heads("a", 200, 1_000));
    await h.model.recover();
    expect(h.filters).toEqual([
      { kinds: [30300], authors: [viewer], limit: 201 },
    ]);
    expect(h.snapshot()).toMatchObject({ status: "ready", hydrated: true });
    expect(h.snapshot().reminders).toHaveLength(200);
  });

  it("pages from the last head until a short page, staying loading until then", async () => {
    // The page's oldest time is tied, so the cursor is its highest ID; the
    // event past the page shows at once and heads page two, where it merges.
    const past = wire("s", 801, "done", "s");
    const first = [
      ...heads("a", 198, 1_000),
      wire("f1", 802, "done", "t1"),
      wire("f0", 802, "done", "t0"),
      past,
    ];
    const rest = deferred();
    const h = paged(first, rest.promise);
    const read = h.model.recover();
    await vi.waitFor(() => expect(h.filters).toHaveLength(2));
    expect(h.statuses).toEqual(["loading"]);
    expect(h.snapshot()).toMatchObject({ status: "loading", hydrated: true });
    expect(h.snapshot().reminders).toHaveLength(201);
    expect(h.snapshot().reminders.some((r) => r.id === "s")).toBe(true);
    expect(h.filters[1]).toEqual({
      kinds: [30300],
      authors: [viewer],
      limit: 201,
      until: 802,
      before_id: "f1",
    });
    rest.resolve([past, wire("old", 10, "pending", "old")]);
    await read;
    expect(h.statuses).toEqual(["loading", "ready"]);
    expect(h.snapshot()).toMatchObject({ status: "ready", hydrated: true });
    expect(h.snapshot().reminders).toHaveLength(202);
    expect(h.snapshot().reminders.find((r) => r.id === "old")?.status).toBe(
      "pending",
    );
  });

  it("keeps landed pages when a later page fails and restarts from the top", async () => {
    const h = paged(
      heads("a", 201, 1_000),
      Promise.reject(new Error("rejected")),
      [wire("old", 10, "pending", "old")],
    );
    await h.model.recover();
    expect(h.snapshot()).toMatchObject({
      status: "ready",
      hydrated: true,
      error: "rejected",
    });
    expect(h.snapshot().reminders).toHaveLength(201);
    await h.model.capability.refresh();
    expect(h.filters[2]).not.toHaveProperty("until");
    expect(h.snapshot()).toMatchObject({ status: "ready", hydrated: true });
    expect(h.snapshot().error).toBeUndefined();
  });

  it("abandons a walk when recovery restarts it", async () => {
    const stale = deferred();
    const fresh = deferred();
    const h = paged(heads("a", 201, 1_000), stale.promise, fresh.promise);
    const abandoned = h.model.recover();
    await vi.waitFor(() => expect(h.filters).toHaveLength(2));
    const restarted = h.model.recover();
    await vi.waitFor(() => expect(h.filters).toHaveLength(3));
    expect(h.filters[2]).not.toHaveProperty("until");
    stale.resolve([wire("old", 10, "pending", "old")]);
    await abandoned;
    expect(h.snapshot().status).toBe("loading");
    expect(h.snapshot().reminders.some((r) => r.id === "old")).toBe(false);
    fresh.resolve([]);
    await restarted;
    expect(h.snapshot().status).toBe("ready");
  });

  // Page one has landed and page two is in flight when the connection drops.
  async function dropBetweenPages() {
    const rest = deferred();
    const h = paged(heads("a", 201, 1_000), rest.promise, [
      wire("old", 10, "pending", "old"),
    ]);
    const dropped = h.model.recover();
    await vi.waitFor(() => expect(h.filters).toHaveLength(2));
    h.model.stale();
    return { h, rest, dropped };
  }

  it("keeps loading when the connection drops between pages, until recovery's own walk ends", async () => {
    const { h, rest, dropped } = await dropBetweenPages();
    // The short page still lands and shows, but it cannot end the walk: live
    // edits made during the outage could not reach this session.
    rest.resolve([wire("old", 10, "pending", "old")]);
    await dropped;
    expect(h.statuses).not.toContain("ready");
    expect(h.snapshot()).toMatchObject({ status: "loading", hydrated: true });
    expect(h.snapshot().reminders).toHaveLength(202);
    await h.model.recover();
    expect(h.filters).toHaveLength(3);
    expect(h.filters[2]).not.toHaveProperty("until");
    expect(h.snapshot()).toMatchObject({ status: "ready", hydrated: true });
    expect(h.snapshot().error).toBeUndefined();
  });

  it("reports a page whose retries ran out during an outage like any failed read, until recovery's own walk ends", async () => {
    const { h, rest, dropped } = await dropBetweenPages();
    // A plain Error is final (not retryable), standing in for exhausted retries.
    rest.reject(new Error("socket closed"));
    await dropped;
    // The rows stay up under Retry; with `error` set the list never counts as
    // complete, so the plugin's saved check time cannot move.
    expect(h.snapshot()).toMatchObject({
      status: "ready",
      hydrated: true,
      error: "socket closed",
    });
    expect(h.snapshot().reminders).toHaveLength(201);
    await h.model.recover();
    expect(h.filters).toHaveLength(3);
    expect(h.filters[2]).not.toHaveProperty("until");
    expect(h.snapshot()).toMatchObject({ status: "ready", hydrated: true });
    expect(h.snapshot().error).toBeUndefined();
    expect(h.snapshot().reminders).toHaveLength(202);
  });

  it("ends on a page holding only the event past the previous one", async () => {
    const h = served(heads("h", 201, 1_000));
    await h.model.recover();
    expect(h.filters).toHaveLength(2);
    expect(h.filters[1]).toMatchObject({ until: 801, before_id: "h199" });
    // The event past page one comes back on page two but decrypts once.
    expect(h.decoded).toHaveLength(201);
    expect(h.statuses).toEqual(["loading", "ready"]);
    expect(h.snapshot()).toMatchObject({ status: "ready", hydrated: true });
    expect(h.snapshot().reminders).toHaveLength(201);
  });

  it("completes a list of exactly the page bound", async () => {
    const h = served(heads("h", 10_000, 20_000));
    await h.model.recover();
    expect(h.filters).toHaveLength(50);
    expect(h.snapshot()).toMatchObject({ status: "ready", hydrated: true });
    expect(h.snapshot().error).toBeUndefined();
    expect(h.snapshot().reminders).toHaveLength(10_000);
  });

  it("stops at the page bound and reports a longer list as partial", async () => {
    const h = served(heads("h", 10_001, 20_000));
    await h.model.recover();
    expect(h.filters).toHaveLength(50);
    expect(h.snapshot()).toMatchObject({
      status: "ready",
      hydrated: true,
      error: "Too many reminders to load",
    });
    // Everything read shows, including the event past the last page.
    expect(h.snapshot().reminders).toHaveLength(10_001);
  });

  it("fails a page that does not advance the cursor", async () => {
    const first = heads("a", 201, 1_000);
    const h = paged(first, first);
    await h.model.recover();
    expect(h.filters).toHaveLength(2);
    expect(h.snapshot()).toMatchObject({
      status: "ready",
      error: "Reminder paging did not advance",
    });
  });
});

describe("resume after a continuous membership replay", () => {
  const decode = async (events: readonly RelayEvent[]) => {
    if (events.some((e) => e.id === "bad")) throw new Error("undecodable");
    return events.map((e) => ({
      eventId: e.id,
      content: JSON.parse(e.content),
    }));
  };
  const setup = (query: () => Promise<RelayEvent[]>) =>
    createReminders({
      viewer,
      signal: new AbortController().signal,
      host: {
        decode,
        sign: async () => {
          throw new Error("unused");
        },
      },
      query: savedOnly(query),
      publish: async () => {},
    });

  it("restores a complete list without a read, once the edits the replay carried are decoded", async () => {
    const query = vi.fn(async () => [wire("e1", 10, "pending")]);
    let release: (() => void) | undefined;
    let held = false;
    const model = createReminders({
      viewer,
      signal: new AbortController().signal,
      host: {
        decode: async (events) => {
          if (held)
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          return decode(events);
        },
        sign: async () => {
          throw new Error("unused");
        },
      },
      query: savedOnly(query),
      publish: async () => {},
    });
    await model.recover();
    expect(model.capability.snapshot().status).toBe("ready");
    model.stale();
    expect(model.capability.snapshot().status).toBe("loading");
    // Another device completes it during the outage; the replay carries it.
    held = true;
    model.receive([wire("e2", 11, "done")]);
    const resumed = model.resume();
    await vi.waitFor(() => expect(release).toBeDefined());
    // Not ready while that edit is still decoding.
    await Promise.resolve();
    expect(model.capability.snapshot().status).toBe("loading");
    release?.();
    await resumed;
    expect(query).toHaveBeenCalledTimes(1);
    expect(model.capability.snapshot()).toMatchObject({
      status: "ready",
      hydrated: true,
      reminders: [{ id: "r1", status: "done" }],
    });
  });

  it("reads again when the list was not complete at the drop, or a replayed edit failed to decode", async () => {
    const query = vi.fn(async () => [wire("e1", 10, "pending")]);
    const model = setup(query);
    // Never loaded before the drop.
    model.stale();
    await model.resume();
    expect(query).toHaveBeenCalledTimes(1);
    expect(model.capability.snapshot().status).toBe("ready");
    model.stale();
    model.receive([wire("bad", 11, "done")]);
    await model.resume();
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(model.capability.snapshot().status).toBe("ready"),
    );
  });

  it("stays loading when the stream drops again while replayed edits decode", async () => {
    const query = vi.fn(async () => [wire("e1", 10, "pending")]);
    let release!: () => void;
    let held = false;
    const model = createReminders({
      viewer,
      signal: new AbortController().signal,
      host: {
        decode: async (events) => {
          if (held)
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          return decode(events);
        },
        sign: async () => {
          throw new Error("unused");
        },
      },
      query: savedOnly(query),
      publish: async () => {},
    });
    await model.recover();
    model.stale();
    held = true;
    model.receive([wire("e2", 11, "done")]);
    const resumed = model.resume();
    await vi.waitFor(() => expect(release).toBeDefined());
    model.stale();
    release();
    await resumed;
    expect(query).toHaveBeenCalledTimes(1);
    expect(model.capability.snapshot().status).toBe("loading");
  });

  it("reads again when a read was still out at the drop", async () => {
    let answer: (events: RelayEvent[]) => void = () => {};
    const query = vi.fn(
      () => new Promise<RelayEvent[]>((resolve) => (answer = resolve)),
    );
    const model = setup(query);
    const first = model.recover();
    answer([wire("e1", 10, "pending")]);
    await first;
    void model.capability.refresh();
    model.stale();
    const read = model.resume();
    expect(query).toHaveBeenCalledTimes(3);
    answer([wire("e1", 10, "pending")]);
    await read;
    expect(model.capability.snapshot().status).toBe("ready");
  });
});

class NotSent extends Error {}
const deletionOf = (
  d: string,
  createdAt: number,
  tag: "a" | "e" = "a",
  value = `30300:${viewer}:${d}`,
): RelayEvent =>
  ({
    id: `del-${d}-${createdAt}`,
    pubkey: viewer,
    kind: 5,
    created_at: createdAt,
    tags: [
      [tag, value],
      ["k", "30300"],
    ],
    content: "",
    sig: "",
  }) as unknown as RelayEvent;

function removalHarness(history: RelayEvent[]) {
  const deletions: ReminderDeletionIntent[] = [];
  const published: RelayEvent[] = [];
  const failures: unknown[] = [];
  const session = new AbortController();
  let query = (_filters: ReadFilter[]) => Promise.resolve(history);
  let signing: Promise<void> | undefined;
  const model = createReminders({
    viewer,
    signal: session.signal,
    host: {
      decode: async (events) =>
        events.map((e) => ({ eventId: e.id, content: JSON.parse(e.content) })),
      sign: async () => {
        throw new Error("unused");
      },
      signDeletion: async (intent) => {
        deletions.push(intent);
        await signing;
        return deletionOf(intent.d, intent.createdAt);
      },
    },
    query: (filters) => query(filters),
    publish: async (event) => {
      const failure = failures.shift();
      if (failure) throw failure;
      published.push(event);
    },
    isNotSent: (error) => error instanceof NotSent,
  });
  const visible = () =>
    model.capability.snapshot().reminders.map((r) => [r.id, r.status]);
  return {
    model,
    deletions,
    published,
    failNext: (...errors: unknown[]) => failures.push(...errors),
    /** Holds every signing until the returned release is called. */
    holdSigning() {
      let release!: () => void;
      signing = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        signing = undefined;
        release();
      };
    },
    setHistory(events: RelayEvent[]) {
      query = () => Promise.resolve(events);
    },
    setQuery(next: (filters: ReadFilter[]) => Promise<RelayEvent[]>) {
      query = next;
    },
    end: () => session.abort(),
    visible,
  };
}

describe("reminder removal", () => {
  afterEach(() => vi.useRealTimers());
  const history = () => [
    wire("e1", 40, "done", "r1"),
    wire("e2", 41, "cancelled", "r2"),
    wire("e3", 42, "pending", "r3"),
  ];

  it("hides items at once, deletes them one at a time once the window ends", async () => {
    vi.useFakeTimers({ now: 100_000 });
    const h = removalHarness(history());
    await h.model.capability.refresh();
    const onCommit = vi.fn();
    const removal = h.model.capability.scheduleRemoval(["r1", "r2", "r3"], {
      onCommit,
    });
    // Pending items aren't removed; the closed ones leave on the same call.
    expect(h.visible()).toEqual([["r3", "pending"]]);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(h.deletions).toEqual([]);
    expect(onCommit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onCommit).toHaveBeenCalledOnce();
    expect(h.deletions.map((i) => i.d)).toEqual(["r1"]);
    // Paced: the next deletion waits its turn.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(h.deletions.map((i) => i.d)).toEqual(["r1"]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(removal.done).resolves.toEqual({
      deleted: ["r1", "r2"],
      failed: [],
      kept: [],
    });
    // Dated at or after the head each removes, and published as signed.
    expect(h.deletions).toEqual([
      { d: "r1", createdAt: 115 },
      { d: "r2", createdAt: 117 },
    ]);
    expect(h.published.map((e) => e.tags[0])).toEqual([
      ["a", `30300:${viewer}:r1`],
      ["a", `30300:${viewer}:r2`],
    ]);
    expect(h.visible()).toEqual([["r3", "pending"]]);
    // A later complete read can't bring them back from local state.
    h.setHistory(history().slice(2));
    await h.model.capability.refresh();
    expect(h.visible()).toEqual([["r3", "pending"]]);
    expect(removal.undo()).toBe(false);
  });

  it("keeps pacing when the wall clock steps back", async () => {
    vi.useFakeTimers({ now: 100_000 });
    const signed: string[] = [];
    const model = createReminders({
      viewer,
      signal: new AbortController().signal,
      host: {
        decode: async (events) =>
          events.map((e) => ({
            eventId: e.id,
            content: JSON.parse(e.content),
          })),
        sign: async () => {
          throw new Error("unused");
        },
        signDeletion: async (intent) => {
          // A clock correction after wake, while the first deletion is out.
          if (!signed.length) vi.setSystemTime(Date.now() - 60_000);
          signed.push(intent.d);
          return deletionOf(intent.d, intent.createdAt);
        },
      },
      query: () => Promise.resolve(history()),
      publish: async () => {},
    });
    await model.capability.refresh();
    const removal = model.capability.scheduleRemoval(["r1", "r2"], {
      delayMs: 0,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signed).toEqual(["r1", "r2"]);
    await expect(removal.done).resolves.toMatchObject({
      deleted: ["r1", "r2"],
    });
  });

  it("brings everything back on undo, and never commits after it", async () => {
    vi.useFakeTimers({ now: 100_000 });
    const h = removalHarness(history());
    await h.model.capability.refresh();
    const onCommit = vi.fn();
    const removal = h.model.capability.scheduleRemoval(["r1", "r2"], {
      delayMs: 15_000,
      onCommit,
    });
    expect(h.visible()).toEqual([["r3", "pending"]]);
    expect(removal.undo()).toBe(true);
    expect(removal.undo()).toBe(false);
    removal.commitNow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.visible()).toEqual([
      ["r1", "done"],
      ["r2", "cancelled"],
      ["r3", "pending"],
    ]);
    expect(onCommit).not.toHaveBeenCalled();
    expect(h.deletions).toEqual([]);
    await expect(removal.done).resolves.toEqual({
      deleted: [],
      failed: [],
      kept: [],
    });
  });

  it("ends the window early once, and leaves out ids another removal holds", async () => {
    vi.useFakeTimers({ now: 100_000 });
    const h = removalHarness(history());
    await h.model.capability.refresh();
    const onCommit = vi.fn();
    const first = h.model.capability.scheduleRemoval(["r1"], { onCommit });
    const second = h.model.capability.scheduleRemoval(["r1", "r2", "gone"], {
      delayMs: 0,
    });
    first.commitNow();
    first.commitNow();
    expect(onCommit).toHaveBeenCalledOnce();
    expect(first.undo()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first.done).resolves.toMatchObject({ deleted: ["r1"] });
    await expect(second.done).resolves.toMatchObject({ deleted: ["r2"] });
    expect(h.deletions.map((i) => i.d).sort()).toEqual(["r1", "r2"]);
  });

  it("keeps an item another device restored during the window, or while its deletion was signed", async () => {
    vi.useFakeTimers({ now: 100_000 });
    const h = removalHarness(history());
    await h.model.capability.refresh();
    const removal = h.model.capability.scheduleRemoval(["r1"]);
    h.model.receive([wire("e9", 105, "pending", "r1")]);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(removal.done).resolves.toEqual({
      deleted: [],
      failed: [],
      kept: ["r1"],
    });
    expect(h.deletions).toEqual([]);
    expect(h.visible()).toContainEqual(["r1", "pending"]);
    // A restore dated before the deletion, landing while the host signs it.
    const release = h.holdSigning();
    const second = h.model.capability.scheduleRemoval(["r2"]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.deletions.map((intent) => intent.d)).toEqual(["r2"]);
    h.model.receive([wire("e10", 120, "pending", "r2")]);
    await vi.advanceTimersByTimeAsync(0);
    release();
    await expect(second.done).resolves.toEqual({
      deleted: [],
      failed: [],
      kept: ["r2"],
    });
    expect(h.published).toEqual([]);
    expect(h.visible()).toContainEqual(["r2", "pending"]);
  });

  it("waits out a paused lane, and shows an item the relay refused again", async () => {
    vi.useFakeTimers({ now: 100_000 });
    const h = removalHarness(history());
    await h.model.capability.refresh();
    h.failNext(new NotSent("Relay requests paused; retry in 6s"));
    const paused = h.model.capability.scheduleRemoval(["r1"], { delayMs: 0 });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(h.published).toEqual([]);
    expect(h.visible()).not.toContainEqual(["r1", "done"]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(paused.done).resolves.toMatchObject({ deleted: ["r1"] });
    expect(h.deletions.map((i) => i.d)).toEqual(["r1", "r1"]);

    h.failNext(new Error("blocked: not allowed"));
    const refused = h.model.capability.scheduleRemoval(["r2"], { delayMs: 0 });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(refused.done).resolves.toEqual({
      deleted: [],
      failed: ["r2"],
      kept: [],
    });
    expect(h.visible()).toContainEqual(["r2", "cancelled"]);
  });

  it("settles at once when the session ends mid-backoff, and holds nothing after", async () => {
    vi.useFakeTimers({ now: 100_000 });
    const h = removalHarness(history());
    await h.model.capability.refresh();
    h.failNext(new NotSent("Relay requests paused; retry in 50s"));
    const cut = h.model.capability.scheduleRemoval(["r1"], { delayMs: 0 });
    await vi.advanceTimersByTimeAsync(10);
    h.end();
    await expect(cut.done).resolves.toEqual({
      deleted: [],
      failed: ["r1"],
      kept: [],
    });
    // A stale caller's retry ends at once, with nothing to undo.
    const onCommit = vi.fn();
    const retry = h.model.capability.scheduleRemoval(["r1", "r2"], {
      onCommit,
    });
    expect(onCommit).toHaveBeenCalledOnce();
    expect(retry.undo()).toBe(false);
    await expect(retry.done).resolves.toEqual({
      deleted: [],
      failed: [],
      kept: [],
    });
    expect(h.deletions).toHaveLength(1);
    expect(h.visible()).toContainEqual(["r2", "cancelled"]);
  });

  it("fails every item when the host can't sign deletions", async () => {
    vi.useFakeTimers({ now: 100_000 });
    const model = createReminders({
      viewer,
      signal: new AbortController().signal,
      host: {
        decode: async (events) =>
          events.map((e) => ({
            eventId: e.id,
            content: JSON.parse(e.content),
          })),
        sign: async () => {
          throw new Error("unused");
        },
      },
      query: () => Promise.resolve(history()),
      publish: async () => {},
    });
    await model.capability.refresh();
    const removal = model.capability.scheduleRemoval(["r1"], { delayMs: 0 });
    await expect(removal.done).resolves.toEqual({
      deleted: [],
      failed: ["r1"],
      kept: [],
    });
    expect(model.capability.snapshot().reminders.map((r) => r.id)).toContain(
      "r1",
    );
  });

  it("applies the viewer's own deletions from another device", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = 1_797_588_000;
    vi.setSystemTime(t0 * 1000);
    const h = removalHarness(history());
    await h.model.capability.refresh();
    // Too old for the head it names, or someone else's: no effect.
    h.model.receive([
      deletionOf("r1", 39),
      { ...deletionOf("r2", 99), pubkey: "someone" } as RelayEvent,
    ]);
    await settle();
    expect(h.visible()).toHaveLength(3);
    h.model.receive([deletionOf("r1", 40), deletionOf("x", 99, "e", "e2")]);
    await settle();
    expect(h.visible()).toEqual([["r3", "pending"]]);
    // Asleep from a minute in, it misses one sent ten minutes in, behind more
    // of the viewer's other deletions than a page holds.
    const others = Array.from(
      { length: 201 },
      (_, i) =>
        ({
          ...deletionOf(`m${i}`, t0 + 3_000),
          id: `del-m${String(i).padStart(3, "0")}`,
          tags: [
            ["e", `message-${i}`],
            ["k", "1"],
          ],
        }) as RelayEvent,
    );
    const held = [...others, deletionOf("r3", t0 + 600)].sort(
      (a, b) =>
        b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const asked: ReadFilter[] = [];
    h.setQuery(async ([filter]) => {
      if (!filter?.kinds?.includes(5)) return history();
      asked.push(filter);
      // In the relay's order, from the cursor, up to the limit.
      return held
        .filter(
          (e) =>
            e.created_at >= (filter.since ?? 0) &&
            (filter.until === undefined ||
              e.created_at < filter.until ||
              (e.created_at === filter.until &&
                e.id > (filter.before_id ?? ""))),
        )
        .slice(0, filter.limit);
    });
    // It wakes two hours later, and only then notices the drop.
    vi.setSystemTime((t0 + 7_200) * 1000);
    h.model.stale();
    await h.model.recover();
    await settle();
    expect(h.visible()).toEqual([]);
    // From before the store started, by kind and author only, so a short page
    // is the end.
    expect(asked.map((filter) => (filter.since ?? 0) - t0)).toEqual([
      -960, -960,
    ]);
    expect(asked.some((filter) => "#k" in filter)).toBe(false);
    // A replay that resumed can stop short of them too; it reads from the
    // last catch-up.
    h.model.stale();
    await h.model.resume();
    await settle();
    expect(asked.map((filter) => (filter.since ?? 0) - t0)).toEqual([
      -960,
      -960,
      7_200 - 960,
    ]);
  });

  it("keeps a deleted item gone when a read already under way returns it", async () => {
    const h = removalHarness(history());
    await h.model.capability.refresh();
    let answer: (events: RelayEvent[]) => void = () => {};
    h.setQuery(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const read = h.model.capability.refresh();
    // r4 is new in this read, so its deletion by event ID lands before the
    // store holds it.
    h.model.receive([
      deletionOf("r1", 40),
      deletionOf("r2", 99),
      deletionOf("x", 99, "e", "e4"),
    ]);
    answer([...history(), wire("e4", 43, "done", "r4")]);
    await read;
    expect(h.visible()).toEqual([["r3", "pending"]]);
    // A version written after the deletion shows again.
    h.model.receive([wire("e9", 50, "pending", "r1")]);
    await settle();
    expect(h.visible()).toEqual([
      ["r3", "pending"],
      ["r1", "pending"],
    ]);
  });

  it("recognizes only k-tagged reminder deletions", () => {
    expect(isReminderDeletion(deletionOf("r1", 1))).toBe(true);
    expect(
      isReminderDeletion({
        kind: 5,
        tags: [
          ["e", "x"],
          ["k", "9"],
        ],
      }),
    ).toBe(false);
    expect(isReminderDeletion({ kind: 30300, tags: [["k", "30300"]] })).toBe(
      false,
    );
  });
});
