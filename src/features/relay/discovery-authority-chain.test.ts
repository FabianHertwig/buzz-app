import { describe, expect, it } from "vitest";
import { DiscoveryState } from "./discovery";
import type { RelayEvent } from "./events";
import { keypair, signed } from "./testing";

// NIP-MA "Changing authorities": a channel's authority moves only through
// signed lists. The cases follow the spec's examples 15–26.
const viewer = keypair(),
  relay = keypair(),
  creator = keypair(),
  first = keypair(),
  next = keypair(),
  owner = keypair(),
  stranger = keypair();
type Key = ReturnType<typeof keypair>;
const channel = "44444444-4444-4444-8444-444444444444";
const community = "55555555-5555-4555-8555-555555555555";
const T = 1_700_000_000;

/** The relay-signed kind:39000, naming `named` as authority, or none. */
const metadata = (named?: Key, created_at = T): RelayEvent =>
  signed(relay, {
    kind: 39000,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["name", "managed"],
      ["private"],
      ["t", "stream"],
      ["P", creator.pubkey],
      ...(named ? [["membership_authority", named.pubkey]] : []),
      ["community", community],
    ],
  });
/** A kind:39002 with the viewer as a member, `owners` as owners, and an
 * optional `membership_authority` (a key, or "none"). */
const list = (
  signer: Key,
  created_at: number,
  authority?: Key | "none",
  owners: readonly Key[] = [creator],
): RelayEvent =>
  signed(signer, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", creator.pubkey],
      ["community", community],
      ["valid_until", String(created_at + 3600)],
      ...(authority
        ? [
            [
              "membership_authority",
              authority === "none" ? "none" : authority.pubkey,
            ],
          ]
        : []),
      ...owners.map(({ pubkey }) => ["p", pubkey, "", "owner"]),
      ["p", viewer.pubkey, "", "member"],
    ],
  });
const discovery = () =>
  new DiscoveryState(viewer.pubkey, relay.pubkey, undefined, true);
const current = (state: DiscoveryState) => state.rosterVersion(channel)?.id;

