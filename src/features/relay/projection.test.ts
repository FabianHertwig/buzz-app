import { verifiedSymbol } from "nostr-tools";
import { expect, it } from "vitest";
import type { RelayEvent } from "./events";
import type { OutgoingEvent } from "./outbox";
import { projectEvents, retainEvents } from "./projection";

function event(id: string, created_at: number, kind = 9): RelayEvent {
  return {
    id,
    created_at,
    kind,
    pubkey: "0".repeat(64),
    tags: [],
    content: id,
    sig: "0".repeat(128),
    [verifiedSymbol]: true,
  };
}

const timeline = [{ kinds: [9], limit: 100 }];

it.each([
  [event("a", 30), event("b", 20), event("c", 20)],
  [event("c", 20), event("b", 20), event("a", 30)],
  [event("a", 30), event("c", 20), event("b", 20)],
])(
  "orders timeline events by descending time and ascending ID",
  (...remote) => {
    expect(projectEvents(remote, [], timeline).map(({ id }) => id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  },
);

it("inserts eligible local events and keeps relay data when delivery changes", () => {
  const remote = [event("a", 30), event("b", 20)];
  const local: OutgoingEvent[] = [
    { event: event("b", 50), delivery: "accepted" },
    { event: event("c", 40), delivery: "sending" },
    { event: event("d", 10), delivery: "sending" },
    { event: event("e", 60, 7), delivery: "failed" },
  ];
  const projected = projectEvents(remote, local, timeline);
  expect(projected).toMatchObject([
    { id: "c", delivery: "sending" },
    { id: "a" },
    { id: "b", created_at: 20, delivery: "accepted" },
    { id: "d", delivery: "sending" },
  ]);
  expect(projectEvents(remote, local, timeline, projected)).toBe(projected);
});

it.each([{ search: "message" }, { feed_types: ["home"] }])(
  "keeps the relay order for ranked filters %j",
  (ranked) => {
    const remote = [event("b", 10), event("c", 30), event("a", 20)];
    const local: OutgoingEvent[] = [
      { event: event("d", 40), delivery: "sending" },
    ];
    expect(projectEvents(remote, local, [{ limit: 100, ...ranked }])).toEqual(
      remote,
    );
  },
);

it.each([
  [event("c", Number.NaN), event("b", 10), event("a", 20)],
  [event("a", 10), event("b", Number.NaN), event("c", 20)],
  [event("c", 20), event("b", Number.NEGATIVE_INFINITY), event("a", 10)],
  [event("b", 20), event("c", Number.POSITIVE_INFINITY), event("a", 10)],
])("keeps the existing sort order for non-finite times", (...remote) => {
  // The old comparator uses the ID when a time difference is NaN. Its result
  // can depend on the engine's sort for inputs with such comparisons.
  const sorted = [...remote].sort(
    (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
  );
  expect(projectEvents(remote, [], timeline)).toEqual(sorted);
});

it("tie-breaks equal timestamps by code-unit ID order in projectEvents and retainEvents", () => {
  const sameTime = [
    event("f".repeat(64), 20),
    event("0".repeat(64), 20),
    event("a".repeat(64), 20),
    event("9".repeat(64), 20),
    event("A".repeat(64), 20),
  ];
  const expectedOrder = ["0", "9", "A", "a", "f"];
  expect(
    projectEvents(sameTime, [], timeline).map((item) => item.id[0]),
  ).toEqual(expectedOrder);
  expect(retainEvents(sameTime).map((item) => item.id[0])).toEqual(
    expectedOrder,
  );
});
