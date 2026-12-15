import { expect, it } from "vitest";
import {
  channelMentionEvidenceSupported,
  createChannelMentionFeed,
} from "./channel-mention-feed";
import { keypair, message } from "./testing";

it("reads channel evidence only where /buzz/v1 version 2 lists it", () => {
  const buzz_v1 = { version: 2, base_path: "/buzz/v1" };
  const listed = ["nip-cl", "buzz-v1-channel-mentions"];
  expect(
    channelMentionEvidenceSupported({ buzz_v1, supported_extensions: listed }),
  ).toBe(true);
  // The relay names additions only where it serves /buzz/v1 itself.
  expect(
    channelMentionEvidenceSupported({ supported_extensions: listed }),
  ).toBe(false);
  expect(
    channelMentionEvidenceSupported({
      buzz_v1: { ...buzz_v1, version: 3 },
      supported_extensions: listed,
    }),
  ).toBe(false);
  expect(
    channelMentionEvidenceSupported({
      buzz_v1,
      supported_extensions: ["nip-cl"],
    }),
  ).toBe(false);
  // The earlier descriptor field is not a capability.
  expect(
    channelMentionEvidenceSupported({
      buzz_v1: { ...buzz_v1, channel_mentions: { version: 1 } },
    }),
  ).toBe(false);
  expect(channelMentionEvidenceSupported(null)).toBe(false);
});

it("keeps a continuation through muted pages and revisits them after unmute", async () => {
  const sender = keypair(),
    viewer = keypair();
  const event = message(sender, "room", "urgent", 20, [
    ["mention-all", "people"],
  ]);
  let muted = true;
  const paths: string[] = [];
  const feed = createChannelMentionFeed({
    viewer: viewer.pubkey,
    muted: () => muted,
    host: {
      async request(path) {
        paths.push(path);
        const cursor = new URL(path, "https://example.org").searchParams.get(
          "before",
        );
        return Response.json({
          rows: [
            {
              kind: "mention",
              id: event.id,
              channel_id: "room",
              mention_kind: "channel",
              audience: "people",
            },
          ],
          next: cursor ? `${cursor}a` : "a",
        });
      },
    },
    read: async () => [event],
    retain: () => {},
  });
  const signal = new AbortController().signal;
  expect(await feed.read(true, signal, () => {})).toEqual({
    events: [],
    more: true,
  });
  expect(paths).toHaveLength(4);
  await feed.read(false, signal, () => {});
  expect(paths[4]).toContain("before=aaaa");
  muted = false;
  const result = await feed.read(true, signal, () => {});
  expect(result.events).toEqual([event]);
  expect(paths[8]).not.toContain("before=");
});

it("does not trust mismatched signed content and retries the same page after hydration fails", async () => {
  const sender = keypair(),
    viewer = keypair();
  const event = message(sender, "room", "ordinary", 20);
  let fail = true;
  const paths: string[] = [];
  const retained: string[] = [];
  const feed = createChannelMentionFeed({
    viewer: viewer.pubkey,
    muted: () => false,
    host: {
      async request(path) {
        paths.push(path);
        return Response.json({
          rows: [
            {
              kind: "mention",
              id: event.id,
              channel_id: "room",
              mention_kind: "channel",
              audience: "people",
            },
          ],
          next: null,
        });
      },
    },
    read: async () => {
      if (fail) throw new Error("disconnected");
      return [event];
    },
    retain: (events) => retained.push(...events.map((e) => e.id)),
  });
  const signal = new AbortController().signal;
  await expect(feed.read(true, signal, () => {})).rejects.toThrow(
    "disconnected",
  );
  fail = false;
  expect(await feed.read(false, signal, () => {})).toEqual({
    events: [],
    more: false,
  });
  expect(paths[1]).toBe(paths[0]);
  expect(retained).toEqual([]);
});
