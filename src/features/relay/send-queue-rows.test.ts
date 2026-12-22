import { getEventHash } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import type { EventData, RelayEvent } from "./events";
import { createSendQueue, PublishRejected } from "./send-queue";
import { memorySendQueueStorage } from "./send-queue-storage";
import { keypair, signed } from "./testing";
import fixture from "./send-queue-rows.v1.fixtures.json";

afterEach(() => {
  vi.useRealTimers();
});

// Builds that only read the send queue are already released, and they read
// the rows in this fixture. A change that fails here changes what those
// builds find: keep the row readable by them, or raise QUEUE_ROW_VERSION so
// they leave it alone, and add a fixture for the new version.
it("saves the rows that released readers of version 1 expect", async () => {
  vi.useFakeTimers({ now: fixture.now });
  const viewer = keypair();
  const seconds = fixture.now / 1000;
  const event = (
    content: string,
    channel: string,
    created_at: number,
    client: number,
    kind = 9,
    extra: string[][] = [],
  ): EventData => {
    const template = {
      pubkey: viewer.pubkey,
      kind,
      created_at,
      content,
      tags: [
        ["h", channel],
        ...extra,
        ["client-id", `00000000-0000-4000-8000-00000000000${client}`],
        ["ms", String(client)],
      ],
    };
    return { ...template, id: getEventHash(template) };
  };
  const unsent = event("typed while offline", "chat", seconds + 1, 5);
  const events = {
    lapsed: event(
      "sent, never confirmed, then out of time",
      "lapsed",
      seconds - 839,
      1,
    ),
    refused: event("the relay refused this", "refused", seconds + 1, 2),
    uncertain: event("sent, not yet confirmed", "uncertain", seconds + 1, 3),
    stale: event("too old before it was ever sent", "stale", seconds - 3600, 4),
    unsent,
    edit: event("typed while offline, edited", "chat", seconds + 1, 6, 40003, [
      ["e", unsent.id],
    ]),
    removal: event("", "chat", seconds + 1, 7, 5, [
      ["e", "f".repeat(64)],
      ["k", "9"],
    ]),
  };
  let online = true;
  const storage = memorySendQueueStorage();
  const queue = createSendQueue({
    viewer: viewer.pubkey,
    writer: {
      sign: async (template) => signed(viewer, template as EventData),
      publish: async (sent: RelayEvent) => {
        const refusal = "blocked: you cannot post here";
        if (sent.id === events.refused.id)
          throw new PublishRejected(refusal, refusal);
        throw new Error("connection lost");
      },
    },
    storage,
    timeoutMs: 10_000,
    journaled: async () => new Set(),
    readIds: async () => [],
    onSeen() {},
    onPurged() {},
    onChange() {},
    random: () => 1,
    network: { online: () => online, subscribe: () => () => {} },
  });
  try {
    await queue.ready;
    await queue.enqueue(events.lapsed);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    await queue.enqueue(events.refused);
    await queue.enqueue(events.uncertain);
    await vi.advanceTimersByTimeAsync(0);
    online = false;
    await queue.enqueue(events.stale);
    await queue.enqueue(events.unsent);
    await queue.enqueue(events.edit);
    await queue.enqueue(events.removal);
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    queue.dispose();
  }
  // Each run signs with a new key, so IDs, the author and signatures are
  // compared by what they stand for.
  const named = (
    rows: Record<string, unknown>,
    ids: Record<string, string>,
    author: string,
  ) => {
    const names = new Map([[author, "viewer"]]);
    for (const [name, id] of Object.entries(ids)) names.set(id, name);
    return JSON.parse(
      JSON.stringify(rows, (key, value) =>
        key === "sig" ? "signature" : (names.get(value) ?? value),
      ),
    );
  };
  const saved = new Map(
    (storage.rows() as { id: string }[]).map((row) => [row.id, row]),
  );
  const names = Object.keys(events) as (keyof typeof events)[];
  expect(
    named(
      Object.fromEntries(
        names.map((name) => [name, saved.get(events[name].id)]),
      ),
      Object.fromEntries(names.map((name) => [name, events[name].id])),
      viewer.pubkey,
    ),
  ).toEqual(
    named(
      fixture.rows,
      Object.fromEntries(names.map((name) => [name, fixture.rows[name].id])),
      fixture.viewer,
    ),
  );
  expect(saved.size).toBe(names.length);
});
