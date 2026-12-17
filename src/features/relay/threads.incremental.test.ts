import { afterEach, expect, it } from "vitest";
import type { RelayEvent } from "./events";
import { foldMessages } from "./fold";
import type { LiveCallbacks } from "./live";
import type { LocalEvents, OutgoingEvent } from "./outbox";
import { createRelaySession } from "./session";
import {
  flush,
  keypair,
  message,
  roster,
  scriptedTransport,
  signed,
  threadWindowAnswer,
} from "./testing";
import { createThreadView } from "./threads";

const scope = "https://relay.example";
const relay = keypair();
const viewer = keypair();
const alice = keypair();
const bob = keypair();
const by = { relay, scope, viewer: viewer.pubkey };
const owners: ReturnType<typeof createRelaySession>[] = [];

afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

function setup() {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey, { scope });
  let traffic!: LiveCallbacks;
  const owner = createRelaySession({
    ...wire.transport,
    subscribe(callbacks) {
      traffic = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  owners.push(owner);
  return { ...wire, ...owner, traffic };
}

function replyEvent(
  author: ReturnType<typeof keypair>,
  rootId: string,
  content: string,
  createdAt: number,
  parentId?: string,
) {
  const tags: string[][] = [
    ["h", "a"],
    ["e", rootId, "", "root"],
    ["e", parentId ?? rootId, "", "reply"],
  ];
  return signed(author, { kind: 9, content, tags, created_at: createdAt });
}

function editEvent(
  author: ReturnType<typeof keypair>,
  targetId: string,
  content: string,
  createdAt: number,
) {
  return signed(author, {
    kind: 40003,
    content,
    tags: [
      ["h", "a"],
      ["e", targetId],
    ],
    created_at: createdAt,
  });
}

function reactionEvent(
  author: ReturnType<typeof keypair>,
  targetId: string,
  emoji: string,
  createdAt: number,
) {
  return signed(author, {
    kind: 7,
    content: emoji,
    tags: [
      ["h", "a"],
      ["e", targetId],
    ],
    created_at: createdAt,
  });
}

function deleteEvent(
  author: ReturnType<typeof keypair>,
  targetId: string,
  createdAt: number,
  kind: 5 | 9005 = 5,
) {
  return signed(author, {
    kind,
    content: "",
    tags: [
      ["h", "a"],
      ["e", targetId],
    ],
    created_at: createdAt,
  });
}

function foldBaseline(
  events: readonly RelayEvent[],
  rootId: string,
  agentOwner?: (pubkey: string) => string | undefined,
) {
  const rows = foldMessages("a", relay.pubkey, events, {
    includeReplies: true,
    collapseHuddles: false,
    agentOwner,
  });
  return {
    root: rows.find((row) => row.id === rootId),
    replies: rows.filter((row) => row.id !== rootId),
  };
}

function createFakeLocal(): {
  local: LocalEvents;
  set(items: OutgoingEvent[]): void;
} {
  let items: OutgoingEvent[] = [];
  const listeners = new Set<() => void>();
  return {
    local: {
      snapshot: () => items,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    set(next) {
      items = next;
      for (const listener of listeners) listener();
    },
  };
}

it("matches full foldMessages across replies, out-of-order replies, edits, reactions, nested branches, and deletions", async () => {
  const h = setup();
  const root = message(alice, "a", "Root post", 10);
  const firstReply = replyEvent(bob, root.id, "First reply", 20);
  const nestedReply = replyEvent(
    alice,
    root.id,
    "Nested reply",
    30,
    firstReply.id,
  );
  const initialEvents = [root, firstReply, nestedReply];

  h.traffic.receive([
    roster(relay, "a", [viewer.pubkey, alice.pubkey, bob.pubkey]),
    root,
  ]);
  const view = h.session.thread("a", root.id);
  const loaded = view.refresh();
  (await h.sent()).respond([root]);
  await threadWindowAnswer(by, await h.sent(), [firstReply, nestedReply]);
  await loaded;
  await flush();

  const observed: RelayEvent[] = [...initialEvents];
  const assertParity = () => {
    const expected = foldBaseline(observed, root.id);
    const snap = view.snapshot();
    expect(snap.root).toEqual(expected.root);
    expect(snap.replies).toEqual(expected.replies);
  };
  assertParity();

  const outOfOrderEarlier = replyEvent(
    alice,
    root.id,
    "Out-of-order earlier reply",
    15,
  );
  observed.push(outOfOrderEarlier);
  h.traffic.receive([outOfOrderEarlier]);
  await flush();
  assertParity();

  const replyEdit = editEvent(bob, firstReply.id, "First reply edited", 40);
  const rootEdit = editEvent(alice, root.id, "Root post edited", 45);
  observed.push(replyEdit, rootEdit);
  h.traffic.receive([replyEdit, rootEdit]);
  await flush();
  assertParity();

  const react1 = reactionEvent(viewer, firstReply.id, "🔥", 50);
  const react2 = reactionEvent(alice, firstReply.id, "🔥", 51);
  const react3 = reactionEvent(bob, root.id, "👍", 52);
  observed.push(react1, react2, react3);
  h.traffic.receive([react1, react2, react3]);
  await flush();
  assertParity();

  const deleteNested = deleteEvent(alice, nestedReply.id, 60, 5);
  const modDeleteOutOfOrder = deleteEvent(
    relay,
    outOfOrderEarlier.id,
    65,
    9005,
  );
  observed.push(deleteNested, modDeleteOutOfOrder);
  h.traffic.receive([deleteNested, modDeleteOutOfOrder]);
  await flush();
  assertParity();

  view.dispose();
});

it("preserves referential identity for untouched reply rows across live reply, reaction, and edit deltas", async () => {
  const h = setup();
  const root = message(alice, "a", "Root", 10);
  const r1 = replyEvent(bob, root.id, "Reply 1", 20);
  const r2 = replyEvent(alice, root.id, "Reply 2", 30);
  const r3 = replyEvent(bob, root.id, "Reply 3", 40);

  h.traffic.receive([
    roster(relay, "a", [viewer.pubkey, alice.pubkey, bob.pubkey]),
    root,
  ]);
  const view = h.session.thread("a", root.id);
  const loaded = view.refresh();
  (await h.sent()).respond([root]);
  await threadWindowAnswer(by, await h.sent(), [r1, r2, r3]);
  await loaded;
  await flush();

  const before = view.snapshot();
  const beforeRoot = before.root;
  const beforeR1 = before.replies[0];
  const beforeR2 = before.replies[1];
  const beforeR3 = before.replies[2];

  const r4 = replyEvent(alice, root.id, "Reply 4", 50);
  h.traffic.receive([r4]);
  await flush();
  const afterAppend = view.snapshot();
  expect(afterAppend.root).toBe(beforeRoot);
  expect(afterAppend.replies[0]).toBe(beforeR1);
  expect(afterAppend.replies[1]).toBe(beforeR2);
  expect(afterAppend.replies[2]).toBe(beforeR3);
  expect(afterAppend.replies[3]?.id).toBe(r4.id);

  const reactToR2 = reactionEvent(viewer, r2.id, "🎉", 55);
  h.traffic.receive([reactToR2]);
  await flush();
  const afterReact = view.snapshot();
  expect(afterReact.root).toBe(beforeRoot);
  expect(afterReact.replies[0]).toBe(beforeR1);
  expect(afterReact.replies[1]).not.toBe(beforeR2);
  expect(afterReact.replies[1]?.reactions.some((r) => r.content === "🎉")).toBe(
    true,
  );
  expect(afterReact.replies[2]).toBe(beforeR3);
  expect(afterReact.replies[3]).toBe(afterAppend.replies[3]);

  const editR3 = editEvent(bob, r3.id, "Reply 3 edited", 60);
  h.traffic.receive([editR3]);
  await flush();
  const afterEdit = view.snapshot();
  expect(afterEdit.replies[0]).toBe(beforeR1);
  expect(afterEdit.replies[1]).toBe(afterReact.replies[1]);
  expect(afterEdit.replies[2]).not.toBe(beforeR3);
  expect(afterEdit.replies[2]?.content).toBe("Reply 3 edited");
  expect(afterEdit.replies[3]).toBe(afterAppend.replies[3]);

  view.dispose();
});

it("handles root arriving after replies and optimistic local send -> confirmation -> failure", async () => {
  const root = message(alice, "a", "Late root", 10);
  const earlyReply = replyEvent(bob, root.id, "Reply before root", 20);
  const optimistic = replyEvent(viewer, root.id, "Optimistic reply", 30);
  const failedReply = replyEvent(viewer, root.id, "Will fail", 40);
  const fakeLocal = createFakeLocal();

  const thread = createThreadView({
    channelId: "a",
    messageId: earlyReply.id,
    relayAuthor: relay.pubkey,
    reader: { read: async () => [] },
    seed: earlyReply,
    canAccess: () => true,
    visible: (events) => events,
    notify: (listener) => listener(),
    local: fakeLocal.local,
  });

  thread.receive([earlyReply]);
  expect(thread.view.snapshot().root).toBeUndefined();
  expect(thread.view.snapshot().replies.map((row) => row.id)).toEqual([
    earlyReply.id,
  ]);

  thread.receive([root]);
  const expectedWithRoot = foldBaseline([earlyReply, root], root.id);
  expect(thread.view.snapshot().root).toEqual(expectedWithRoot.root);
  expect(thread.view.snapshot().replies).toEqual(expectedWithRoot.replies);

  fakeLocal.set([
    {
      event: optimistic,
      delivery: "sending",
    },
  ]);
  thread.localChanged();
  expect(
    thread.view.snapshot().replies.find((row) => row.id === optimistic.id),
  ).toMatchObject({
    id: optimistic.id,
    content: "Optimistic reply",
    delivery: "sending",
  });

  thread.receive([optimistic]);
  fakeLocal.set([]);
  thread.localChanged();
  const confirmed = thread.view
    .snapshot()
    .replies.find((row) => row.id === optimistic.id);
  expect(confirmed?.delivery).toBeUndefined();
  expect(confirmed?.content).toBe("Optimistic reply");

  fakeLocal.set([
    {
      event: failedReply,
      delivery: "failed",
      error: "rejected",
    },
  ]);
  thread.localChanged();
  expect(
    thread.view.snapshot().replies.find((row) => row.id === failedReply.id),
  ).toMatchObject({
    id: failedReply.id,
    content: "Will fail",
    delivery: "failed",
    deliveryError: "rejected",
  });

  thread.view.dispose();
});

it("updates snapshot.replies when retarget retains a new reply on an incrementally updated thread", async () => {
  const root = message(alice, "a", "Root post", 10);
  const firstReply = replyEvent(bob, root.id, "First reply", 20);
  const targetReply = replyEvent(alice, root.id, "Retargeted reply", 30);
  const targetEdit = editEvent(alice, targetReply.id, "Retargeted edited", 35);
  const eventsById = new Map([
    [root.id, root],
    [firstReply.id, firstReply],
    [targetReply.id, targetReply],
  ]);

  const thread = createThreadView({
    channelId: "a",
    messageId: root.id,
    relayAuthor: relay.pubkey,
    seed: root,
    local: createFakeLocal().local,
    reader: {
      read: async (filters) => {
        const result: RelayEvent[] = [];
        for (const filter of filters) {
          if (filter.ids) {
            for (const id of filter.ids) {
              const event = eventsById.get(id);
              if (event) result.push(event);
            }
          } else if (filter["#e"]?.includes(targetReply.id)) {
            if (filter.kinds?.includes(40003)) result.push(targetEdit);
          } else if (filter["#e"]?.includes(root.id)) {
            result.push(firstReply);
          }
        }
        return result;
      },
    },
    canAccess: () => true,
    visible: (events) => events,
    notify: (listener) => listener(),
  });

  thread.receive([root, firstReply]);
  expect(thread.view.snapshot().replies.map((row) => row.id)).toEqual([
    firstReply.id,
  ]);

  const outcome = await thread.view.retarget(
    targetReply.id,
    new AbortController().signal,
  );
  expect(outcome).toBe("selected");
  expect(thread.view.snapshot().target?.id).toBe(targetReply.id);
  expect(thread.view.snapshot().target?.content).toBe("Retargeted edited");
  const expected = foldBaseline(
    [root, firstReply, targetReply, targetEdit],
    root.id,
  );
  expect(thread.view.snapshot().replies).toEqual(expected.replies);

  thread.view.dispose();
});

it("collapses huddle lifecycle cards in incremental thread snapshots", async () => {
  const root = message(alice, "a", "Root post", 10);
  const room = "11111111-1111-1111-1111-111111111111";
  const content = JSON.stringify({ ephemeral_channel_id: room });
  const huddleStart = signed(alice, {
    kind: 48100,
    content,
    tags: [
      ["h", "a"],
      ["e", root.id, "", "root"],
      ["e", root.id, "", "reply"],
    ],
    created_at: 15,
  });
  const huddleEnd = signed(alice, {
    kind: 48103,
    content,
    tags: [
      ["h", "a"],
      ["e", root.id, "", "root"],
      ["e", root.id, "", "reply"],
    ],
    created_at: 25,
  });

  const thread = createThreadView({
    channelId: "a",
    messageId: root.id,
    relayAuthor: relay.pubkey,
    seed: root,
    local: createFakeLocal().local,
    reader: { read: async () => [] },
    canAccess: () => true,
    visible: (events) => events,
    notify: (listener) => listener(),
  });

  thread.receive([root, huddleStart]);
  expect(thread.view.snapshot().replies).toHaveLength(1);
  expect(thread.view.snapshot().replies[0]?.huddle).toEqual({
    room,
    state: "started",
  });

  thread.receive([huddleEnd]);
  const expectedRows = foldMessages(
    "a",
    relay.pubkey,
    [root, huddleStart, huddleEnd],
    { includeReplies: true },
  );
  expect(thread.view.snapshot().root).toEqual(
    expectedRows.find((row) => row.id === root.id),
  );
  expect(thread.view.snapshot().replies).toEqual(
    expectedRows.filter((row) => row.id !== root.id),
  );
  expect(thread.view.snapshot().replies).toHaveLength(1);
  expect(thread.view.snapshot().replies[0]?.huddle?.endedAt).toBe(25);

  thread.view.dispose();
});
