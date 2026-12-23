import { expect, it, vi } from "vitest";
import {
  administerMember,
  createMemberAdministration,
} from "../channel-members/administration";
import { createChannelLifecycle } from "./channel-lifecycle";
import type { ReadFilter, RelayEvent } from "./events";
import { PublishRejected } from "./outbox";
import { keypair, signed } from "./testing";

const viewer = keypair(),
  relay = keypair(),
  authority = keypair(),
  member = keypair();
const id = "44444444-4444-4444-8444-444444444444";
const pending = "pending: stored for the channel's membership authority";

/** An open NIP-MA channel: relay metadata and admins, the authority's list. */
function channel(listed: readonly string[]) {
  const events: RelayEvent[] = [
    signed(relay, {
      kind: 39000,
      content: "",
      tags: [
        ["d", id],
        ["t", "stream"],
        ["name", "decided"],
        ["public"],
        ["membership_authority", authority.pubkey],
      ],
    }),
    signed(relay, {
      kind: 39001,
      content: "",
      tags: [
        ["d", id],
        ["p", authority.pubkey, "owner"],
        ...(listed.includes(viewer.pubkey)
          ? [["p", viewer.pubkey, "admin"]]
          : []),
      ],
    }),
    signed(authority, {
      kind: 39002,
      content: "",
      created_at: 1_700_000_100,
      tags: [
        ["d", id],
        ["t", "stream"],
        ["P", authority.pubkey],
        ["valid_until", "1700003700"],
        ["p", authority.pubkey, "", "owner"],
        ...listed.map((key) => [
          "p",
          key,
          "",
          key === viewer.pubkey ? "admin" : "member",
        ]),
      ],
    }),
  ];
  const read = vi.fn(async (filters: readonly ReadFilter[]) =>
    events.filter((event) =>
      filters.some(
        (filter) =>
          filter.kinds?.includes(event.kind) &&
          (!filter.authors || filter.authors.includes(event.pubkey)) &&
          (!filter["#p"] ||
            event.tags.some(
              ([name, value]) =>
                name === "p" && filter["#p"]?.includes(value ?? ""),
            )),
      ),
    ),
  );
  return {
    read,
    common: {
      reader: { read },
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      rosterAuthors: async () => [authority.pubkey],
      canAccess: () => true,
      acceptDiscovery: () => {},
    },
  };
}

const status = (
  lifecycle: ReturnType<typeof createChannelLifecycle>["capability"],
) => lifecycle.joinState(id).status;

/** A lifecycle whose join waits on `answer`, and the signals publish saw. */
function holdingJoin(options: { listed?: () => boolean } = {}) {
  const { read, common } = channel([]);
  const signals: AbortSignal[] = [];
  let answer!: (receipt: string) => void;
  const publish = vi.fn(
    (_event: RelayEvent, signal?: AbortSignal) =>
      new Promise<string>((resolve) => {
        if (signal) signals.push(signal);
        answer = resolve;
      }),
  );
  const owner = createChannelLifecycle({
    ...common,
    writer: { sign: async (template) => signed(viewer, template), publish },
    ...options,
    removed: () => {},
  });
  return {
    owner,
    lifecycle: owner.capability,
    read,
    publish,
    signals,
    answer: (receipt = pending) => answer(receipt),
  };
}

it("reads a pending join as requested, with nothing to confirm, and remembers it for the visit", async () => {
  const { owner, lifecycle, read, publish, answer } = holdingJoin();
  const heard = vi.fn();
  lifecycle.subscribe(heard);
  expect(status(lifecycle)).toBe("idle");
  lifecycle.watchJoin(id);
  lifecycle.join(id);
  expect(status(lifecycle)).toBe("pending");
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  answer();
  await vi.waitFor(() => expect(status(lifecycle)).toBe("requested"));
  const before = read.mock.calls.length;
  await Promise.resolve();
  expect(read.mock.calls.length).toBe(before);
  // Every view of the channel reads this one answer, and hears it change.
  expect(lifecycle.joinState("another-channel").status).toBe("idle");
  expect(heard).toHaveBeenCalled();
  // A second request is not sent while one waits.
  lifecycle.join(id);
  expect(publish).toHaveBeenCalledOnce();
  // A new visit (a switched community or viewer) starts without it.
  owner.clear();
  expect(status(lifecycle)).toBe("idle");
});

it("keeps a failed join's error with the channel, for every view, until the next attempt", async () => {
  const { common } = channel([]);
  const publish = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new PublishRejected("Join refused"))
    .mockResolvedValue(pending);
  const lifecycle = createChannelLifecycle({
    ...common,
    writer: { sign: async (template) => signed(viewer, template), publish },
    removed: () => {},
  }).capability;
  lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(status(lifecycle)).toBe("failed"));
  expect(lifecycle.joinState(id)).toMatchObject({ error: "Join refused" });
  lifecycle.join(id);
  expect(lifecycle.joinState(id)).toEqual({ status: "pending" });
  await vi.waitFor(() => expect(status(lifecycle)).toBe("requested"));
  expect(lifecycle.joinState(id)).toEqual({ status: "requested" });
});

