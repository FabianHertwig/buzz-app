import { afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import type { LiveCallbacks } from "./live";
import {
  flush,
  keypair,
  message,
  metadata,
  roster,
  scriptedTransport,
} from "./testing";

const viewer = keypair(),
  relay = keypair();
const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

it("asks again for unproven conversion lines once channels are listed, and after each reconnect", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    ...wire.transport,
    scope: "https://one.example",
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  owners.push(owner);
  const details = owner.session.channelDetails;
  const epoch = () => details?.conversionProofEpoch?.();
  expect(epoch()).toBe(0);

  live.state({ status: "connected", routes: [] });
  live.established();
  await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
  wire.next().respond([]);
  await vi.waitFor(() =>
    expect(owner.session.channels.list().status).toBe("ready"),
  );
  // Listed: a proof refused for want of access is worth another read.
  await vi.waitFor(() => expect(epoch()).toBeGreaterThan(0));
  await flush();
  const listed = epoch() ?? 0;

  live.state({ status: "retrying", routes: [] });
  live.state({ status: "connected", routes: [] });
  live.established();
  const roster = () =>
    wire.pending.findIndex(
      (entry) =>
        !entry.signal?.aborted && !entry.filters.some((filter) => filter["#d"]),
    );
  await vi.waitFor(() => expect(roster()).not.toBe(-1));
  wire.pending.splice(roster(), 1)[0]?.respond([]);
  await flush();
  // The list did not change, and the reconnect still asks.
  await vi.waitFor(() => expect(epoch()).toBeGreaterThan(listed));
});

it("alerts on a message by channel rules once the conversation's change has arrived", () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    ...wire.transport,
    scope: "https://one.example",
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  owners.push(owner);
  const id = "11111111-1111-4111-8111-111111111111";
  const peer = keypair();
  const members = [viewer.pubkey, peer.pubkey, keypair().pubkey];
  live.state({ status: "connected", routes: [] });
  live.receive([
    roster(relay, id, members, 10),
    metadata(relay, id, "Group DM", 10, [["t", "dm"]]),
  ]);
  const converted = [
    metadata(relay, id, "launch", 20, [["t", "stream"], ["private"]]),
    roster(relay, id, members, 20),
  ];
  const notice = message(peer, id, "converted", 21, [["conversion", "launch"]]);
  // The alert is decided as the message arrives, from the type known then.
  const seen: unknown[] = [];
  owner.session.subscribeIncoming((messages) => {
    for (const { channelId, messageId } of messages)
      seen.push(
        owner.session.unread.attention(channelId, messageId).category ?? "none",
      );
  });
  const earlier = message(peer, id, "hello", 15);
  live.receive([earlier], { phase: "live", channelId: id });
  // The relay delivers a conversion's change ahead of its notice.
  live.receive(converted);
  live.receive([notice], { phase: "live", channelId: id });
  expect(seen).toEqual(["direct", "none"]);
});
