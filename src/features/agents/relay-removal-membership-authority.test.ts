import { afterEach, expect, it, vi } from "vitest";
import type { EventTemplate } from "nostr-tools";
import type { ReadFilter, RelayEvent } from "../relay/events";
import { matchesEvent } from "../relay/projection";
import { createRelaySession } from "../relay/session";
import { keypair, metadata, signed } from "../relay/testing";
import { removeAgentFromChannels } from "./relay-removal";

// Under NIP-MA a channel's membership authority signs its roster, so the
// relay's own lists neither enumerate the agent's channels nor confirm that it
// left. Delete archives the agent only after removal is confirmed.
const viewer = keypair(),
  relay = keypair(),
  authority = keypair(),
  agent = keypair();
const id = "77777777-7777-4777-8777-777777777777";
const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

const next = keypair();
const channel = (named = authority, created_at = 1_700_000_050) =>
  metadata(relay, id, "decided", created_at, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", named.pubkey],
  ]);
const authorityRoster = (
  members: readonly string[],
  created_at: number,
  signer = authority,
  extra: readonly string[][] = [],
  channelId = id,
) =>
  signed(signer, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", channelId],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["p", authority.pubkey, "", "owner"],
      ...members.map((key) => ["p", key, "", "member"]),
      ...extra,
    ],
  });
// The authority's handoff to the next key: the list that names who was a member.
const handoff = (members: readonly string[], created_at: number) =>
  authorityRoster(members, created_at, authority, [
    ["membership_authority", next.pubkey],
  ]);

async function open(
  served: () => RelayEvent[],
  list: boolean,
  /** Answers a read itself (returning events) or lets it through. */
  intercept?: (
    filters: readonly ReadFilter[],
    owner: () => ReturnType<typeof createRelaySession>,
  ) => Promise<RelayEvent[] | undefined>,
) {
  const sign = vi.fn(async (template: EventTemplate) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async () => {});
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      writer: { sign, publish },
      query: async (filters) =>
        (await intercept?.(filters, () => owner)) ??
        served().filter((event) =>
          filters.some(
            (filter) =>
              matchesEvent(event, filter) &&
              // Only the viewer's own channels are in its scans.
              (list || !filter["#p"]?.includes(viewer.pubkey)),
          ),
        ),
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  owner.session.channels.refreshList?.();
  await vi.waitFor(() =>
    expect(owner.session.channels.list().status).toBe("ready"),
  );
  await owner.session.outbox?.ready();
  return { ...owner, sign, publish };
}

it("won't call the agent removed while an authority's list in a channel the owner has not loaded still names it", async () => {
  const held = [channel(), authorityRoster([agent.pubkey], 1_700_000_100)];
  const h = await open(() => held, false);
  expect(h.session.channels.list().channels).toEqual([]);
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/confirm/);
});

it("finishes without a channel it can't read, where only another key's list names the agent, and reports it unchecked", async () => {
  // The owner was removed from a private channel: its handoff still names the
  // agent, but the metadata and the current list can't be read.
  const held = [handoff([agent.pubkey], 1_700_000_100)];
  const h = await open(() => held, false);
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).resolves.toEqual({ unchecked: [id] });
  expect(h.publish).not.toHaveBeenCalled();
});

it("won't call the agent removed while only the outgoing authority's handoff names it", async () => {
  // The metadata names the next key, which hasn't published a list.
  const held = [
    channel(next, 1_700_000_200),
    handoff([agent.pubkey], 1_700_000_100),
  ];
  const h = await open(() => held, false);
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/did not confirm|refresh channel membership/);
});

it("won't call the agent removed when the next authority's list names it, whatever order the lists come in", async () => {
  const held = [
    channel(next, 1_700_000_200),
    // Newest first: the current list, then the outgoing authority's handoff.
    authorityRoster([agent.pubkey], 1_700_000_300, next),
    handoff([agent.pubkey], 1_700_000_100),
  ];
  const h = await open(() => held, false);
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/did not confirm/);
});

it("doesn't wait on a handoff the next authority's list has replaced", async () => {
  // The handoff names the agent, but the current list dropped it.
  const held = [
    channel(next, 1_700_000_200),
    authorityRoster([], 1_700_000_300, next),
    handoff([agent.pubkey], 1_700_000_100),
  ];
  const h = await open(() => held, false);
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).resolves.toEqual({ unchecked: [] });
  expect(h.publish).not.toHaveBeenCalled();
});