it("remembers a requested join only while a join notice for the channel shows", async () => {
  const { lifecycle, publish, answer } = holdingJoin();
  // The preview and a thread are both open: they agree until both are gone.
  const preview = lifecycle.watchJoin(id);
  const thread = lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  answer();
  await vi.waitFor(() => expect(status(lifecycle)).toBe("requested"));
  thread();
  expect(status(lifecycle)).toBe("requested");
  preview();
  expect(status(lifecycle)).toBe("idle");
  // With no notice showing there is no one to join for.
  lifecycle.join(id);
  expect(status(lifecycle)).toBe("idle");
  expect(publish).toHaveBeenCalledOnce();
});

it("keeps a published join alive when the notice that started it closes, for the notice still watching", async () => {
  const { lifecycle, publish, signals, answer } = holdingJoin();
  const preview = lifecycle.watchJoin(id);
  const thread = lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  // The thread closes after the relay stored the join, before it replied.
  thread();
  expect(signals[0]?.aborted).toBe(false);
  answer();
  await vi.waitFor(() => expect(status(lifecycle)).toBe("requested"));
  expect(publish).toHaveBeenCalledOnce();
  preview();
});

it("cancels a join when its last notice closes, and when the session ends", async () => {
  const gone = holdingJoin();
  const only = gone.lifecycle.watchJoin(id);
  gone.lifecycle.join(id);
  await vi.waitFor(() => expect(gone.publish).toHaveBeenCalledOnce());
  only();
  expect(gone.signals[0]?.aborted).toBe(true);
  expect(status(gone.lifecycle)).toBe("idle");
  // A reply that arrives later changes nothing.
  gone.answer();
  await Promise.resolve();
  expect(status(gone.lifecycle)).toBe("idle");

  const ended = holdingJoin();
  ended.lifecycle.watchJoin(id);
  ended.lifecycle.join(id);
  await vi.waitFor(() => expect(ended.publish).toHaveBeenCalledOnce());
  ended.owner.dispose();
  expect(ended.signals[0]?.aborted).toBe(true);
});

it("cancels a join before it is published when its last notice closes", async () => {
  const { common } = channel([]);
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async () => pending);
  const lifecycle = createChannelLifecycle({
    ...common,
    writer: { sign, publish },
    removed: () => {},
  }).capability;
  const only = lifecycle.watchJoin(id);
  lifecycle.join(id);
  only();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(publish).not.toHaveBeenCalled();
  expect(status(lifecycle)).toBe("idle");
});

it("offers Join again once the authority approved the request and later removed the viewer", async () => {
  let listed = false;
  const { owner, lifecycle, publish, answer } = holdingJoin({
    listed: () => listed,
  });
  lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  answer();
  await vi.waitFor(() => expect(status(lifecycle)).toBe("requested"));
  // Approved: discovery lists the viewer, so the request is settled.
  listed = true;
  owner.discovered();
  expect(status(lifecycle)).toBe("idle");
  // Removed later, while a notice for the channel is still open.
  listed = false;
  owner.discovered();
  expect(status(lifecycle)).toBe("idle");
});

it("ignores a join's late receipt once approval was seen, even after the viewer was removed again", async () => {
  let listed = false;
  const { owner, lifecycle, publish, answer } = holdingJoin({
    listed: () => listed,
  });
  lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  // Approval is discovered while the join is still waiting for its receipt.
  listed = true;
  owner.discovered();
  expect(status(lifecycle)).toBe("idle");
  // Then the viewer is removed again, before the receipt arrives.
  listed = false;
  owner.discovered();
  answer();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Its receipt answers a request that was decided: no receipt, Join again.
  expect(status(lifecycle)).toBe("idle");
  lifecycle.join(id);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  expect(status(lifecycle)).toBe("pending");
});

it("lets Join send a new request while a run that approval superseded is still in flight", async () => {
  let listed = false;
  const { owner, lifecycle, publish, answer } = holdingJoin({
    listed: () => listed,
  });
  lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  // Approval is discovered while the join is still waiting for its receipt.
  listed = true;
  owner.discovered();
  expect(status(lifecycle)).toBe("idle");
  // Then the viewer is removed again, before the receipt arrives.
  listed = false;
  owner.discovered();
  // Join is offered again and is not a dead click: it starts a fresh run,
  // once the superseded one is over.
  lifecycle.join(id);
  expect(status(lifecycle)).toBe("pending");
  expect(publish).toHaveBeenCalledOnce();
  // The old receipt answers a request that was decided: it stores nothing.
  answer();
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  expect(status(lifecycle)).toBe("pending");
  // A run that is not superseded still blocks a second Join.
  lifecycle.join(id);
  expect(publish).toHaveBeenCalledTimes(2);
  // Only the new run's own receipt is stored.
  answer();
  await vi.waitFor(() => expect(status(lifecycle)).toBe("requested"));
});

