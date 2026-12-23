import { describe, expect, it, vi } from "vitest";
import { DiscoveryState } from "../relay/discovery";
import type { RelayEvent } from "../relay/events";
import type { RelaySession } from "../relay/session";
import { keypair, signed } from "../relay/testing";
import { acceptedRoster } from "./accepted-roster";
import { type Rosters, workspaceLookups } from "./workspace-lookup";

const relayKey = keypair(),
  authorityKey = keypair(),
  strangerKey = keypair();
const agent = "b".repeat(64);
const owner = "c".repeat(64);
const channel = "d".repeat(64);
const filing = {
  sections: [{ id: "work", name: "Work", order: 0 }],
  assignments: { [channel]: "work" },
};

const event = (
  key: ReturnType<typeof keypair>,
  kind: number,
  tags: string[][],
): RelayEvent =>
  signed(key, { kind, content: "", tags: [["d", channel], ...tags] });

/** A relay answering by kinds, authors, `#d` and `#p`. */
const reader =
  (events: readonly RelayEvent[]) => async (filters: readonly object[]) =>
    events.filter((item) =>
      (filters as Record<string, string[] & number[]>[]).some(
        (filter) =>
          filter.kinds?.includes(item.kind) &&
          (!filter.authors || filter.authors.includes(item.pubkey)) &&
          (!filter["#d"] ||
            item.tags.some(
              ([k, v]) => k === "d" && filter["#d"]?.includes(v as string),
            )) &&
          (!filter["#p"] ||
            item.tags.some(
              ([k, v]) => k === "p" && filter["#p"]?.includes(v as string),
            )),
      ),
    );

const named = ["membership_authority", authorityKey.pubkey];
/** A private channel a membership authority signs the list of. */
const metadata = event(relayKey, 39000, [
  ["name", "plans"],
  ["private"],
  named,
]);
/** One the relay signs the list of. */
const ordinary = event(relayKey, 39000, [["name", "plans"], ["private"]]);
const open = event(relayKey, 39000, [["name", "plans"], ["public"]]);
const unlisted = event(relayKey, 39000, [
  ["name", "plans"],
  ["public"],
  ["unlisted"],
]);
const unlistedNamed = event(relayKey, 39000, [
  ["name", "plans"],
  ["public"],
  ["unlisted"],
  named,
]);
const roster = (signer: ReturnType<typeof keypair>, members = [agent, owner]) =>
  event(
    signer,
    39002,
    members.map((key) => ["p", key, "", "member"]),
  );

/** What the viewer's discovery holds: `held` is local, `settled` reads. */
const rosters = (accepted: RelayEvent | undefined): Rosters => ({
  held: vi.fn(() => accepted),
  settled: vi.fn(async () => accepted),
});
const lookup = (
  accepted: RelayEvent | undefined,
  events: readonly RelayEvent[],
  held = rosters(accepted),
  membershipAuthority = true,
) =>
  workspaceLookups(
    filing,
    agent,
    owner,
    relayKey.pubkey,
    reader(events),
    held,
    membershipAuthority,
  );

