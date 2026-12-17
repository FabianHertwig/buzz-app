import { expect, it, vi } from "vitest";
import type { RelayEvent } from "./events";
import { matchesEvent } from "./projection";
import { createRelaySession } from "./session";
import { flush, keypair, metadata, signed } from "./testing";

// A complete scan keeps the channels a returned list names the viewer in. A
// lagging replica can return an older list that still names the viewer while a
// newer one is held: that keeps the channel, and never grants it again once the
// held list omits the viewer.
const viewer = keypair(),
  relay = keypair(),
  authority = keypair();
const id = "55555555-5555-4555-8555-555555555555";
const T = 1_700_000_000;

const relayList = (members: readonly string[], created_at: number) =>
  signed(relay, {
    kind: 39002,
    content: "",
    created_at,
    tags: [["d", id], ...members.map((key) => ["p", key, "", "member"])],
  });
const authorityList = (members: readonly string[], created_at: number) =>
  signed(authority, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", id],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["p", authority.pubkey, "", "owner"],
      ...members.map((key) => ["p", key, "", "member"]),
    ],
  });

function open(membershipAuthority: boolean, initial: RelayEvent[]) {
  let served = initial;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    ...(membershipAuthority ? { membershipAuthority: true as const } : {}),
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        served
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const scan = async () => {
    owner.session.channels.refreshList?.();
    for (let tick = 0; tick < 30; tick++) await flush();
  };
  return {
    owner,
    channels: owner.session.channels,
    serve: (events: RelayEvent[]) => {
      served = events;
    },
    scan,
  };
}

const privateChannel = (created_at: number, authorityKey?: string) =>
  metadata(relay, id, "stream", created_at, [
    ["private"],
    ["t", "stream"],
    ...(authorityKey ? [["membership_authority", authorityKey]] : []),
  ]);

it("keeps a channel when a lagging replica's scan returns an older relay list naming the viewer", async () => {
  const h = open(false, [
    privateChannel(T),
    relayList([viewer.pubkey], T + 20),
  ]);
  try {
    h.channels.ensureList();
    await vi.waitFor(() => expect(h.channels.list().channels).toHaveLength(1));
    h.serve([privateChannel(T), relayList([viewer.pubkey], T + 10)]);
    await h.scan();
    expect(h.channels.list().channels).toHaveLength(1);
  } finally {
    h.owner.dispose();
  }
});

it("keeps a channel when a lagging replica's scan returns the authority's older list naming the viewer", async () => {
  const h = open(true, [
    privateChannel(T, authority.pubkey),
    authorityList([viewer.pubkey], T + 20),
  ]);
  try {
    h.channels.ensureList();
    await vi.waitFor(() => expect(h.channels.list().channels).toHaveLength(1));
    h.serve([
      privateChannel(T, authority.pubkey),
      authorityList([viewer.pubkey], T + 10),
    ]);
    await h.scan();
    expect(h.channels.list().channels).toHaveLength(1);
  } finally {
    h.owner.dispose();
  }
});

it("doesn't grant the channel again from an older list once the held list omits the viewer", async () => {
  const h = open(false, [
    privateChannel(T),
    relayList([viewer.pubkey], T + 10),
  ]);
  try {
    h.channels.ensureList();
    await vi.waitFor(() => expect(h.channels.list().channels).toHaveLength(1));
    // The viewer is removed: the newer list omits them, so a scan has no list.
    h.serve([privateChannel(T), relayList([], T + 20)]);
    await h.scan();
    await vi.waitFor(() => expect(h.channels.list().channels).toEqual([]));
    // An exact read takes the newer list, which a viewer-scoped scan never
    // returns once it omits the viewer.
    await h.owner.session.read([
      { kinds: [39002], "#d": [id], limit: 1, consistency: "strong" },
    ]);
    // A lagging replica serves the older list that still names them.
    h.serve([privateChannel(T), relayList([viewer.pubkey], T + 10)]);
    await h.scan();
    expect(h.channels.list().channels).toEqual([]);
  } finally {
    h.owner.dispose();
  }
});
