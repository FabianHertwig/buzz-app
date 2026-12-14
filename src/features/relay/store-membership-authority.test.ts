import { expect, it, vi } from "vitest";
import type { RelayEvent } from "./events";
import type { HeadPersistence } from "./persistence";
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
