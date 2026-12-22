import { getEventHash } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import type { EventData, RelayEvent } from "./events";
import {
  createOutbox,
  PublishRejected,
  SENDING_NOW,
  type OutgoingEvent,
} from "./outbox";
import type { Op } from "./send-queue";
import { memorySendQueueStorage } from "./send-queue-storage";
import { keypair, signed } from "./testing";

const viewer = keypair();
const owners: ReturnType<typeof createOutbox>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

let sequence = 0;
function draft(
  content: string,
  kind = 9,
  tags: string[][] = [],
  channel = "c",
): EventData {
  const event = {
    pubkey: viewer.pubkey,
    kind,
    created_at: Math.floor(Date.now() / 1000),
    content,
    tags: [["h", channel], ["ms", String(sequence++)], ...tags],
  };
  return { ...event, id: getEventHash(event) };
}
function journal(initial: readonly OutgoingEvent[] = []) {
  let records = structuredClone(initial);
  return {
    records: () => records,
    load: () => structuredClone(records),
    save: vi.fn((next: readonly OutgoingEvent[]) => {
      records = structuredClone(next);
    }),
  };
}
type Journal = ReturnType<typeof journal>;
type Queue = ReturnType<typeof memorySendQueueStorage>;
async function open(
  storage: Journal,
  queueStorage: Queue,
  publish = vi.fn(
    async (_event: RelayEvent, _signal: AbortSignal): Promise<void> => {},
  ),
  sendQueue = true,
) {
  const owner = createOutbox(
    viewer.pubkey,
    { sign: async (event) => signed(viewer, event), publish },
    storage,
    { queueStorage, sendQueue },
  );
  owners.push(owner);
  await owner.outbox.ready();
  return { ...owner, publish };
}
/** What the earlier build does on load: queue rows move into the journal,
 * and the queue copy goes once the journal holds it. `interrupted` stops
 * between the two. */
async function earlierBuildLoads(
  storage: Journal,
  queue: Queue,
  interrupted = false,
) {
  const rows = queue.rows() as Op[];
  storage.save([
    ...storage.records(),
    ...rows.map(
      (row): OutgoingEvent => ({
        event: row.event,
        ...(row.signed ? { signed: row.signed } : {}),
        delivery:
          row.state === "pending" || row.dispatched ? "unknown" : "failed",
        ...(row.error === undefined ? {} : { error: row.error }),
      }),
    ),
  ]);
  if (!interrupted) await queue.write({ remove: rows.map((row) => row.id) });
}
const failed = (event: EventData): OutgoingEvent => ({
  event,
  delivery: "failed",
  error: "blocked",
});
const ids = (list: readonly { event: EventData }[]) =>
  list.map((item) => item.event.id).sort();
const everywhere = (storage: Journal, queue: Queue) =>
  [
    ...storage.records().map((item) => item.event.id),
    ...(queue.rows() as Op[]).map((row) => row.id),
  ].sort();
const published = (owner: Awaited<ReturnType<typeof open>>) =>
  owner.publish.mock.calls.map(([event]) => event.id);

it("leaves a record the journal holds there, and the queue copy goes", async () => {
  const moved = draft("moved");
  const storage = journal([failed(moved)]);
  const queue = memorySendQueueStorage();
  const row: Op = {
    id: moved.id,
    lane: "channel:c",
    class: "content",
    state: "failed",
    rev: 0,
    attempts: 1,
    nextAttemptAt: 0,
    deadline: (moved.created_at + 840) * 1000,
    event: moved,
    createdAt: Date.now(),
  };
  await queue.write({ insert: [row] });
  const owner = await open(storage, queue);
  expect(queue.rows()).toEqual([]);
  expect(ids(owner.outbox.snapshot())).toEqual([moved.id]);
  expect(ids(storage.records())).toEqual([moved.id]);
});

