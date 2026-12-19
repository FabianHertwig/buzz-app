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
import type { RelayEvent } from "./events";
import { PublishRejected } from "./outbox";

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

it.each([
  ["another member converted it first", false],
  ["the viewer's own conversion went through under another name", true],
] as const)(
  "lists the conversation as a channel when converting finds that %s",
  async (_case, own) => {
    const id = "11111111-1111-4111-8111-111111111111";
    const members = [viewer.pubkey, keypair().pubkey, keypair().pubkey];
    // The relay's records. No live update of them ever reaches this app.
    let type = "dm";
    const stored: RelayEvent[] = [];
    const at = () => (type === "dm" ? 20 : 30);
    const records = () => [
      metadata(relay, id, type === "dm" ? "Group DM" : "theirs", at(), [
        ["t", type],
        ["private"],
      ]),
      signed(relay, {
        kind: 39001,
        content: "",
        created_at: at(),
        tags: [
          ["d", id],
          ...(type === "dm" ? [] : [["p", members[1] ?? "", "owner"]]),
        ],
      }),
      roster(relay, id, members, at()),
    ];
    const sign = async (template: Parameters<typeof signed>[1]) =>
      signed(viewer, {
        ...template,
        tags: template.tags.map((tag) => [...tag]),
      });
    let live!: LiveCallbacks;
    const owner = createRelaySession({
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      media: () => undefined,
      query: async (filters) => {
        const kinds = filters.flatMap((filter) => filter.kinds ?? []);
        if (kinds.includes(9002)) return stored;
        return kinds.includes(39000) ? records() : [];
      },
      writer: { sign, publish: async () => {} },
      channelDetails: {
        sign,
        publish: async () => {
          type = "stream";
          throw new PublishRejected("only a DM can become a channel");
        },
      },
      directMessageConversion: true,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    } as Parameters<typeof createRelaySession>[0]);
    owners.push(owner);
    live.state({ status: "connected", routes: [] });
    live.receive(records());
    const listed = () =>
      owner.session.channels.list().channels.find((item) => item.id === id)
        ?.channelType;
    expect(listed()).toBe("dm");
    if (own) {
      type = "stream";
      stored.push(
        signed(
          viewer,
          directMessageConversionTemplate(
            id,
            "theirs",
            signed(viewer, conversionNoticeTemplate(id, "theirs")),
          ),
        ),
      );
    }
    await expect(
      owner.session.channelDetails.convertDirectMessage?.(id, "launch"),
    ).rejects.toThrow();
    expect(listed()).toBe("stream");
  },
);
