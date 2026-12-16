import { expect, it, vi } from "vitest";
import type { RelayEvent } from "./events";
import type { HeadPersistence } from "./persistence";
import { mergeEvents } from "./channel-roster-persistence";
import { matchesEvent } from "./projection";
import { createRelaySession } from "./session";
import {
  cachedRoster,
  keypair,
  metadata,
  scriptedTransport,
  signed,
} from "./testing";

const relay = keypair(),
  viewer = keypair(),
  authority = keypair();
const channel = "44444444-4444-4444-8444-444444444444";
const decided = metadata(relay, channel, "decided", undefined, [
  ["private"],
  ["t", "stream"],
  ["membership_authority", authority.pubkey],
]);
const list: RelayEvent = signed(authority, {
  kind: 39002,
  content: "",
  created_at: 1_700_000_100,
  tags: [
    ["d", channel],
    ["t", "stream"],
    ["P", authority.pubkey],
    ["valid_until", "1700003700"],
    ["p", authority.pubkey, "", "owner"],
    ["p", viewer.pubkey, "", "member"],
  ],
});

it("lists a channel whose authority signs its roster", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    membershipAuthority: true,
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    wire.next().respond([list]);
    // The roster names no relay-known channel yet: its metadata is read next.
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        request.respond(
          request.filters[0]?.["#d"]?.includes(channel) ? [decided] : [],
        );
      expect(owner.session.live.snapshot().roster.state).toBe("verified");
    });
    expect(channels.list().channels).toEqual([
      expect.objectContaining({
        id: channel,
        name: "decided",
        viewerRole: "member",
        membershipAuthority: authority.pubkey,
      }),
    ]);
  } finally {
    owner.dispose();
  }
});

it("restores a saved channel whose authority signs its roster", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const persistence: HeadPersistence = {
    read: async () => [],
    roster: cachedRoster(relay.pubkey, [list, decided]),
    writeStartup: async () => {},
    write: async () => {},
    remove: async () => {},
    retain: async () => {},
    clear: async () => {},
    close: () => {},
  };
  const owner = createRelaySession(
    { ...wire.transport, membershipAuthority: true },
    { persistence, prepared: true },
  );
  try {
    await owner.restore();
    expect(owner.session.channels.get?.(channel)).toMatchObject({
      cached: true,
      membershipAuthority: authority.pubkey,
    });
  } finally {
    owner.dispose();
  }
});

it("checks writes and mentions against the authority's roster", async () => {
  const events = [list, decided];
  const publish = vi.fn(async () => {});
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) =>
        filters.flatMap((filter) =>
          events
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        ),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish,
      },
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().status).toBe("ready"),
    );
    await expect(
      owner.session.channelWrites.refreshMembership(channel),
    ).resolves.toMatchObject({ id: channel });
    // A mention is checked against a fresh roster before it is sent.
    owner.session.outbox?.send({
      kind: 9,
      content: "hello",
      tags: [
        ["h", channel],
        ["p", authority.pubkey],
      ],
    });
    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 9, content: "hello" }),
        expect.anything(),
      ),
    );
  } finally {
    owner.dispose();
  }
});

it("saves a newer authority roster over an older incoming one, never another signer's", () => {
  const older: RelayEvent = signed(authority, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_050,
    tags: list.tags,
  });
  const forged: RelayEvent = signed(relay, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_200,
    tags: list.tags,
  });
  const saved = (events: RelayEvent[]) => ({
    scope: "scope",
    channelId: channel,
    events,
  });
  expect(
    mergeEvents(
      [older, decided],
      saved([list, decided]) as never,
      relay.pubkey,
    ),
  ).toEqual([list, decided]);
  expect(
    mergeEvents(
      [list, decided],
      saved([forged, decided]) as never,
      relay.pubkey,
    ),
  ).toEqual([list, decided]);
});

it("counts an unjoined directory channel's members from its authority's roster", async () => {
  const open = "55555555-5555-4555-8555-555555555555";
  const browsed = metadata(relay, open, "browsed", undefined, [
    ["t", "stream"],
    ["membership_authority", authority.pubkey],
  ]);
  const roster = (signer: ReturnType<typeof keypair>, members: number) =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at: 1_700_000_100,
      tags: [
        ["d", open],
        ["t", "stream"],
        ...Array.from({ length: members }, () => [
          "p",
          keypair().pubkey,
          "",
          "member",
        ]),
      ],
    });
  const events = [browsed, roster(authority, 3), roster(relay, 7)];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().status).toBe("ready"));
    await channels.readDirectory?.();
    // Only the authority's list counts, never the relay's.
    expect((await channels.readMemberCounts?.([open]))?.counts).toEqual(
      new Map([[open, 3]]),
    );
  } finally {
    owner.dispose();
  }
});
