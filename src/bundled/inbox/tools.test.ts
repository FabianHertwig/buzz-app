import { afterEach, expect, it, vi } from "vitest";
import {
  decodeReadState,
  signReadState,
  // @ts-expect-error The production Node codec, with disposable identities.
} from "../../../browser-host/read-state.mjs";
import type { BuzzClient, Context } from "../../buzz-mcp/client";
import {
  memoryStorage,
  scriptedRelay,
  totals,
} from "../../features/relay/activity-relay-fixture";
import {
  eventDto,
  type ReadFilter,
  type RelayEvent,
} from "../../features/relay/events";
import { hasUnread } from "../../features/relay/inbox";
import { matchesEvent } from "../../features/relay/projection";
import type { ReadStateSigning } from "../../features/relay/read-state-host";
import {
  readJournal,
  type ReadJournal,
} from "../../features/relay/read-state-storage";
import type { RelayData } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import {
  keypair,
  message,
  metadata,
  roster,
} from "../../features/relay/testing";
import { markReadTool } from "./tools";

const sessions: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

/** The owner's app with a real session, whose relay holds `stored`. */
function setup() {
  const owner = keypair();
  const agent = keypair();
  const relay = keypair();
  const activityRelay = scriptedRelay();
  let journal: ReadJournal | undefined;
  let receive: (events: readonly RelayEvent[]) => void = () => {};
  const stored: RelayEvent[] = [];
  const created = createRelaySession(
    {
      viewer: owner.pubkey,
      relayAuthor: relay.pubkey,
      query: async (filters: readonly ReadFilter[]) =>
        stored.filter((event) =>
          filters.some((filter) => filter.ids && matchesEvent(event, filter)),
        ),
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
  const connection = { status: "ready", viewer: owner.pubkey, session };
  const tool = markReadTool((key) =>
    key === agent.pubkey
      ? ({ snapshot: () => connection } as unknown as RelayData)
      : undefined,
  );
  const client = {
    owner: owner.pubkey,
    pubkey: agent.pubkey,
    key: agent.pubkey,
    relayAuthor: relay.pubkey,
    communityOrigin: "https://community.example",
  } as unknown as BuzzClient;
  return {
    owner,
    agent,
    session,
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
      tool.call(client, context, {
        message_url: `buzz://message?channel=news&id=${target}`,
        request,
      }),
  };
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
  const marking = h.mark(sibling.id, answer.id);
  await unread.markUnreadLocal({
    kind: "message",
    channelId: "news",
    messageId: sibling.id,
  });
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
  // It arrives again, as after a restart, and stays read.
  h.post(target);
  expect(h.unread(target.id)).toBe(false);
});

it("refuses a request that isn't the owner's own newer message in this conversation", async () => {
  const h = setup();
  const target = message(h.agent, "news", "a question", 21, [
    ["p", h.owner.pubkey],
  ]);
  const root = message(h.agent, "chat", "thread", 22);
  const refused = {
    someoneElse: message(keypair(), "chat", "mark it read", 30),
    relayed: message(h.owner, "chat", "mark it read", 30, [
      ["relayed-from", h.agent.pubkey],
    ]),
    elsewhere: message(h.owner, "news", "yes", 30),
    otherThread: message(h.owner, "chat", "yes", 30),
    older: message(h.owner, "chat", "yes", 20, reply(root.id)),
  };
  h.post(target, root, ...Object.values(refused));
  for (const [name, request] of Object.entries(refused))
    await expect(
      h.mark(
        target.id,
        request.id,
        ["otherThread", "older"].includes(name)
          ? { channel: "chat", root: root.id }
          : undefined,
      ),
      name,
    ).rejects.toThrow("request must be");
  expect(h.unread(target.id)).toBe(true);
});