it("keeps a removal receipt for an authority channel until the authority's own list omits the agent", async () => {
  // The relay's old list omits the agent; the authority's current one names it.
  const old = signed(relay, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_010,
    tags: [
      ["d", id],
      ["p", viewer.pubkey, "", "member"],
    ],
  });
  let members = [viewer.pubkey, agent.pubkey];
  const h = await open(
    () => [channel(), old, authorityRoster(members, 1_700_000_100)],
    true,
  );
  expect(h.session.channels.list().channels).toHaveLength(1);
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/did not confirm/);
  expect(h.session.outbox?.snapshot()).not.toHaveLength(0);
  // Once the authority drops the agent, the same removal is confirmed.
  members = [viewer.pubkey];
  const next = authorityRoster(members, 1_700_000_200);
  const again = await open(() => [channel(), old, next], true);
  await expect(
    removeAgentFromChannels(
      again.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).resolves.toEqual({ unchecked: [] });
});

it("keeps a removal receipt when a newer list from the same signer re-adds the agent while the confirmation read is in flight", async () => {
  let members = [viewer.pubkey, agent.pubkey];
  let time = 1_700_000_100;
  let armed = false;
  const h = await open(
    () => [channel(), authorityRoster(members, time)],
    true,
    async (filters, owner) => {
      const confirming =
        armed &&
        filters.some(
          (filter) =>
            filter.kinds?.includes(39002) &&
            filter.consistency === "strong" &&
            !filter["#p"] &&
            filter["#d"]?.includes(id),
        );
      if (!confirming) return undefined;
      armed = false;
      // The older answer: the authority had dropped the agent.
      const older = [authorityRoster([viewer.pubkey], 1_700_000_150)];
      // Meanwhile a newer list from the same key re-adds it, and discovery takes it.
      members = [viewer.pubkey, agent.pubkey];
      time = 1_700_000_200;
      await owner().session.channels.refreshRoster?.(id, {
        consistency: "strong",
      });
      return older;
    },
  );
  members = [viewer.pubkey];
  time = 1_700_000_150;
  // The removal lands; then the agent is added back before the read returns.
  armed = true;
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/did not confirm/);
  expect(h.session.outbox?.snapshot()).not.toHaveLength(0);
});

it("won't call the agent removed while the channel's move to its next authority can't be followed", async () => {
  // The handoff names the agent, and the read for the next key's list fails.
  const held = [
    channel(next, 1_700_000_200),
    handoff([agent.pubkey], 1_700_000_100),
  ];
  const h = await open(
    () => held,
    false,
    async (filters) => {
      if (filters.some((filter) => filter.authors?.includes(next.pubkey)))
        throw new Error("offline");
      return undefined;
    },
  );
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/unconfirmed/);
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.session.channels.membership?.(id)?.status).toBe("transition");
});

it("won't call the agent removed, or skip the channel, when the read that would settle it fails", async () => {
  // The list names the agent and the metadata exists, but the strong metadata
  // read can't complete: that is not "the owner can't read the channel".
  const held = [channel(), authorityRoster([agent.pubkey], 1_700_000_100)];
  const h = await open(
    () => held,
    false,
    async (filters) => {
      if (filters.some((filter) => filter.kinds?.includes(39000)))
        throw new Error("offline");
      return undefined;
    },
  );
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/unconfirmed/);
  expect(h.publish).not.toHaveBeenCalled();
});

const relayRoster = (members: readonly string[], created_at: number) =>
  signed(relay, {
    kind: 39002,
    content: "",
    created_at,
    tags: [["d", id], ...members.map((key) => ["p", key, "", "member"])],
  });

