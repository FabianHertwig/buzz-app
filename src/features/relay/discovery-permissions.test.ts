import { expect, it } from "vitest";
import { DiscoveryState } from "./discovery";
import { eventDto } from "./events";
import { keypair, metadata, signed } from "./testing";
import { SOLO_LABEL } from "../solo/labels";

const relay = keypair(),
  viewer = keypair();
const id = "permissions";
const roster = (role: string, time: number) =>
  signed(relay, {
    kind: 39002,
    content: "",
    created_at: time,
    tags: [
      ["d", id],
      ["p", viewer.pubkey, "", role],
    ],
  });
const details = (role: string, time: number) =>
  metadata(relay, id, "Updates", time, [
    ["public"],
    ["t", "stream"],
    ["join_role", role],
  ]);

it("keeps public Solo visitors read-only without membership and revokes their access when made private", () => {
  const owner = keypair();
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  const chat = (visibility: "public" | "private", time: number) =>
    metadata(relay, id, "Planning", time, [
      [visibility],
      ["t", "stream"],
      ["t", SOLO_LABEL],
      ["P", owner.pubkey],
      ["join_role", "guest"],
    ]);
  state.accept(chat("private", 1));
  expect(state.get(id)).toBeUndefined();
  state.accept(chat("public", 2));
  expect(state.get(id)).toMatchObject({
    channelType: "solo",
    readOnly: true,
    joinRole: "guest",
    creator: owner.pubkey,
  });
  expect(state.canAccess(id)).toBe(true);
  expect(state.canWrite(id)).toBe(false);
  expect(state.canParticipate(id)).toBe(false);
  expect(state.channels()).toEqual([]);
  state.accept(chat("private", 3));
  expect(state.canAccess(id)).toBe(false);
  expect(state.get(id)).toBeUndefined();
  state.accept(chat("public", 2));
  expect(state.canAccess(id)).toBe(false);
});

it("keeps a guest joined and readable across admission-default changes until explicitly promoted", () => {
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  state.accept(details("guest", 10));
  state.accept(roster("guest", 10));
  expect(state.channels()).toHaveLength(1);
  expect(state.get(id)).toMatchObject({
    viewerMembership: { pubkey: viewer.pubkey, joined: true },
    viewerRole: "guest",
    joinRole: "guest",
    readOnly: true,
  });
  expect(state.canAccess(id)).toBe(true);
  expect(state.canParticipate(id)).toBe(true);
  expect(state.canWrite(id)).toBe(false);
  expect(state.suspend(id)).toBe(false);
  // Unchanged signed state reads as the same summary; new metadata does not.
  const guest = state.get(id);
  expect(state.get(id)).toBe(guest);
  state.accept(details("member", 20));
  expect(state.get(id)).not.toBe(guest);
  expect(state.get(id)).toMatchObject({
    viewerRole: "guest",
    joinRole: "member",
    readOnly: true,
  });
  expect(state.canWrite(id)).toBe(false);
  state.accept(roster("member", 20));
  expect(state.get(id)?.readOnly).toBeUndefined();
  expect(state.canWrite(id)).toBe(true);
  state.accept(roster("guest", 30));
  expect(state.canWrite(id)).toBe(false);
  state.accept(roster("member", 20));
  expect(state.canWrite(id)).toBe(false);
});

it.each(["owner", "admin", "member", "bot"])(
  "preserves an existing %s's writing access when the default becomes guest",
  (role) => {
    const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
    state.accept(details("member", 10));
    state.accept(roster(role, 10));
    state.accept(details("guest", 20));
    expect(state.get(id)).toMatchObject({
      viewerRole: role,
      joinRole: "guest",
    });
    expect(state.get(id)?.readOnly).toBeUndefined();
    expect(state.canWrite(id)).toBe(true);
  },
);

