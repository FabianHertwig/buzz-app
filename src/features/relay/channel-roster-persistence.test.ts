import { afterEach, expect, it, vi } from "vitest";
import {
  createChannelRosterPersistence,
  type LegacyRoster,
} from "./channel-roster-persistence";
import type { RelayEvent } from "./events";
import { installFakeIndexedDb } from "./fake-idb";
import { keypair, metadata, signed } from "./testing";

afterEach(() => vi.unstubAllGlobals());

const relay = keypair(),
  viewer = keypair(),
  authority = keypair(),
  next = keypair(),
  third = keypair();
const channel = "44444444-4444-4444-8444-444444444444";
const roster = (
  signer: ReturnType<typeof keypair>,
  created_at: number,
): RelayEvent =>
  signed(signer, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["p", authority.pubkey, "", "owner"],
      ["p", viewer.pubkey, "", "member"],
    ],
  });
const naming = (key: ReturnType<typeof keypair>, created_at: number) =>
  metadata(relay, channel, "decided", created_at, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", key.pubkey],
  ]);

/** Two windows of one device share the stores and the startup row. */
function windows() {
  installFakeIndexedDb((name, value) => vi.stubGlobal(name, value));
  let startup: LegacyRoster | undefined;
  const legacy = {
    read: async () => startup,
    mark: async (_previous: LegacyRoster | undefined, rosterEpoch: string) => {
      startup = { ...startup, rosterEpoch };
      return true;
    },
  };
  return () => createChannelRosterPersistence("viewer:relay", legacy);
}

it("keeps a newer saved roster when an older window saves, though the saved metadata is ahead of the chain", async () => {
  const open = windows();
  const savedAt = Date.now();
  const first = open();
  const second = open();
  const source = { relayAuthor: relay.pubkey, savedAt };
  // The first window had A's list, which both windows trusted.
  await first.write(
    source,
    new Map([
      [
        channel,
        {
          events: [
            roster(authority, 1_700_000_100),
            naming(authority, 1_700_000_050),
          ],
          observedAt: savedAt - 3000,
        },
      ],
    ]),
  );
  // The second window read it, and still trusts A.
  await second.read(relay.pubkey, savedAt);
  // The first window followed A's handoff to B and saved B's confirmed list,
  // with newer metadata that already names C: it awaits B's signed handoff.
  await first.write(
    { relayAuthor: relay.pubkey, savedAt: savedAt + 1000 },
    new Map([
      [
        channel,
        {
          events: [roster(next, 1_700_000_400), naming(third, 1_700_000_300)],
          observedAt: savedAt - 1000,
        },
      ],
    ]),
  );
  // The older window then saves its own, older A roster.
  await second.write(
    { relayAuthor: relay.pubkey, savedAt: savedAt + 2000 },
    new Map([
      [
        channel,
        {
          events: [
            roster(authority, 1_700_000_150),
            naming(authority, 1_700_000_050),
          ],
          observedAt: savedAt - 500,
        },
      ],
    ]),
  );
  // A restart reads B's list, not A's, beside the newer metadata.
  const saved = (await open().read(relay.pubkey, savedAt + 3000)) as
    | RelayEvent[]
    | undefined;
  expect(saved?.map((event) => [event.kind, event.pubkey])).toEqual([
    [39002, next.pubkey],
    [39000, relay.pubkey],
  ]);
});