describe("a channel's authority chain", () => {
  it("follows the authority's handoff to the next key", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    const handoff = list(first, T + 20, next);
    state.accept(handoff);
    expect(current(state)).toBe(handoff.id);
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
    expect(state.authorized(channel)).toBe(true);
    // Until the next authority publishes, reads still find the handoff.
    expect(state.rosterSigners([channel]).sort()).toEqual(
      [first.pubkey, next.pubkey].sort(),
    );
    state.accept(list(first, T + 30));
    state.accept(list(next, T + 15));
    expect(current(state)).toBe(handoff.id);
    const latest = list(next, T + 40);
    state.accept(latest);
    expect(current(state)).toBe(latest.id);
    expect(state.rosterSigners([channel])).toEqual([next.pubkey]);
  });

  it("hands a channel back to the relay on a handoff to none", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    const handoff = list(first, T + 20, "none");
    state.accept(handoff);
    expect(state.get(channel)?.membershipAuthority).toBeUndefined();
    expect(state.authorized(channel)).toBe(true);
    state.accept(list(relay, T + 15));
    state.accept(list(first, T + 30));
    expect(current(state)).toBe(handoff.id);
    const relayList = list(relay, T + 40);
    state.accept(relayList);
    expect(current(state)).toBe(relayList.id);
  });

  it("takes an owner's upgrade while the relay holds the channel", () => {
    const state = discovery();
    state.accept(metadata());
    state.accept(list(relay, T + 10, undefined, [creator, owner]));
    // An ordinary channel's reads ask only the relay.
    expect(state.rosterSigners([channel])).toEqual([relay.pubkey]);
    state.accept(list(stranger, T + 20, next));
    expect(state.get(channel)?.membershipAuthority).toBeUndefined();
    const upgrade = list(owner, T + 30, next);
    state.accept(upgrade);
    expect(current(state)).toBe(upgrade.id);
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
    state.accept(list(relay, T + 40));
    state.accept(list(owner, T + 50));
    expect(current(state)).toBe(upgrade.id);
    const latest = list(next, T + 60);
    state.accept(latest);
    expect(current(state)).toBe(latest.id);
  });

  it("sets the creator's upgrade aside while another authority holds the channel", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    state.accept(list(creator, T + 20, next));
    expect(state.get(channel)?.membershipAuthority).toBe(first.pubkey);
    state.accept(list(first, T + 30, "none", [owner]));
    // Once the chain ends at none, the creator can upgrade again, owner or not.
    const upgrade = list(creator, T + 40, next);
    state.accept(upgrade);
    expect(current(state)).toBe(upgrade.id);
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
  });

  it("keeps the creator as authority on its own lists, until it hands off", () => {
    const state = discovery();
    state.accept(metadata());
    state.accept(list(relay, T + 10));
    state.accept(list(creator, T + 20, creator));
    const own = list(creator, T + 30);
    state.accept(own);
    expect(current(state)).toBe(own.id);
    expect(state.get(channel)?.membershipAuthority).toBe(creator.pubkey);
    state.accept(list(creator, T + 40, next));
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
  });

  it("names the authority from metadata until a list settles it", () => {
    const state = discovery();
    state.accept(metadata());
    state.accept(metadata(next, T + 5));
    const latest = list(next, T + 10);
    state.accept(latest);
    expect(current(state)).toBe(latest.id);
    // Settled: metadata no longer moves it, to the relay or another key.
    state.accept(metadata(undefined, T + 20));
    state.accept(metadata(stranger, T + 30));
    state.accept(list(relay, T + 40));
    state.accept(list(stranger, T + 50));
    expect(current(state)).toBe(latest.id);
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
  });

  it("follows a handoff it missed through the outgoing authority's list", () => {
    for (const restart of [true, false]) {
      const state = discovery();
      state.accept(metadata(first), restart);
      state.accept(list(first, T + 10), restart);
      // The handoff to `next` happened unseen. Metadata never moves the
      // chain; it only says this session is behind.
      state.accept(metadata(next, T + 30));
      expect(state.get(channel)?.membershipAuthority).toBe(first.pubkey);
      expect(state.membership(channel).status).toBe("transition");
      state.accept(list(next, T + 40));
      expect(state.get(channel)?.membershipAuthority).toBe(first.pubkey);
      // The outgoing authority's latest list is its handoff.
      expect(state.rosterSigners([channel])).toEqual([first.pubkey]);
      state.accept(list(first, T + 20, next));
      // The handoff moved the chain, but the next authority's own list is
      // still unread: the channel is in transition until a read asks for it.
      expect(state.membership(channel)).toEqual({
        signer: next.pubkey,
        status: "transition",
      });
      // A read of `next`'s list and the metadata settles the channel, even
      // with `next`'s own list set aside above.
      state.followed(channel, [next.pubkey], true);
      expect(state.membership(channel).status).toBe("settled");
      const latest = list(next, T + 40);
      state.accept(latest);
      expect(current(state)).toBe(latest.id);
      expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
    }
  });

  it("restores the signer a saved list reached, whatever the saved metadata names and in either order", () => {
    const saved = [list(first, T + 10), metadata(next, T + 30)];
    for (const events of [saved, [...saved].reverse()]) {
      const state = discovery();
      for (const event of events) state.accept(event, true);
      expect(state.get(channel)?.membershipAuthority).toBe(first.pubkey);
      expect(state.membership(channel)).toEqual({
        signer: first.pubkey,
        status: "transition",
      });
      // Only a signed step moves it: B's list alone does not.
      state.accept(list(next, T + 40));
      expect(state.membership(channel).signer).toBe(first.pubkey);
      state.accept(list(first, T + 20, next));
      expect(state.membership(channel).signer).toBe(next.pubkey);
    }
  });

  it("restores a saved relay list as the chain, though saved metadata names an authority since", () => {
    const state = discovery();
    state.accept(list(relay, T + 10, undefined, [creator, owner]), true);
    state.accept(metadata(next, T + 30), true);
    expect(state.membership(channel)).toEqual({
      signer: relay.pubkey,
      status: "transition",
    });
    expect(state.authorized(channel)).toBe(true);
    // The upgrade's key, once it lists, is the authority (the spec's
    // bootstrap rule: nothing was pinned).
    state.accept(list(next, T + 40));
    expect(state.membership(channel).signer).toBe(next.pubkey);
  });

  it("owes a deletion's confirmation to a read at writer consistency, and any read settles a scan's", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    expect(state.membership(channel).status).toBe("settled");
    // The writer's cleanup is about to judge the channel.
    state.recheck(channel, true);
    expect(state.membership(channel).status).toBe("transition");
    // A replica read, or a background follow another caller shared, asked
    // the signer but isn't the writer's answer.
    state.followed(channel, [first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("transition");
    state.followed(channel, [first.pubkey], false, true);
    expect(state.membership(channel).status).toBe("settled");
    // A scan's confirmation of a retained handoff needs only a read.
    state.recheck(channel);
    state.followed(channel, [first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("settled");
    // The writer's obligation isn't downgraded by a scan's.
    state.recheck(channel, true);
    state.recheck(channel);
    state.followed(channel, [first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("transition");
  });

  it("carries the writer's requirement onto the hop a confirming read's handoff owes", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    state.recheck(channel, true);
    // The writer's read of the signer clears its confirmation, and returns a
    // handoff, which owes the next signer's list.
    state.followed(channel, [first.pubkey], false, true);
    state.accept(list(first, T + 20, next));
    state.accept(metadata(next, T + 25));
    expect(state.membership(channel)).toEqual({
      signer: next.pubkey,
      status: "transition",
    });
    // A replica read of the next signer doesn't settle that hop for the
    // cleanup: only the writer's does.
    state.followed(channel, [next.pubkey, first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("transition");
    state.followed(channel, [next.pubkey, first.pubkey], false, true);
    expect(state.membership(channel).status).toBe("settled");
    // Once the cleanup is done, any read settles a hop again.
    state.endRecheck(channel);
    state.accept(metadata(first, T + 35));
    state.accept(list(next, T + 30, first));
    state.followed(channel, [first.pubkey, next.pubkey], false, false);
    expect(state.membership(channel).status).toBe("settled");
  });

  it("keeps the writer's requirement until the last overlapping judgment of a channel ends", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    // A leave's confirmation and a sweep judge the same channel at once.
    state.recheck(channel, true);
    state.recheck(channel, true);
    state.endRecheck(channel);
    // The first one ending doesn't release the second: a replica read can't
    // clear what it still waits on.
    state.followed(channel, [first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("transition");
    state.followed(channel, [first.pubkey], false, true);
    expect(state.membership(channel).status).toBe("settled");
    // A hop its confirming read's handoff owes is still the writer's to read.
    state.recheck(channel, true);
    state.followed(channel, [first.pubkey], false, true);
    state.accept(list(first, T + 20, next));
    state.accept(metadata(next, T + 25));
    state.followed(channel, [next.pubkey, first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("transition");
    state.endRecheck(channel);
    state.followed(channel, [next.pubkey, first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("transition");
    state.followed(channel, [next.pubkey, first.pubkey], false, true);
    expect(state.membership(channel).status).toBe("settled");
    state.endRecheck(channel);
  });

  it("counts writer judgments exactly: an end nobody holds is ignored and takes nothing from the next holders", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    state.recheck(channel, true);
    state.endRecheck(channel);
    // A surplus end, as a judgment that threw before it held the channel would
    // make, releases nothing and leaves no debt behind.
    state.endRecheck(channel);
    state.recheck(channel, true);
    state.recheck(channel, true);
    state.endRecheck(channel);
    state.followed(channel, [first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("transition");
    state.endRecheck(channel);
    state.followed(channel, [first.pubkey], false, false);
    expect(state.membership(channel).status).toBe("settled");
  });

  it("clears only the obligations a read started with", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    state.recheck(channel, true);
    const since = state.snapshot();
    // While the read is in flight, the chain moves: a hop is owed that the
    // response, captured before, can't have seen.
    state.accept(list(first, T + 20, next));
    state.accept(metadata(next, T + 25));
    state.followed(channel, [first.pubkey, next.pubkey], true, true, since, [
      list(first, T + 10),
      list(next, T + 5),
    ]);
    expect(state.membership(channel)).toEqual({
      signer: next.pubkey,
      status: "transition",
    });
    // A response that carries the next signer's own list, newer than the
    // handoff, answers it only if discovery took the list: one it never
    // applied (over its budget, say) answers nothing.
    const restored = list(next, T + 40);
    state.followed(channel, [first.pubkey, next.pubkey], true, true, since, [
      restored,
    ]);
    expect(state.membership(channel).status).toBe("transition");
    state.accept(restored);
    state.followed(channel, [first.pubkey, next.pubkey], true, true, since, [
      restored,
    ]);
    expect(state.membership(channel).status).toBe("settled");
  });

  it("won't settle on the relay's list while newer metadata names an authority the chain hasn't reached", () => {
    const state = discovery();
    state.accept(metadata());
    const held = list(relay, T + 10, undefined, [creator, owner]);
    state.accept(held);
    state.accept(metadata(next, T + 30));
    // The relay hides the upgrade's list and serves a newer list of its own.
    const hiding = list(relay, T + 40, undefined, [creator, owner]);
    expect(state.accept(hiding)).toBe(false);
    expect(current(state)).toBe(held.id);
    state.followed(channel, [relay.pubkey], true, true);
    expect(state.membership(channel).status).toBe("transition");
    // The authority's own list, or the upgrade, ends it, whatever the relay's
    // list's date.
    const upgrade = list(owner, T + 20, next);
    state.accept(upgrade);
    expect(current(state)).toBe(upgrade.id);
    expect(state.membership(channel).signer).toBe(next.pubkey);
  });

  it("follows an upgrade the metadata reports before its list arrives", () => {
    const state = discovery();
    state.accept(metadata());
    state.accept(list(relay, T + 10, undefined, [creator, owner]));
    state.accept(metadata(next, T + 30));
    expect(state.membership(channel).status).toBe("transition");
    // Reads ask the authority the metadata names, and who could have signed
    // the upgrade.
    expect(state.rosterSigners([channel]).sort()).toEqual(
      [relay.pubkey, next.pubkey, owner.pubkey, creator.pubkey].sort(),
    );
    const upgrade = list(owner, T + 20, next);
    state.accept(upgrade);
    expect(current(state)).toBe(upgrade.id);
    expect(state.membership(channel).signer).toBe(next.pubkey);
    expect(state.rosterSigners([channel]).sort()).toEqual(
      [next.pubkey, owner.pubkey].sort(),
    );
  });

  it("lists the viewer only by a list it took, not one from a key it asks while behind", () => {
    const state = discovery();
    state.accept(metadata());
    const held = list(relay, T + 10, undefined, [creator, owner]);
    state.accept(held);
    state.accept(metadata(next, T + 30));
    expect(state.membership(channel).status).toBe("transition");
    // The owner could have signed the upgrade, so reads ask for its lists,
    // but a list of its own that names no authority isn't one.
    const stray = list(owner, T + 20);
    state.accept(stray);
    expect(current(state)).toBe(held.id);
    expect(state.listed(stray)).toBe(false);
    expect(state.listed(held)).toBe(true);
  });

  it("takes the handoff or upgrade that made the metadata's authority as a first list", () => {
    for (const order of ["metadata first", "list first"]) {
      const state = discovery();
      const handoff = list(first, T + 10, next);
      const events = [metadata(next), handoff];
      if (order === "list first") events.reverse();
      for (const event of events) state.accept(event);
      expect(current(state), order).toBe(handoff.id);
      expect(state.get(channel)?.membershipAuthority, order).toBe(next.pubkey);
    }
    // Restored from disk, the handoff stands until the relay serves it again.
    const restored = discovery();
    const saved = list(first, T + 10, next);
    restored.accept(metadata(next), true);
    restored.accept(saved, true);
    expect(restored.get(channel)?.cached).toBe(true);
    restored.accept(saved, false, T + 20);
    expect(restored.get(channel)?.cached).toBeUndefined();
    // The relay can't sign one.
    const state = discovery();
    state.accept(metadata(next));
    state.accept(list(relay, T + 10, next));
    expect(state.authorized(channel)).toBe(false);
    // A handoff to none stands for a channel back with the relay.
    const back = discovery();
    const none = list(first, T + 10, "none");
    back.accept(metadata());
    back.accept(none);
    expect(current(back)).toBe(none.id);
  });

  it("ignores a list with a malformed membership_authority", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    const malformed = signed(first, {
      ...list(first, T + 20),
      tags: [
        ...list(first, T + 20).tags,
        ["membership_authority", next.pubkey],
        ["membership_authority", stranger.pubkey],
      ],
    });
    state.accept(malformed);
    expect(current(state)).not.toBe(malformed.id);
    expect(state.get(channel)?.membershipAuthority).toBe(first.pubkey);
  });

  it("ignores a list for another community, by the metadata's or else the relay's", () => {
    const elsewhere = "66666666-6666-4666-8666-666666666666";
    const moveTo = (event: RelayEvent, value: string) =>
      signed(owner, {
        ...event,
        tags: event.tags.map((tag) =>
          tag[0] === "community" ? ["community", value] : tag,
        ),
      });
    const withoutCommunity = signed(relay, {
      ...metadata(),
      tags: metadata().tags.filter(([name]) => name !== "community"),
    });
    for (const [state, meta] of [
      [discovery(), metadata()],
      [
        new DiscoveryState(
          viewer.pubkey,
          relay.pubkey,
          undefined,
          true,
          community,
        ),
        withoutCommunity,
      ],
    ] as const) {
      state.accept(meta);
      state.accept(list(relay, T + 10, undefined, [creator, owner]));
      const replayed = moveTo(list(owner, T + 20, next), elsewhere);
      state.accept(replayed);
      expect(current(state)).not.toBe(replayed.id);
      expect(state.get(channel)?.membershipAuthority).toBeUndefined();
      const upgrade = list(owner, T + 30, next);
      state.accept(upgrade);
      expect(current(state)).toBe(upgrade.id);
    }
  });
});
