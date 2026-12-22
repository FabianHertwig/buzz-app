import { afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import { eventDto } from "./events";
import type { LiveCallbacks } from "./live";
import type { OutgoingEvent } from "./outbox";
import type { SavedHead } from "./persistence";
import { USER_STATUS_KIND } from "./user-status";
import {
  bounds,
  completeHeads,
  flush,
  keypair,
  message,
  metadata,
  roster,
  scriptedTransport,
  signed,
} from "./testing";

const owners = new Set<ReturnType<typeof createRelaySession>>();
afterEach(() => {
  for (const owner of owners) owner.dispose();
  owners.clear();
});

/** A session whose saved outbox holds one reaction to a message it has not
 * seen. `cache` is what the device cache holds, restored once the channel's
 * roster arrives; `ensure: false` leaves the channel's window unopened. */
async function setup(
  saved?: (
    reaction: ReturnType<typeof signed>,
    viewer: ReturnType<typeof keypair>,
  ) => OutgoingEvent[],
  config: {
    cache?: (
      target: ReturnType<typeof message>,
      relay: ReturnType<typeof keypair>,
    ) => SavedHead[];
    ensure?: boolean;
    /** Runs as the cache's saved profiles are checked, just before its
     * events reach the views that restore them. */
    beforeRestore?: () => void;
  } = {},
) {
  const viewer = keypair(),
    peer = keypair(),
    relay = keypair();
  const channel = "general";
  const target = message(peer, channel, "Hello", 1_700_000_100);
  const reaction = signed(viewer, {
    kind: 7,
    content: "👍",
    created_at: 1_700_000_200,
    tags: [
      ["e", target.id],
      ["h", channel],
    ],
  });
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession(
    {
      ...wire.transport,
      verifyStored: async (values) => {
        if (!values.length) config.beforeRestore?.();
        return values.map((value) =>
          eventDto(JSON.parse(JSON.stringify(value))),
        );
      },
      writer: {
        sign: async (template) => signed(viewer, template),
        publish: async () => undefined as never,
      },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      ...(config.cache
        ? {
            prepared: true,
            persistence: {
              read: async () => config.cache?.(target, relay) ?? [],
              write: async () => {},
              remove: async () => {},
              retain: async () => {},
              clear: async () => {},
              close() {},
            },
          }
        : {}),
      outboxStorage: {
        load: async () =>
          saved?.(reaction, viewer) ?? [
            { event: reaction, signed: reaction, delivery: "accepted" },
          ],
        save() {},
      },
    },
  );
  owners.add(owner);
  const { session } = owner;
  if (config.ensure !== false) session.channels.ensure(channel);
  live.receive([roster(relay, channel, [viewer.pubkey, peer.pubkey], 1)]);
  await flush();
  await session.outbox?.ready();
  return {
    owner,
    session,
    live,
    wire,
    relay,
    viewer,
    peer,
    channel,
    target,
    reaction,
  };
}

it("updates a restored write across access changes and a session switch", async () => {
  let own!: OutgoingEvent;
  const { owner, session, live, relay, peer, viewer, channel } = await setup(
    (_, viewer) => {
      const event = message(viewer, "general", "Saved draft", 1_700_000_300);
      own = { event, signed: event, delivery: "failed" };
      return [own];
    },
    { ensure: false },
  );
  const filters = [{ kinds: [9], "#h": [channel], limit: 20 }];
  const view = session.observe(filters);
  const rows = view.snapshot().events;
  expect(rows.map(({ id }) => id)).toEqual([own.event.id]);

  live.receive([roster(relay, "elsewhere", [peer.pubkey], 2)]);
  expect(view.snapshot().events).toBe(rows);
  live.receive([roster(relay, channel, [peer.pubkey], 2)]);
  expect(view.snapshot().events).toEqual([]);
  live.receive([roster(relay, channel, [viewer.pubkey, peer.pubkey], 3)]);
  expect(view.snapshot().events.map(({ id }) => id)).toEqual([own.event.id]);

  owner.dispose();
  owners.delete(owner);
  const next = await setup(() => [], { ensure: false });
  const nextView = next.session.observe(filters);
  expect(nextView.snapshot().events).toEqual([]);
  const messageInNextSession = message(next.peer, channel, "New session", 10);
  next.live.receive([messageInNextSession]);
  expect(nextView.snapshot().events.map(({ id }) => id)).toEqual([
    messageInNextSession.id,
  ]);
});

it("hides a restored write when a complete channel list closes unknown access", async () => {
  const { session, wire, relay, viewer, peer, channel } = await setup(
    (_, writer) => {
      const event = message(writer, "elsewhere", "Saved draft", 1_700_000_300);
      return [{ event, signed: event, delivery: "failed" }];
    },
    { ensure: false },
  );
  const filters = [{ kinds: [9], "#h": ["elsewhere"], limit: 20 }];
  expect(session.observe(filters).snapshot().events).toHaveLength(1);

  session.channels.ensureList();
  await flush();
  wire
    .next()
    .respond([
      roster(relay, channel, [viewer.pubkey, peer.pubkey], 2),
      metadata(relay, channel, channel),
    ]);
  await flush();
  expect(session.outbox?.snapshot()).toHaveLength(1);
  expect(session.observe(filters).snapshot().events).toEqual([]);
});

it("shows a saved reaction once its target arrives, and not before", async () => {
  const { session, live, relay, peer, target, reaction, channel } =
    await setup();
  const observed = session.observe([
    { kinds: [7], "#h": [channel], limit: 20 },
  ]);

  // Without its target the reaction has no known channel to be shown in,
  // and other traffic in the channel does not give it one.
  expect(observed.snapshot().events).toEqual([]);
  live.receive([message(peer, channel, "Before", 1_700_000_150)]);
  await flush();
  expect(observed.snapshot().events).toEqual([]);

  live.receive([target]);
  await flush();
  expect(observed.snapshot().events).toMatchObject([{ id: reaction.id }]);
  live.receive([message(peer, channel, "After", 1_700_000_250)]);
  await flush();
  expect(observed.snapshot().events).toMatchObject([{ id: reaction.id }]);

  // The viewer leaves the channel: nothing of it is shown any more.
  live.receive([roster(relay, channel, [], 2)]);
  expect(observed.snapshot().events).toEqual([]);
});

it("shows a saved reaction when a status expiry subscriber admits its target during a typing pulse", async () => {
  const { owner, session, live, viewer, peer, target, reaction, channel } =
    await setup();
  vi.useFakeTimers();
  try {
    const now = 1_800_000_000;
    vi.setSystemTime(now * 1_000);
    const observed = session.observe([{ kinds: [7], limit: 20 }]);
    const seen: string[][] = [];
    observed.subscribe(() => {
      seen.push(observed.snapshot().events.map((event) => event.id));
    });
    live.receive([
      signed(viewer, {
        kind: USER_STATUS_KIND,
        content: "Working",
        created_at: now,
        tags: [
          ["d", "general"],
          ["expiration", String(now + 1)],
        ],
      }),
    ]);
    expect(session.statuses.snapshot().get(viewer.pubkey)?.text).toBe(
      "Working",
    );
    expect(observed.snapshot().events).toEqual([]);
    session.statuses.subscribe(() => live.receive([target]));

    // Move the clock without firing the expiry timer. The pulse must still
    // let the status store expire the status and deliver its notification.
    vi.setSystemTime((now + 1) * 1_000);
    live.receive([
      signed(peer, {
        kind: 20002,
        content: "",
        created_at: now + 1,
        tags: [["h", channel]],
      }),
    ]);
    expect(session.statuses.snapshot().has(viewer.pubkey)).toBe(false);
    expect(seen).toEqual([[reaction.id]]);
  } finally {
    owner.dispose();
    owners.delete(owner);
    vi.useRealTimers();
  }
});

it("shows a saved reaction on a window the channel store loads, after an earlier read of the local writes", async () => {
  const { session, wire, relay, channel, target, reaction } = await setup();
  const observed = session.observe([
    { kinds: [7], "#h": [channel], limit: 20 },
  ]);
  // This reads the local writes while the reaction's target is unknown.
  expect(observed.snapshot().events).toEqual([]);

  // The store, not a session accept, brings the target in with the window.
  completeHeads(wire, relay, [target]);
  await flush();

  const row = session.channels
    .window(channel)
    .rows.find((item) => item.id === target.id);
  expect(
    row?.reactions.flatMap((item) => item.events.map((e) => e.id)),
  ).toEqual([reaction.id]);
  expect(observed.snapshot().events).toMatchObject([{ id: reaction.id }]);
});

it("counts a failed reaction deletion for its message as soon as the reaction loads", async () => {
  let deletion!: OutgoingEvent;
  const { session, live, target, reaction } = await setup((saved, viewer) => {
    const event = signed(viewer, {
      kind: 5,
      content: "",
      created_at: 1_700_000_300,
      tags: [["e", saved.id]],
    });
    deletion = { event, signed: event, delivery: "failed" };
    return [deletion];
  });
  const pending = () =>
    session.messages.unconfirmedReactions(
      session.outbox?.snapshot() ?? [],
      target.id,
    );
  // The deleted reaction is not loaded, so its message is unknown.
  expect(pending()).toEqual([]);

  // In the same task: no microtask runs between the load and the next read.
  live.receive([target, reaction]);
  expect(pending().map((item) => item.event.id)).toEqual([deletion.event.id]);
});

it("counts a failed reaction deletion once unread restores the reaction's target from the device cache", async () => {
  let deletion!: OutgoingEvent;
  const { session, wire, relay, viewer, peer, channel, reaction, target } =
    await setup(
      (saved, owner) => {
        const event = signed(owner, {
          kind: 5,
          content: "",
          created_at: 1_700_000_300,
          tags: [["e", saved.id]],
        });
        deletion = { event, signed: event, delivery: "failed" };
        return [
          { event: saved, signed: saved, delivery: "accepted" },
          deletion,
        ];
      },
      {
        ensure: false,
        beforeRestore: () => void ids(),
        cache: (head, authority) => [
          {
            channelId: "general",
            savedAt: Date.now(),
            events: [
              head,
              bounds(authority, "general", "head", {
                has_more: false,
                next_cursor: null,
              }),
            ],
            profiles: [],
          },
        ],
      },
    );
  const pending = () =>
    session.messages.unconfirmedReactions(
      session.outbox?.snapshot() ?? [],
      target.id,
    );
  // The channel list's read confirms the channel, which restores its cache.
  session.channels.ensureList();
  await flush();
  const ids = () => pending().map((item) => item.event.id);
  // The saved reaction names its message, but its channel is not known yet,
  // so the deletion's target is not a loaded reaction.
  expect(ids()).toEqual([reaction.id]);
  wire
    .next()
    .respond([
      roster(relay, channel, [viewer.pubkey, peer.pubkey], 2),
      metadata(relay, channel, channel),
    ]);
  await flush();
  await flush();
  expect(ids()).toEqual([reaction.id, deletion.event.id]);
});

it("stops counting a failed reaction deletion when a thread view drops its unadmitted target", async () => {
  let deletion!: OutgoingEvent;
  const { session, wire, relay, channel, target, reaction } = await setup(
    (saved, owner) => {
      const event = signed(owner, {
        kind: 5,
        content: "",
        created_at: 1_700_000_300,
        tags: [["e", saved.id]],
      });
      deletion = { event, signed: event, delivery: "failed" };
      return [{ event: saved, signed: saved, delivery: "accepted" }, deletion];
    },
  );
  const ids = () =>
    session.messages
      .unconfirmedReactions(session.outbox?.snapshot() ?? [], target.id)
      .map((item) => item.event.id);
  const view = session.thread(channel, target.id, { exact: true });
  const loading = view.refresh();
  completeHeads(wire, relay);
  await flush();
  const [targetRead, overlayRead] = wire.pending.splice(0);
  // The target is read but not admitted until its overlays are, and the
  // thread holds it for a deletion to resolve against.
  targetRead?.respond([target]);
  await flush();
  expect(ids()).toEqual([reaction.id, deletion.event.id]);

  overlayRead?.fail(new Error("Relay read failed"));
  await loading;
  expect(ids()).toEqual([reaction.id]);
});