it("with the send queue off, a message is saved and sent through the journal", async () => {
  const storage = journal();
  const queue = memorySendQueueStorage();
  let at: { journal: string[]; queue: readonly unknown[] } | undefined;
  const publish = vi.fn(async () => {
    at = { journal: ids(storage.records()), queue: queue.rows() };
  });
  const owner = createOutbox(
    viewer.pubkey,
    { sign: async (event) => signed(viewer, event), publish },
    {
      ...storage,
      // A page without Web Locks, which a message does not need.
      lock: async () => {
        throw new Error("Window ownership is unavailable.");
      },
    },
    { queueStorage: queue, sendQueue: false },
  );
  owners.push(owner);
  await owner.outbox.ready();
  const id = owner.outbox.send({
    kind: 9,
    content: "hello",
    tags: [["h", "c"]],
  });
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  expect(at).toEqual({ journal: [id], queue: [] });
});

it.each([true, false])(
  "a discard of a message being published says so, and works once it settles (send queue %s)",
  async (sendQueue) => {
    let fail = (_error: Error) => {};
    const publish = vi.fn(
      (_event: RelayEvent, _signal: AbortSignal) =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    const owner = await open(
      journal(),
      memorySendQueueStorage(),
      publish,
      sendQueue,
    );
    const id = owner.outbox.send({
      kind: 9,
      content: "hello",
      tags: [["h", "c"]],
    });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    await expect(owner.outbox.dismiss(id)).rejects.toThrow(SENDING_NOW);
    fail(new PublishRejected("blocked"));
    await vi.waitFor(() =>
      expect(owner.outbox.snapshot()).toEqual([
        expect.objectContaining({ delivery: "failed" }),
      ]),
    );
    await owner.outbox.dismiss(id);
    expect(owner.outbox.snapshot()).toEqual([]);
  },
);

it("a new message waits behind an unsettled journal message in its conversation", async () => {
  const earlier = draft("earlier");
  const elsewhere = draft("elsewhere", 9, [], "other");
  const storage = journal([failed(earlier), failed(elsewhere)]);
  const queue = memorySendQueueStorage();
  const owner = await open(storage, queue);
  const later = owner.outbox.send({
    kind: 9,
    content: "later",
    tags: [["h", "c"]],
  });
  const free = owner.outbox.send({
    kind: 9,
    content: "free",
    tags: [["h", "third"]],
  });
  await vi.waitFor(() => expect(published(owner)).toEqual([free]));
  expect(queue.rows()).toHaveLength(1);
  // The head shows as not sent, with Retry and Discard, and counts here.
  expect(
    owner.outbox.snapshot().find((item) => item.event.id === earlier.id)
      ?.delivery,
  ).toBe("failed");
  expect(owner.outbox.unsent?.("c")).toBe(2);
  await owner.outbox.dismiss(earlier.id);
  await vi.waitFor(() => expect(published(owner)).toEqual([free, later]));
  expect(queue.rows()).toEqual([]);
  expect(ids(storage.records())).toEqual([elsewhere.id]);
  expect(owner.outbox.unsent?.("c")).toBe(0);
});

it("an edit of a journal message waits on it, and goes when it is discarded", async () => {
  const original = draft("original");
  const storage = journal([failed(original)]);
  const queue = memorySendQueueStorage();
  const owner = await open(storage, queue);
  const dismissed = vi.fn();
  owner.outbox.observeDismiss((item) => dismissed(item.event.id));
  owner.outbox.send({
    kind: 40003,
    content: "edited",
    tags: [
      ["h", "c"],
      ["e", original.id],
    ],
  });
  await vi.waitFor(() => expect(queue.rows()).toHaveLength(1));
  expect(owner.publish).not.toHaveBeenCalled();
  await owner.outbox.dismiss(original.id);
  expect(queue.rows()).toEqual([]);
  expect(storage.records()).toEqual([]);
  expect(owner.outbox.snapshot()).toEqual([]);
  expect(owner.publish).not.toHaveBeenCalled();
  expect(dismissed).toHaveBeenCalledWith(original.id);
});

it("restarts after the earlier build stopped between its journal save and its queue removal", async () => {
  const storage = journal();
  const queue = memorySendQueueStorage();
  const publish = vi.fn(async (_event: RelayEvent, _signal: AbortSignal) => {
    throw new PublishRejected("blocked");
  });
  const first = await open(storage, queue, publish);
  const id = first.outbox.send({
    kind: 9,
    content: "once",
    tags: [["h", "c"]],
  });
  await vi.waitFor(() =>
    expect((queue.rows() as Op[])[0]?.state).toBe("failed"),
  );
  first.dispose();
  await earlierBuildLoads(storage, queue, true);
  expect(everywhere(storage, queue)).toEqual([id, id]);
  const second = await open(storage, queue, publish);
  expect(everywhere(storage, queue)).toEqual([id]);
  expect(ids(second.outbox.snapshot())).toEqual([id]);
});

it("switching builds with discards and retries on each side keeps each message once", async () => {
  const storage = journal();
  const queue = memorySendQueueStorage();
  const refuse = vi.fn(async (_event: RelayEvent, _signal: AbortSignal) => {
    throw new PublishRejected("blocked");
  });
  const live = new Set<string>();
  for (let round = 0; round < 3; round++) {
    // This build: new messages go to the queue; it discards one and
    // retries one, both in the journal and in the queue.
    const owner = await open(storage, queue, refuse);
    const journaled = ids(owner.outbox.snapshot());
    expect(journaled).toEqual([...live].sort());
    const sent = ["kept", "discarded", "retried"].map((content) =>
      owner.outbox.send({
        kind: 9,
        content: `${content} ${round}`,
        tags: [["h", `${content} ${round}`]],
      }),
    );
    await vi.waitFor(() =>
      expect((queue.rows() as Op[]).map((row) => row.state)).toEqual([
        "failed",
        "failed",
        "failed",
      ]),
    );
    const [kept, discarded, retried] = sent as [string, string, string];
    await owner.outbox.dismiss(discarded);
    expect(everywhere(storage, queue)).not.toContain(discarded);
    // Each Retry is a new publication, after the one it follows.
    const attempts = (id: string) =>
      refuse.mock.calls.filter(([event]) => event.id === id).length;
    owner.outbox.retry(retried);
    await vi.waitFor(() => expect(attempts(retried)).toBe(2));
    if (journaled[0]) {
      await owner.outbox.dismiss(journaled[0]);
      live.delete(journaled[0]);
      expect(everywhere(storage, queue)).not.toContain(journaled[0]);
    }
    const restored = journaled[1];
    if (restored) {
      const before = attempts(restored);
      owner.outbox.retry(restored);
      await vi.waitFor(() => expect(attempts(restored)).toBe(before + 1));
    }
    await vi.waitFor(() =>
      expect(
        owner.outbox.snapshot().every((item) => item.delivery === "failed"),
      ).toBe(true),
    );
    live.add(kept).add(retried);
    expect(everywhere(storage, queue)).toEqual([...live].sort());
    owner.dispose();
    // The earlier build moves the queue's rows in, then discards one.
    await earlierBuildLoads(storage, queue);
    expect(queue.rows()).toEqual([]);
    storage.save(storage.records().filter((item) => item.event.id !== kept));
    live.delete(kept);
    expect(everywhere(storage, queue)).toEqual([...live].sort());
  }
});

it("a newer journal message in a conversation does not hold an older queued one", async () => {
  const storage = journal();
  const queue = memorySendQueueStorage();
  const publish = vi.fn(async (_event: RelayEvent, _signal: AbortSignal) => {});
  const older = draft("older");
  const row: Op = {
    id: older.id,
    lane: "channel:c",
    class: "content",
    state: "pending",
    rev: 0,
    attempts: 0,
    nextAttemptAt: 0,
    deadline: (older.created_at + 840) * 1000,
    event: older,
    createdAt: Date.now(),
  };
  await queue.write({ insert: [row] });
  const newer = { ...draft("newer"), created_at: older.created_at + 5 };
  newer.id = getEventHash(newer);
  storage.save([failed(newer)]);
  const owner = await open(storage, queue, publish);
  await vi.waitFor(() => expect(published(owner)).toEqual([older.id]));
  expect(queue.rows()).toEqual([]);
});