it("does not turn a public nonmember or cached guest into a writer", () => {
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  state.accept(details("member", 10));
  expect(state.canWrite(id)).toBe(false);
  state.accept(roster("guest", 10), true);
  expect(state.canWrite(id)).toBe(false);
  expect(state.get(id)).toMatchObject({
    cached: true,
    readOnly: true,
    viewerRole: "guest",
  });
  state.accept(roster("guest", 10));
  expect(state.get(id)?.cached).toBeUndefined();
  expect(state.canWrite(id)).toBe(false);
});

it.each(["guest", "member"])(
  "restores only public reading after a %s leaves, requiring fresh metadata without restoring membership",
  (role) => {
    const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
    const publicMetadata = details("guest", 10);
    const membership = roster(role, 10);
    state.accept(publicMetadata);
    state.accept(membership);
    state.deny(id);
    expect(state.canAccess(id)).toBe(false);
    const fresh = eventDto(publicMetadata);
    expect(fresh).not.toBe(publicMetadata);
    expect(fresh.id).toBe(publicMetadata.id);
    state.resumeAccepted(id, [fresh]);
    expect(state.canAccess(id)).toBe(true);
    expect(state.canParticipate(id)).toBe(false);
    expect(state.canWrite(id)).toBe(false);
    state.accept(membership); // Replaying the retained roster is not a promotion.
    expect(state.canParticipate(id)).toBe(false);
    state.accept(
      metadata(relay, id, "Private", 20, [["private"], ["t", "stream"]]),
    );
    expect(state.canAccess(id)).toBe(false);
    state.resumeAccepted(id, [publicMetadata]); // An older public snapshot cannot reopen it.
    expect(state.canAccess(id)).toBe(false);
    state.resumeAccepted(id, [
      metadata(viewer, id, "Forged", 30, [["public"], ["t", "stream"]]),
    ]);
    expect(state.canAccess(id)).toBe(false);
    const reopened = details("guest", 30);
    state.accept(reopened);
    state.resumeAccepted(id, [reopened]);
    expect(state.canAccess(id)).toBe(true);
    expect(state.canParticipate(id)).toBe(false);
    state.deny(id);
    expect(state.canAccess(id)).toBe(false);
    state.resumeAccepted(id, [reopened]);
    state.denyAll();
    expect(state.canAccess(id)).toBe(false);
    state.accept(roster("member", 40));
    expect(state.canWrite(id)).toBe(true);
  },
);

it("does not grant writing through a contradictory duplicate guest entry", () => {
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  state.accept(details("member", 10));
  state.accept(
    signed(relay, {
      kind: 39002,
      content: "",
      tags: [
        ["d", id],
        ["p", viewer.pubkey, "", "member"],
        ["p", viewer.pubkey, "", "guest"],
      ],
    }),
  );
  expect(state.get(id)).toMatchObject({ viewerRole: "guest", readOnly: true });
  expect(state.canWrite(id)).toBe(false);
});

it("uses the newest signed roster for membership and roles", () => {
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  state.accept(details("member", 10));
  state.accept(roster("member", 10));
  const members = state.get(id)?.members;
  expect(members).toEqual([viewer.pubkey]);
  expect(state.get(id)?.members).toBe(members);
  const other = keypair().pubkey;
  state.accept(
    signed(relay, {
      kind: 39002,
      content: "",
      created_at: 20,
      tags: [
        ["d", id],
        ["p", viewer.pubkey, "", "admin"],
        ["p", other, "", "member"],
      ],
    }),
  );
  expect(state.get(id)).toMatchObject({
    members: [viewer.pubkey, other].sort(),
    viewerRole: "admin",
  });
  expect(state.canWrite(id)).toBe(true);

  state.accept(
    signed(relay, {
      kind: 39002,
      content: "",
      created_at: 30,
      tags: [
        ["d", id],
        ["p", other, "", "member"],
      ],
    }),
  );
  state.accept(roster("member", 10));
  expect(state.canAccess(id)).toBe(false);
  expect(state.canParticipate(id)).toBe(false);
  expect(state.canWrite(id)).toBe(false);
  expect(state.get(id)).toBeUndefined();

  state.accept(roster("member", 40));
  expect(state.canWrite(id)).toBe(true);
  expect(state.get(id)?.viewerMembership?.joined).toBe(true);
});