it("never sends a queued Join that approval superseded while it waited", async () => {
  let listed = false;
  const { owner, lifecycle, publish, answer } = holdingJoin({
    listed: () => listed,
  });
  const discover = (now: boolean) => {
    listed = now;
    owner.discovered();
  };
  lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  // Approval supersedes the first run; after a removal, Join queues a
  // replacement behind it.
  discover(true);
  discover(false);
  lifecycle.join(id);
  // A second grant supersedes the queued replacement, and is removed again
  // before the first run's receipt arrives.
  discover(true);
  discover(false);
  answer();
  // The queued Join was decided while it waited: once the first run is over,
  // it is never published.
  for (let turn = 0; turn < 20; turn++)
    await new Promise((resolve) => setTimeout(resolve, 0));
  expect(publish).toHaveBeenCalledOnce();
  expect(status(lifecycle)).toBe("idle");
  // Join is offered again and sends a fresh request, whose receipt is stored.
  lifecycle.join(id);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  answer();
  await vi.waitFor(() => expect(status(lifecycle)).toBe("requested"));
});

it("never publishes a Join that approval superseded while it was being signed", async () => {
  let listed = false;
  const { common } = channel([]);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) => {
    await paused;
    return signed(viewer, template);
  });
  const publish = vi.fn(async () => pending);
  const owner = createChannelLifecycle({
    ...common,
    writer: { sign, publish },
    listed: () => listed,
    removed: () => {},
  });
  const lifecycle = owner.capability;
  lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(sign).toHaveBeenCalledOnce());
  // A grant and a removal are discovered while the Join is being signed.
  listed = true;
  owner.discovered();
  listed = false;
  owner.discovered();
  resume();
  // The decided Join is never sent, and Join is offered again.
  await vi.waitFor(() => expect(status(lifecycle)).toBe("idle"));
  for (let turn = 0; turn < 20; turn++)
    await new Promise((resolve) => setTimeout(resolve, 0));
  expect(publish).not.toHaveBeenCalled();
  lifecycle.join(id);
  await vi.waitFor(() => expect(status(lifecycle)).toBe("requested"));
  expect(publish).toHaveBeenCalledOnce();
});

it("drops a failed join's error once approval is seen, so a later removal does not bring it back", async () => {
  let listed = false;
  const { common } = channel([]);
  const owner = createChannelLifecycle({
    ...common,
    writer: {
      sign: async (template) => signed(viewer, template),
      publish: async () => {
        throw new PublishRejected("Join refused");
      },
    },
    listed: () => listed,
    removed: () => {},
  });
  const lifecycle = owner.capability;
  lifecycle.watchJoin(id);
  lifecycle.join(id);
  await vi.waitFor(() => expect(status(lifecycle)).toBe("failed"));
  listed = true;
  owner.discovered();
  expect(status(lifecycle)).toBe("idle");
  listed = false;
  owner.discovered();
  expect(status(lifecycle)).toBe("idle");
});

it("reads a pending member change as requested, clearing an earlier failure", async () => {
  const { common } = channel([viewer.pubkey, member.pubkey]);
  const publish = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new PublishRejected("refused"))
    .mockResolvedValue(pending);
  const admin = createMemberAdministration({
    ...common,
    writer: { sign: async (template) => signed(viewer, template), publish },
  }).capability;
  await admin.refresh(id);
  const removal = {
    pubkey: member.pubkey,
    expectedRole: "member",
    role: "remove",
  } as const;
  await admin.run(id, removal).catch(() => {});
  expect(admin.snapshot(id).error).toBeTruthy();
  await admin.run(id, removal);
  expect(admin.snapshot(id)).toMatchObject({
    status: "ready",
    operation: { status: "requested" },
  });
  expect(admin.snapshot(id).error).toBeUndefined();
});

it("gives callers that need a change applied a reason for a requested one", async () => {
  const { common } = channel([viewer.pubkey, member.pubkey]);
  const admin = createMemberAdministration({
    ...common,
    writer: {
      sign: async (template) => signed(viewer, template),
      publish: async () => pending,
    },
  }).capability;
  await expect(
    administerMember(admin, id, member.pubkey, (role) =>
      role ? { expectedRole: role, role: "remove" } : undefined,
    ),
  ).resolves.toEqual({
    status: "requested",
    error: "Requested; the channel's membership authority decides.",
  });
});
