import { afterEach, expect, it, vi } from "vitest";
import {
  conversionNoticeTemplate,
  directMessageConversionTemplate,
} from "../relay/channel-details-protocol";
import type { ReadFilter, RelayEvent } from "../relay/events";
import { flush, keypair, metadata, roster, signed } from "../relay/testing";
import { cleanups, setup } from "./messages-testing";

afterEach(async () => {
  for (const stop of cleanups.splice(0)) await stop();
});

const id = "11111111-1111-4111-8111-111111111111";

/** A group DM whose change to a channel never reached this app: the relay
 * holds the channel's records and whatever conversions the test stores. */
async function staleDm(
  conversions: (filters: readonly ReadFilter[]) => unknown,
) {
  const h = await setup();
  const members = [h.viewer.pubkey, h.peer.pubkey, keypair().pubkey];
  h.emit([
    roster(h.relay, id, members, 10),
    metadata(h.relay, id, "Group DM", 10, [["t", "dm"]]),
  ]);
  const now = [
    metadata(h.relay, id, "launch", 20, [["t", "stream"], ["private"]]),
    signed(h.relay, {
      kind: 39001,
      content: "",
      created_at: 20,
      tags: [
        ["d", id],
        ["p", h.peer.pubkey, "owner"],
      ],
    }),
    roster(h.relay, id, members, 20),
  ];
  h.query.mockImplementation(async (filters) => {
    const kinds = filters.flatMap((filter) => filter.kinds ?? []);
    if (kinds.includes(9002))
      return (await conversions(filters)) as RelayEvent[];
    return kinds.includes(39000) ? now : [];
  });
  const type = () =>
    h.owner.session.channels
      .list()
      .channels.find((channel) => channel.id === id)?.channelType;
  const notice = signed(h.peer, conversionNoticeTemplate(id, "launch"));
  const arrive = () => h.emit([notice], "live", id);
  return { ...h, notice, arrive, type };
}

it.each([
  ["", false],
  [", stored without a description", true],
] as const)(
  "shows no alert for the notice of a conversion whose change never arrived%s, and lists the conversation as a channel",
  async (_case, bare) => {
    let answer!: (stored: RelayEvent[]) => void;
    const asked = new Promise<RelayEvent[]>((resolve) => {
      answer = resolve;
    });
    const h = await staleDm(() => asked);
    // An earlier direct message alerts, so nothing else holds the next one.
    h.emit(
      [
        signed(h.peer, {
          kind: 9,
          content: "hello",
          created_at: Math.floor(Date.now() / 1000),
          tags: [["h", id]],
        }),
      ],
      "live",
      id,
    );
    await vi.waitFor(() => expect(h.show).toHaveBeenCalledOnce());
    h.arrive();
    // Held while the relay is asked.
    await flush();
    expect(h.show).toHaveBeenCalledOnce();
    const command = directMessageConversionTemplate(id, "launch", h.notice);
    answer([
      signed(h.peer, {
        ...command,
        tags: command.tags.filter(([key]) => !bare || key !== "about"),
      }),
    ]);
    await vi.waitFor(() => expect(h.type()).toBe("stream"));
    await flush();
    expect(h.show).toHaveBeenCalledOnce();
  },
);

it.each([
  ["no stored conversion names it", () => () => []],
  [
    "the stored conversion carries another message",
    (h: { peer: ReturnType<typeof keypair> }) => () => [
      signed(
        h.peer,
        directMessageConversionTemplate(
          id,
          "launch",
          signed(h.peer, {
            ...conversionNoticeTemplate(id, "launch"),
            created_at: 5,
          }),
        ),
      ),
    ],
  ],
  [
    "the stored conversion names it beside a tag no conversion has",
    (h: { peer: ReturnType<typeof keypair>; notice: RelayEvent }) => () => {
      const command = directMessageConversionTemplate(id, "launch", h.notice);
      return [
        signed(h.peer, { ...command, tags: [...command.tags, ["p", id]] }),
      ];
    },
  ],
  [
    "the stored conversion names two messages",
    (h: { peer: ReturnType<typeof keypair>; notice: RelayEvent }) => () => {
      const command = directMessageConversionTemplate(id, "launch", h.notice);
      return [
        signed(h.peer, {
          ...command,
          tags: [...command.tags, ["e", "0".repeat(64)]],
        }),
      ];
    },
  ],
  ["the lookup fails", () => () => Promise.reject(new Error("offline"))],
] as const)(
  "alerts as a direct message on a tagged message when %s",
  async (_case, answer) => {
    let conversions: () => unknown = () => [];
    const h = await staleDm(() => conversions());
    conversions = answer(h);
    h.arrive();
    await vi.waitFor(() => expect(h.show).toHaveBeenCalledOnce());
    expect(h.type()).toBe("dm");
  },
);

it("asks the relay nothing about an untagged direct message", async () => {
  const asked = vi.fn(() => []);
  const h = await staleDm(asked);
  h.emit(
    [
      signed(h.peer, {
        kind: 9,
        content: "hello",
        created_at: Math.floor(Date.now() / 1000),
        tags: [["h", id]],
      }),
    ],
    "live",
    id,
  );
  await vi.waitFor(() => expect(h.show).toHaveBeenCalledOnce());
  expect(asked).not.toHaveBeenCalled();
});