describe("workspace lookups from the viewer's accepted roster", () => {
  it("lists and locates a private channel its accepted roster names both in", async () => {
    // The roster is a membership authority's, or the retained handoff of one
    // that moved on: either way it is what discovery accepted.
    for (const signer of [authorityKey, strangerKey]) {
      const accepted = roster(signer);
      const lookups = lookup(accepted, [metadata, accepted]);
      const inventory = await lookups.conversations("work", false);
      expect(inventory.conversations.map(({ id }) => id)).toEqual([channel]);
      expect(inventory.complete).toBe(true);
      await expect(lookups.locate(channel)).resolves.toEqual({
        id: "work",
        name: "Work",
      });
    }
  });

  it("judges the agent and the owner against the same roster", async () => {
    for (const members of [[agent], [owner], []]) {
      const accepted = roster(authorityKey, members);
      const lookups = lookup(accepted, [metadata, accepted]);
      expect(
        (await lookups.conversations("work", false)).conversations,
      ).toEqual([]);
      await expect(lookups.locate(channel)).resolves.toBeNull();
    }
  });

  it("reads no list the relay returned to the agent", async () => {
    // The agent's own read carries a list naming both; discovery holds none.
    const lookups = lookup(undefined, [metadata, roster(relayKey)]);
    const inventory = await lookups.conversations("work", false);
    expect(inventory.conversations).toEqual([]);
    expect(inventory.complete).toBe(false);
  });

  it("leaves out a channel discovery hasn't settled, never reading to settle it, and says the listing is incomplete", async () => {
    const held = rosters(undefined);
    const lookups = lookup(undefined, [metadata], held);
    const inventory = await lookups.conversations("work", false);
    expect(inventory.conversations).toEqual([]);
    expect(inventory.complete).toBe(false);
    expect(held.settled).not.toHaveBeenCalled();
  });

  it("rejects a locate it can't confirm", async () => {
    const lookups = workspaceLookups(
      filing,
      agent,
      owner,
      relayKey.pubkey,
      reader([metadata]),
      {
        held: () => undefined,
        settled: async () => {
          throw new Error("Channel membership is changing; refresh and retry");
        },
      },
    );
    await expect(lookups.locate(channel)).rejects.toThrow(/changing/);
  });

  it("lists an open channel without a roster, and one that is unlisted only with the agent on it", async () => {
    const held = rosters(undefined);
    const listed = await lookup(undefined, [open], held).conversations(
      "work",
      false,
    );
    expect(listed.conversations.map(({ id }) => id)).toEqual([channel]);
    expect(listed.complete).toBe(true);
    expect(held.settled).not.toHaveBeenCalled();
    await expect(
      lookup(undefined, [open], held).locate(channel),
    ).resolves.toEqual({ id: "work", name: "Work" });
    // A list that omits the agent isn't one its own scan returns: deferred.
    const ownerOnly = roster(authorityKey, [owner]);
    const hidden = await lookup(ownerOnly, [
      unlistedNamed,
      ownerOnly,
    ]).conversations("work", false);
    expect(hidden.conversations).toEqual([]);
    expect(hidden.complete).toBe(false);
    const agentOnly = roster(authorityKey, [agent]);
    expect(
      (
        await lookup(agentOnly, [unlistedNamed, agentOnly]).conversations(
          "work",
          false,
        )
      ).conversations.map(({ id }) => id),
    ).toEqual([channel]);
  });

  describe.each([
    [
      "the relay doesn't support NIP-MA, whatever the metadata names",
      false,
      { hidden: metadata, unlisted: unlistedNamed },
    ],
    ["the channel names no authority", true, { hidden: ordinary, unlisted }],
  ])("where the relay signs the list, as %s", (_, membershipAuthority, of) => {
    // The viewer's discovery holds nothing, as after a restart.
    const listing = (events: RelayEvent[]) =>
      lookup(
        undefined,
        events,
        rosters(undefined),
        membershipAuthority,
      ).conversations("work", false);

    it.each([
      ["private, both on it", "hidden", [agent, owner], true],
      ["private, the owner left", "hidden", [agent], false],
      ["private, the agent left", "hidden", [owner], false],
      ["unlisted, the owner never joined", "unlisted", [agent], true],
      ["unlisted, the agent isn't on it", "unlisted", [owner], false],
    ] as const)(
      "decides by the relay's own list: %s",
      async (_, about, members, on) => {
        const inventory = await listing([
          of[about],
          roster(relayKey, [...members]),
        ]);
        expect(inventory.conversations.map(({ id }) => id)).toEqual(
          on ? [channel] : [],
        );
        // Either way it is an answer, not a channel left unconfirmed.
        expect(inventory.complete).toBe(true);
      },
    );

    it("counts no other key's list", async () => {
      const inventory = await listing([of.hidden, roster(strangerKey)]);
      expect(inventory.conversations).toEqual([]);
    });
  });

  it("leaves out a channel the relay signed for when the scan also returned another key's newer list, and says the listing is incomplete", async () => {
    const at = (signer: ReturnType<typeof keypair>, created_at: number) =>
      signed(signer, {
        kind: 39002,
        content: "",
        created_at,
        tags: [
          ["d", channel],
          ["p", agent, "", "member"],
          ["p", owner, "", "member"],
        ],
      });
    const listing = (authorityAt: number) => {
      const other = at(authorityKey, authorityAt);
      return lookup(other, [ordinary, at(relayKey, 20), other]).conversations(
        "work",
        false,
      );
    };
    // An authority took over between the metadata read and the roster read.
    const moved = await listing(30);
    expect(moved.conversations).toEqual([]);
    expect(moved.complete).toBe(false);
    // One that handed the channel back before the relay's list is history.
    const handedBack = await listing(10);
    expect(handedBack.conversations.map(({ id }) => id)).toEqual([channel]);
    expect(handedBack.complete).toBe(true);
  });

  it("says a listing is incomplete when a new authority's list is the only one left, but not when an old one is", async () => {
    const listing = (created_at: number) => {
      const other = signed(authorityKey, {
        kind: 39002,
        content: "",
        created_at,
        tags: [
          ["d", channel],
          ["p", agent, "", "member"],
          ["p", owner, "", "member"],
        ],
      });
      return lookup(other, [ordinary, other]).conversations("work", false);
    };
    // The relay stops serving its own list once a channel has an authority.
    const moved = await listing(ordinary.created_at + 1);
    expect(moved.conversations).toEqual([]);
    expect(moved.complete).toBe(false);
    // Handed back since, and the relay's own list doesn't name the agent.
    const removed = await listing(ordinary.created_at - 1);
    expect(removed.conversations).toEqual([]);
    expect(removed.complete).toBe(true);
  });

  it.each([
    [
      "the relay's list naming both",
      ordinary,
      relayKey,
      0,
      [agent, owner],
      false,
    ],
    [
      "a new authority's list naming both",
      ordinary,
      authorityKey,
      1,
      [agent, owner],
      false,
    ],
    [
      "an old authority's list naming both",
      ordinary,
      authorityKey,
      -1,
      [agent, owner],
      true,
    ],
    [
      "the relay's list without the owner",
      ordinary,
      relayKey,
      0,
      [agent],
      true,
    ],
    [
      "the relay's list without the owner, unlisted",
      unlisted,
      relayKey,
      0,
      [agent],
      false,
    ],
    [
      "the relay's list without the agent, unlisted",
      unlisted,
      relayKey,
      0,
      [owner],
      true,
    ],
  ] as const)(
    "where the relay signs the list and the agent's scan returned none, checks what the viewer holds after it: %s",
    async (_, about, signer, later, members, complete) => {
      const held = signed(signer, {
        kind: 39002,
        content: "",
        created_at: about.created_at + later,
        tags: [
          ["d", channel],
          ...members.map((key) => ["p", key, "", "member"]),
        ],
      });
      // Discovery takes it while the scan is in flight, so its key isn't asked.
      const during = rosters(held);
      vi.mocked(during.held).mockReturnValueOnce(undefined);
      const inventory = await lookup(undefined, [about], during).conversations(
        "work",
        false,
      );
      expect(inventory.conversations).toEqual([]);
      expect(inventory.complete).toBe(complete);
    },
  );

  it("names no filed channel when it lists a workspace, and asks only for the lists that name the agent", async () => {
    const read = vi.fn(reader([metadata]));
    const lookups = workspaceLookups(
      filing,
      agent,
      owner,
      relayKey.pubkey,
      read,
      rosters(roster(authorityKey)),
    );
    await lookups.conversations("work", false);
    const asked = (
      read.mock.calls as unknown as [Record<string, unknown>[]][]
    ).flatMap(([filters]) => filters);
    expect(JSON.stringify(asked)).not.toContain(channel);
    expect(JSON.stringify(asked)).not.toContain('"#d"');
    for (const filter of asked)
      if ((filter.kinds as number[]).includes(39002))
        expect(filter["#p"]).toEqual([agent]);
  });

  describe("listing only what the agent's own scan returned as the held list", () => {
    const at = (
      signer: ReturnType<typeof keypair>,
      members: string[],
      created_at: number,
    ) =>
      signed(signer, {
        kind: 39002,
        content: "",
        created_at,
        tags: [
          ["d", channel],
          ...members.map((key) => ["p", key, "", "member"]),
        ],
      });
    const listing = (held: RelayEvent, seen: RelayEvent[]) =>
      lookup(held, [metadata, ...seen]).conversations("work", false);
    const deferred = (inventory: Awaited<ReturnType<typeof listing>>) => {
      expect(inventory.conversations).toEqual([]);
      expect(inventory.complete).toBe(false);
    };

    it("lists it when the scan returned the exact held list, which names both", async () => {
      const held = at(relayKey, [agent, owner], 20);
      const inventory = await listing(held, [held, at(relayKey, [agent], 10)]);
      expect(inventory.conversations.map(({ id }) => id)).toEqual([channel]);
      expect(inventory.complete).toBe(true);
    });

    it("defers on a newer list, a different one, or none", async () => {
      const held = at(relayKey, [agent, owner], 10);
      deferred(await listing(held, [at(relayKey, [agent], 20)]));
      deferred(await listing(held, [at(authorityKey, [agent], 20)]));
      deferred(await listing(held, [at(relayKey, [agent], 5)]));
      deferred(await listing(held, []));
    });

    it("defers a retained handoff when the relay no longer serves it, as when the next authority's own list omits the agent", async () => {
      // `#p` hides the next authority's list; the outgoing authority's handoff
      // is the one the viewer holds, and it was asked for.
      const handoff = at(authorityKey, [agent, owner], 10);
      deferred(await listing(handoff, []));
    });

    it("defers when another author's newer list names the agent, even beside the exact held list", async () => {
      // The held list is returned, but the successor's is newer.
      const held = at(authorityKey, [agent, owner], 10);
      const successor = at(relayKey, [agent], 20);
      deferred(await listing(held, [held, successor]));
      // An older list from another author doesn't supersede it.
      const inventory = await listing(held, [held, at(relayKey, [agent], 5)]);
      expect(inventory.conversations.map(({ id }) => id)).toEqual([channel]);
    });

    it("asks the keys of every visible channel and of the list it holds, never a filed one's alone", async () => {
      const handoff = at(authorityKey, [agent, owner], 10);
      const read = vi.fn(reader([metadata, handoff]));
      await workspaceLookups(
        filing,
        agent,
        owner,
        relayKey.pubkey,
        read,
        rosters(handoff),
        true,
      ).conversations("work", false);
      const scan = (read.mock.calls as unknown as [Record<string, unknown>[]][])
        .flatMap(([filters]) => filters)
        .find((filter) => (filter.kinds as number[]).includes(39002));
      expect([...((scan?.authors ?? []) as string[])].sort()).toEqual(
        [relayKey.pubkey, authorityKey.pubkey].sort(),
      );
    });
  });
});