it("doesn't answer 'not listed' when the lookup that would settle the channel fails", async () => {
  const served = [relayRoster([viewer.pubkey], 1_700_000_010)];
  const h = await open(
    () => served,
    false,
    async (filters) => {
      if (filters.some((filter) => filter.kinds?.includes(39000)))
        throw new Error("offline");
      return undefined;
    },
  );
  await expect(
    h.session.channelWrites.listsMember(
      id,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/refresh channel membership/);
});

it("never answers 'not listed' from the relay's list when discovery learns the channel has an authority meanwhile", async () => {
  let world: RelayEvent[] = [relayRoster([viewer.pubkey], 1_700_000_010)];
  let listing = false;
  const h = await open(
    () => world,
    false,
    async (filters, owner) => {
      // Only the confirmation's own read of the relay's list, not the reads
      // that settle the channel before it.
      const reading =
        listing &&
        filters.length === 1 &&
        filters[0]?.kinds?.length === 1 &&
        filters[0].kinds[0] === 39002 &&
        filters[0].authors?.includes(relay.pubkey) &&
        filters[0].limit === 1;
      if (!reading) return undefined;
      listing = false;
      // The channel turns out to have an authority that lists the agent.
      world = [channel(), authorityRoster([agent.pubkey], 1_700_000_100)];
      // As a live update would, without retiring this read.
      owner().session.channels.acceptDiscovery?.([channel()]);
      return [relayRoster([viewer.pubkey], 1_700_000_010)];
    },
  );
  listing = true;
  await expect(
    h.session.channelWrites.listsMember(
      id,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(listing).toBe(false);
});

it("answers from the relay's own list for a channel whose metadata the owner can't read", async () => {
  let members = [viewer.pubkey, agent.pubkey];
  const h = await open(() => [relayRoster(members, 1_700_000_010)], false);
  const signal = new AbortController().signal;
  await expect(
    h.session.channelWrites.listsMember(id, agent.pubkey, signal),
  ).resolves.toBe(true);
  members = [viewer.pubkey];
  const again = await open(() => [relayRoster(members, 1_700_000_020)], false);
  await expect(
    again.session.channelWrites.listsMember(id, agent.pubkey, signal),
  ).resolves.toBe(false);
});

it("won't skip a channel as unchecked when the shared read that covered it failed, though its own read of another channel succeeded", async () => {
  const first = "88888888-8888-4888-8888-888888888888";
  const second = "99999999-9999-4999-8999-999999999999";
  const lists = [first, second].map((channelId) =>
    authorityRoster([agent.pubkey], 1_700_000_100, authority, [], channelId),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = await open(
    () => lists,
    false,
    async (filters) => {
      const metadataOf = (channelId: string) =>
        filters.some(
          (filter) =>
            filter.kinds?.includes(39000) && filter["#d"]?.includes(channelId),
        );
      // Another caller's strong read of the first channel is in flight and
      // fails once this caller has joined it.
      if (metadataOf(first)) {
        await gate;
        throw new Error("offline");
      }
      if (metadataOf(second)) release();
      return undefined;
    },
  );
  const shared = h.session.channels
    .settleMembership?.([first], { consistency: "strong" })
    .catch(() => {});
  await expect(
    removeAgentFromChannels(
      h.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/unconfirmed/);
  await shared;
  expect(h.publish).not.toHaveBeenCalled();
});

it("doesn't dismiss a receipt from a roster the writer's read never asked for when the channel gains an authority during it", async () => {
  let world: RelayEvent[] = [];
  let listing = false;
  const h = await open(
    () => world,
    false,
    async (filters, owner) => {
      const reading =
        listing &&
        filters.length === 1 &&
        filters[0]?.kinds?.length === 1 &&
        filters[0].kinds[0] === 39002 &&
        filters[0].authors?.includes(relay.pubkey) &&
        filters[0].limit === 1;
      if (!reading) return undefined;
      listing = false;
      // A replica delivers the channel's metadata and an authority's list,
      // which lists the viewer and omits the agent, while the relay's own list
      // is being read.
      world = [channel(), authorityRoster([viewer.pubkey], 1_700_000_100)];
      owner().session.channels.acceptDiscovery?.(world);
      // Discovery is now settled on the authority, which this read never asked.
      expect(owner().session.channels.membership?.(id)).toEqual({
        signer: authority.pubkey,
        status: "settled",
      });
      return [relayRoster([viewer.pubkey], 1_700_000_010)];
    },
  );
  listing = true;
  await expect(
    h.session.channelWrites.listsMember(
      id,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/Could not refresh channel membership/);
  expect(listing).toBe(false);
});

it("counts the viewer's promotion in an ordinary channel on a NIP-MA relay, never in an externally managed one", async () => {
  const ordinary = "88888888-8888-4888-8888-888888888888";
  const roles = [
    ["p", agent.pubkey, "", "owner"],
    ["p", viewer.pubkey, "", "member"],
  ];
  const held = [
    metadata(relay, ordinary, "ordinary", 1_700_000_050, [["t", "stream"]]),
    signed(relay, {
      kind: 39002,
      content: "",
      created_at: 1_700_000_100,
      tags: [["d", ordinary], ...roles],
    }),
    channel(),
    signed(authority, {
      kind: 39002,
      content: "",
      created_at: 1_700_000_100,
      tags: [["d", id], ["t", "stream"], ["P", authority.pubkey], ...roles],
    }),
  ];
  const h = await open(() => held, true);
  const { channels } = await h.session.channelWrites.memberChannels(
    agent.pubkey,
    new AbortController().signal,
    [],
  );
  expect(
    channels.map(({ id, viewerPromoted }) => [id, viewerPromoted]).sort(),
  ).toEqual([
    [id, false],
    [ordinary, true],
  ]);
});
