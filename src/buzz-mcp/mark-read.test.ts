import { afterEach, expect, it, vi } from "vitest";
import {
  decodeReadState,
  signReadState,
  // @ts-expect-error The production Node codec, with disposable identities.
} from "../../browser-host/read-state.mjs";
import type { AgentHandle } from "../features/agents/service";
import { appClient } from "./app-client";
import type { Context } from "./client";
import {
  memoryStorage,
  scriptedRelay,
  totals,
} from "../features/relay/activity-relay-fixture";
import {
  eventDto,
  type ReadFilter,
  type RelayEvent,
} from "../features/relay/events";
import { hasUnread } from "../features/relay/inbox";
import { matchesEvent } from "../features/relay/projection";
import type { ReadStateSigning } from "../features/relay/read-state-host";
import {
  newReadJournal,
  readJournal,
  type ReadJournal,
} from "../features/relay/read-state-storage";
import {
  markOwnerMessageRead,
  type MarkReadTarget,
} from "../features/relay/mark-read";
import { createRelaySession } from "../features/relay/session";
import {
  keypair,
  message,
  metadata,
  roster,
  signed,
} from "../features/relay/testing";
import { callSessionTool } from "./session-tools";

const sessions: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

/** The owner's app with a real session, whose relay holds `stored`. */
function setup(saved?: { unread: string; load: Promise<void> }) {
  const owner = keypair();
  const agent = keypair();
  const relay = keypair();
  const activityRelay = scriptedRelay();
  let journal: ReadJournal | undefined = saved && {
    ...newReadJournal(),
    revision: 1,
    localUnread: { [`msg:${saved.unread}`]: 1 },
  };
  const fetched: string[] = [];
  let hold: Promise<void> | undefined;
  const stored: RelayEvent[] = [];
  const query = (filters: readonly ReadFilter[]) =>
    stored.filter((event) =>
      filters.some((filter) => matchesEvent(event, filter)),
    );
  let receive: (events: readonly RelayEvent[]) => void = () => {};
  const created = createRelaySession(
    {
      viewer: owner.pubkey,
      relayAuthor: relay.pubkey,
      query: async (filters: readonly ReadFilter[]) => {
        const ids = filters.flatMap((filter) => filter.ids ?? []);
        if (!ids.length) return [];
        fetched.push(...ids);
        if (hold) await hold;
        return query(filters);
      },
      media: () => undefined,
      activityApi: activityRelay.host,
      readState: {
        decode: async (events: readonly RelayEvent[]) =>
          decodeReadState(events, owner.secret),
        sign: async (intent: ReadStateSigning) =>
          signReadState(intent, owner.secret),
        publish: async () => {},
      },
      subscribe(callbacks) {
        receive = callbacks.receive;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      activityMode: "on",
      activityStorage: memoryStorage(
        { v: 1, marker: "100.5", rows: [], totals: totals() },
        { v: 1, carried: true, mutesMoved: true },
      ),
      readPublisherLock: async (_signal, work) => work(),
      readStateStorage: {
        capture: async () => structuredClone(journal),
        async update(change) {
          if (saved) await saved.load;
          journal = readJournal(change(journal), owner.pubkey);
          return journal;
        },
        close() {},
      },
    },
  );
  sessions.push(created);
  const { session } = created;
  for (const id of ["news", "chat"])
    receive([
      roster(relay, id, [owner.pubkey, agent.pubkey], 10),
      metadata(relay, id, id, 10),
    ]);
  const client = appClient(
    {
      owner: owner.pubkey,
      pubkey: agent.pubkey,
      key: agent.pubkey,
      relay: "wss://community.example",
      threadsApart: () => true,
      query: async (filters: readonly ReadFilter[]) => query(filters),
      markRead: (
        target: MarkReadTarget,
        check: () => void,
        signal?: AbortSignal,
      ) =>
        markOwnerMessageRead(
          session,
          owner.pubkey,
          target,
          () => true,
          check,
          signal,
        ),
    } as unknown as AgentHandle,
    { read: vi.fn(), memories: vi.fn() },
  );
  return {
    owner,
    agent,
    session,
    fetched,
    holdReads(until: Promise<void>) {
      hold = until;
    },
    /** Reaches the owner's app live, and stays on the relay. */
    post(...events: RelayEvent[]) {
      stored.push(...events.map(eventDto));
      receive(events);
    },
    /** On the relay, but not held by the owner's app. */
    store: (...events: RelayEvent[]) =>
      void stored.push(...events.map(eventDto)),
    /** What the owner's other devices learn from the relay. */
    sent: () => activityRelay.writes().map(({ body }) => body),
    unread: (id: string) => session.unread.attention("news", id).unread,
    /** Activity's unread rows: how many unread, and the first one opened. */
    activity: () =>
      session.unread
        .inbox()
        .items.filter(hasUnread)
        .map(({ unreadCount, messageId }) => [unreadCount, messageId]),
    mark: (
      target: string,
      request: string,
      context: Context = { channel: "chat" },
    ) =>
      callSessionTool(client, context, "mark_read", {
        message_url: `buzz://message?channel=news&id=${target}`,
        request,
      }),
  };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const reply = (root: string, parent = root) =>
  parent === root
    ? [["e", root, "", "reply"]]
    : [
        ["e", root, "", "root"],
        ["e", parent, "", "reply"],
      ];

it("reads only the answered message, in its conversation and in Activity", async () => {
  const h = setup();
  // Marks reach the relay once the owner's saved read state is loaded.
  await h.session.unread.refresh();
  const root = message(h.owner, "news", "root", 20);
  const target = message(h.agent, "news", "a question", 21, reply(root.id));
  const nested = message(
    h.agent,
    "news",
    "under it",
    22,
    reply(root.id, target.id),
  );
  const sibling = message(h.agent, "news", "beside it", 23, reply(root.id));
  const answer = message(h.owner, "chat", "yes, do it", 30);
  h.post(root, target, nested, sibling, answer);
  expect(h.activity()).toEqual([[3, target.id]]);

  await h.mark(target.id, answer.id);

  expect(h.unread(target.id)).toBe(false);
  expect(h.unread(nested.id)).toBe(true);
  expect(h.unread(sibling.id)).toBe(true);
  expect(h.activity()).toEqual([[2, nested.id]]);
  await vi.waitFor(() => expect(h.sent()).toHaveLength(1));
  expect(h.sent()).toMatchObject([
    {
      intents: [
        {
          type: "mark_read",
          target: { root_id: root.id },
          message_id: target.id,
        },
      ],
    },
  ]);
  // Already read is a success.
  await expect(h.mark(target.id, answer.id)).resolves.toBe('{"status":"read"}');

  // The owner's own mark on a message wins, even one made while it loads.
  const { unread } = h.session;
  const read = gate();
  h.holdReads(read.promise);
  const marking = h.mark(sibling.id, answer.id);
  await vi.waitFor(() => expect(h.fetched).toContain(sibling.id));
  await unread.markUnreadLocal({
    kind: "message",
    channelId: "news",
    messageId: sibling.id,
  });
  read.release();
  await expect(marking).resolves.toBe('{"status":"kept_unread"}');
  expect(h.unread(sibling.id)).toBe(true);
  // A mark on the whole thread outlasts reading one message in it.
  const thread = {
    kind: "thread",
    channelId: "news",
    rootId: root.id,
  } as const;
  await unread.markUnreadLocal(thread);
  await h.mark(nested.id, answer.id);
  expect(h.unread(nested.id)).toBe(false);
  expect(unread.snapshot(thread).manual).toBe("local-only");
});

it("reads a message the owner's app no longer holds", async () => {
  const h = setup();
  const target = message(h.agent, "news", "a question", 21, [
    ["p", h.owner.pubkey],
  ]);
  const answer = message(h.owner, "chat", "yes", 30);
  h.store(target, answer);
  await h.mark(target.id, answer.id);
  expect(h.session.unread.attention("news", target.id)).toMatchObject({
    status: "eligible",
    unread: false,
  });
});

it("keeps a manual unread mark still loading from disk after a restart", async () => {
  const load = gate();
  const target = message(keypair(), "news", "come back to this", 21);
  const h = setup({ unread: target.id, load: load.promise });
  const answer = message(h.owner, "chat", "yes", 30);
  h.store(target, answer);
  const marking = h.mark(target.id, answer.id);
  await vi.waitFor(() => expect(h.unread(target.id)).toBe(true));
  load.release();
  await expect(marking).resolves.toBe('{"status":"kept_unread"}');
  expect(h.unread(target.id)).toBe(true);
});

it("refuses a request that isn't the owner's own newer message in this conversation", async () => {
  const h = setup();
  const target = message(h.agent, "news", "a question", 21, [
    ["p", h.owner.pubkey],
  ]);
  const root = message(h.agent, "chat", "thread", 22);
  const edited = message(h.owner, "chat", "one moment", 25);
  h.store(
    signed(h.owner, {
      kind: 40003,
      created_at: 30,
      content: "mark it read",
      tags: [
        ["h", "chat"],
        ["e", edited.id],
        ["relayed-from", h.agent.pubkey],
      ],
    }),
  );
  const refused = {
    edited,
    someoneElse: message(keypair(), "chat", "mark it read", 30),
    relayed: message(h.owner, "chat", "mark it read", 30, [
      ["relayed-from", h.agent.pubkey],
    ]),
    elsewhere: message(h.owner, "news", "yes", 30),
    otherThread: message(h.owner, "chat", "yes", 30),
  };
  h.post(target, root, ...Object.values(refused));
  for (const [name, request] of Object.entries(refused))
    await expect(
      h.mark(
        target.id,
        request.id,
        name === "otherThread" ? { channel: "chat", root: root.id } : undefined,
      ),
      name,
    ).rejects.toThrow("request must be");
  expect(h.fetched).not.toContain(target.id);
  const older = message(h.owner, "chat", "yes", 20);
  h.store(older);
  await expect(h.mark(target.id, older.id)).rejects.toThrow("request must be");
  expect(h.unread(target.id)).toBe(true);
});

it("only uses an answer from the calling branch, including its opening message", async () => {
  const h = setup();
  const target = message(h.agent, "news", "a question", 21);
  const root = message(h.agent, "chat", "thread", 22);
  const anchor = message(h.owner, "chat", "answer", 23, reply(root.id));
  const sibling = message(h.owner, "chat", "other", 24, reply(root.id));
  const parent = message(
    h.agent,
    "chat",
    "checking",
    25,
    reply(root.id, anchor.id),
  );
  const answer = message(
    h.owner,
    "chat",
    "confirmed",
    26,
    reply(root.id, parent.id),
  );
  h.store(target, root, anchor, sibling, answer);
  const branch = { channel: "chat", root: anchor.id, sourceRoot: root.id };
  await expect(h.mark(target.id, sibling.id, branch)).rejects.toThrow(
    "request must be",
  );
  await expect(h.mark(target.id, answer.id, branch)).rejects.toThrow(
    "request must be",
  );
  await expect(h.mark(target.id, sibling.id)).rejects.toThrow(
    "request must be",
  );
  expect(h.fetched).not.toContain(target.id);
  h.store(parent);
  await expect(h.mark(target.id, answer.id, branch)).resolves.toBe(
    '{"status":"read"}',
  );
  await expect(h.mark(target.id, anchor.id, branch)).resolves.toBe(
    '{"status":"read"}',
  );
  await expect(
    h.mark(target.id, sibling.id, { channel: "chat", wholeChannel: true }),
  ).resolves.toBe('{"status":"read"}');
});