it("distinguishes posting-only members from readers across a role-only change", () => {
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  state.accept(details("member", 10));
  const other = keypair().pubkey;
  for (const role of ["writer", "guest"]) {
    state.accept(
      signed(relay, {
        kind: 39002,
        content: "",
        created_at: role === "writer" ? 20 : 30,
        tags: [
          ["d", id],
          ["p", viewer.pubkey, "", "owner"],
          ["p", other, "", role],
        ],
      }),
    );
    const chat = state.get(id);
    expect(chat?.members).toEqual([viewer.pubkey, other].sort());
    expect(chat?.readers ?? chat?.members).toEqual(
      role === "writer" ? [viewer.pubkey] : chat?.members,
    );
  }
});

it("lists roster owners from the signed role hints", () => {
  const owner = keypair(),
    admin = keypair();
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  state.accept(details("member", 10));
  state.accept(
    signed(relay, {
      kind: 39002,
      content: "",
      created_at: 10,
      tags: [
        ["d", id],
        ["p", owner.pubkey, "", "owner"],
        ["p", admin.pubkey, "", "admin"],
        ["p", "not-a-key", "", "owner"],
        ["p", viewer.pubkey, "", "owner"],
      ],
    }),
  );
  expect(state.get(id)?.owners).toEqual([owner.pubkey, viewer.pubkey].sort());
});

it("reuses the readable channels until a change", () => {
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  const rosterEvent = roster("member", 10);
  const detailsEvent = details("member", 10);
  state.accept(detailsEvent);
  state.accept(rosterEvent);
  const readable = state.readable();
  expect(readable.map((channel) => channel.id)).toEqual([id]);
  // Catch-up hands the same events back.
  state.accept(detailsEvent);
  state.accept(rosterEvent);
  expect(state.readable()).toBe(readable);
  state.accept(roster("guest", 11));
  expect(state.readable()).not.toBe(readable);
  expect(state.readable()[0]).toMatchObject({ viewerRole: "guest" });
  state.deny(id);
  expect(state.readable()).toEqual([]);
  state.start({ id: "started", name: "Started", members: [] });
  expect(state.readable().map((channel) => channel.id)).toEqual(["started"]);
  state.abandon("started");
  expect(state.readable()).toEqual([]);
});

// Thread tabs read any confirmed listed channel without checking its members
// again (useConversationTabs), so the joined list must never hold a preview.
it.each([
  { name: "live", cached: false },
  { name: "saved", cached: true },
])(
  "serves a $name public channel the viewer has not joined through get() alone",
  ({ cached }) => {
    const viewer = keypair(),
      relay = keypair();
    const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
    const open = (id: string) =>
      state.accept(
        signed(relay, {
          kind: 39000,
          content: "",
          tags: [["d", id], ["name", id], ["public"]],
        }),
        cached,
      );
    // One preview has no roster yet; the other's roster names someone else.
    open("unlisted");
    open("others");
    state.accept(
      signed(relay, {
        kind: 39002,
        content: "",
        tags: [
          ["d", "others"],
          ["p", keypair().pubkey],
        ],
      }),
      cached,
    );
    for (const id of ["unlisted", "others"]) {
      expect(state.get(id)).toMatchObject({ id, readOnly: true });
      expect(state.readable().map((channel) => channel.id)).not.toContain(id);
      expect(state.channels().map((channel) => channel.id)).not.toContain(id);
    }

    // Joining lists it.
    state.accept(
      signed(relay, {
        kind: 39002,
        content: "",
        created_at: 1_800_000_000,
        tags: [
          ["d", "others"],
          ["p", viewer.pubkey],
        ],
      }),
    );
    expect(state.readable().map((channel) => channel.id)).toEqual(["others"]);
  },
);