describe("locating a channel while its authority changes under the read", () => {
  const first = keypair(),
    next = keypair(),
    last = keypair();
  const T = 1_700_000_000;
  const named = (key: ReturnType<typeof keypair>, created_at: number) =>
    signed(relayKey, {
      kind: 39000,
      content: "",
      created_at,
      tags: [
        ["d", channel],
        ["name", "plans"],
        ["private"],
        ["t", "stream"],
        ["membership_authority", key.pubkey],
      ],
    });
  /** `signer`'s list: the owner and `others`, handing off to `to` if given. */
  const list = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    others: string[],
    to?: ReturnType<typeof keypair>,
  ) =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ["d", channel],
        ["t", "stream"],
        ...(to ? [["membership_authority", to.pubkey]] : []),
        ["p", owner, "", "owner"],
        ...others.map((key) => ["p", key, "", "member"]),
      ],
    });

  /** The owner's lookup of `channel`, with `onRead(n)` run as the owner's
   * discovery takes what a concurrent read brought while the nth lookup read
   * is in flight. The relay serves `served` (for the nth read, if a function),
   * answering by the filters each read asked. Returns the authors each read
   * asked. */
  const locating = async (
    onRead: (state: DiscoveryState, n: number) => void,
    served: readonly RelayEvent[] | ((n: number) => readonly RelayEvent[]),
  ) => {
    const state = new DiscoveryState(owner, relayKey.pubkey, undefined, true);
    state.accept(named(first, T));
    state.accept(list(first, T + 10, [agent]));
    const asked: (string[] | undefined)[] = [];
    const relay = (filters: readonly object[], n = Number.NaN) =>
      reader(typeof served === "function" ? served(n) : served)(filters);
    const session = {
      relayAuthor: relayKey.pubkey,
      snapshotRead: async (filters: readonly object[]) => {
        const n = asked.length;
        asked.push(
          (filters as { kinds: number[]; authors?: string[] }[]).find(
            (filter) => filter.kinds.includes(39002),
          )?.authors,
        );
        const events = await relay(filters, n);
        onRead(state, n);
        return events;
      },
      channels: {
        beginAgentLookup() {},
        acceptDiscovery: (events: readonly RelayEvent[]) => {
          for (const event of events) state.accept(event);
        },
        currentRoster: (id: string) => state.currentRoster(id),
        membership: (id: string) => state.membership(id),
        appliedRoster: (id: string) => state.rosterVersion(id),
        settleMembership: async (ids: readonly string[]) => {
          for (const id of ids)
            state.followed(id, state.rosterAuthors(id), true, true);
        },
      },
    } as unknown as RelaySession;
    const lookups = workspaceLookups(
      filing,
      agent,
      owner,
      relayKey.pubkey,
      (filters) => relay(filters),
      {
        held: () => undefined,
        settled: async (id) =>
          (await acceptedRoster(session, id, new AbortController().signal))
            .roster,
      },
      true,
    );
    return { located: lookups.locate(channel), asked };
  };
  // The first authority's handoff keeps the owner and drops the agent; the
  // next restores the agent.
  const handoff = list(first, T + 20, [], next);
  const restored = list(next, T + 40, [agent]);

  it("reads the next authority's list when a concurrent read took the handoff, which still names the owner, while the lookup was in flight", async () => {
    const { located, asked } = await locating(
      (state, n) => {
        // The lookup asked the relay and the first authority. The concurrent
        // read took the handoff and the metadata that names the next one, and
        // heard nothing from it: the handoff keeps the owner, so that settles.
        if (n !== 0) return;
        state.accept(handoff);
        state.accept(named(next, T + 30));
        state.followed(channel, [next.pubkey], true);
      },
      [named(next, T + 30), handoff, restored],
    );
    await expect(located).resolves.toEqual({ id: "work", name: "Work" });
    expect(asked[0]).not.toContain(next.pubkey);
    expect(asked[1]).toContain(next.pubkey);
  });

  it("reads again when the first response is empty and a concurrent read settled the channel on the next authority while it was in flight", async () => {
    const { located } = await locating(
      (state, n) => {
        if (n !== 0) return;
        state.accept(handoff);
        state.accept(named(next, T + 30));
        state.accept(restored);
        state.followed(channel, [next.pubkey], true);
      },
      // A lagging answer to the first read; the writer has all of it.
      (n) => (n === 0 ? [] : [named(next, T + 30), handoff, restored]),
    );
    await expect(located).resolves.toEqual({ id: "work", name: "Work" });
  });

  it("rejects as unconfirmed when the read that follows misses the signer too", async () => {
    // The next authority hands off as well while that read is in flight, and
    // the relay serves the handoff, which keeps the agent.
    const onward = list(next, T + 50, [agent], last);
    const { located } = await locating(
      (state, n) => {
        if (n === 0) {
          state.accept(handoff);
          state.accept(named(next, T + 30));
          state.followed(channel, [next.pubkey], true);
        } else if (n === 1) {
          state.accept(restored);
          state.accept(onward);
          state.accept(named(last, T + 60));
          state.followed(channel, [last.pubkey], true);
        }
      },
      [named(next, T + 30), handoff, restored, onward],
    );
    await expect(located).rejects.toThrow(/changing/);
  });
});
