import { afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import type { LiveCallbacks } from "./live";
import {
  flush,
  keypair,
  message,
  metadata,
  roster,
  type Scripted,
  scriptedTransport,
  signed,
} from "./testing";
import {
  conversionNoticeTemplate,
  directMessageConversionTemplate,
} from "./channel-details-protocol";

const viewer = keypair(),
  relay = keypair();
const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

it("proves a conversion line once channels are listed, and again after a reconnect", async () => {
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
  const notice = signed(peer, {
    ...conversionNoticeTemplate(id, "launch"),
    created_at: 100,
  });
  const stored = signed(
    peer,
    directMessageConversionTemplate(id, "launch", notice),
  );
  const channel = [
    roster(relay, id, [viewer.pubkey, peer.pubkey], 20),
    metadata(relay, id, "launch", 20, [["t", "stream"], ["private"]]),
  ];
  const details = owner.session.channelDetails;
  // As a timeline does: ask, and ask again whenever the service says to.
  let proven: unknown;
  const ask = () =>
    details
      ?.conversionProof?.(id, notice.id)
      .then((proof) => {
        proven = proof;
      })
      .catch(() => {});
  details?.subscribe?.(() => void ask());
  // The relay's stored conversions, answered by the test.
  const conversions = () =>
    wire.pending.filter(
      (entry) =>
        !entry.signal?.aborted &&
        entry.filters.some((filter) => filter.kinds?.includes(9002)),
    );
  const answer = async (reply: (entry: Scripted) => void) => {
    await vi.waitFor(() => expect(conversions()).not.toHaveLength(0));
    for (const entry of conversions()) {
      wire.pending.splice(wire.pending.indexOf(entry), 1);
      reply(entry);
    }
    await flush();
  };
  const list = async () => {
    const listing = () =>
      wire.pending.findIndex(
        (entry) =>
          !entry.signal?.aborted &&
          !entry.filters.some(
            (filter) => filter["#d"] || filter.kinds?.includes(9002),
          ),
      );
    await vi.waitFor(() => expect(listing()).not.toBe(-1));
    wire.pending.splice(listing(), 1)[0]?.respond(channel);
  };

  // Asked before the relay can answer: nothing is proven.
  void ask();
  await answer((entry) => entry.fail(new Error("offline")));
  expect(proven).toBeUndefined();

  live.state({ status: "connected", routes: [] });
  live.established();
  // Connected: asked again, while the channel list is still being read.
  await answer((entry) => entry.fail(new Error("offline")));
  expect(proven).toBeUndefined();
  // Listed: asked once more, before any reconnect.
  await list();
  await answer((entry) => entry.fail(new Error("offline")));
  expect(proven).toBeUndefined();

  live.state({ status: "retrying", routes: [] });
  live.state({ status: "connected", routes: [] });
  live.established();
  // Reconnected: asked again, and now the relay answers.
  await answer((entry) => entry.respond([stored]));
  await vi.waitFor(() =>
    expect(proven).toEqual({ by: peer.pubkey, name: "launch" }),
  );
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
