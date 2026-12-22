import { assert, expect, it, vi } from "vitest";
import {
  namedWithoutNotifying,
  profileMentionParts,
  renderedProfileMentionParts,
} from "../messages/profile-mentions";
import { collapseTeams } from "../messages/team-chips";
import { createMessages } from "./messages";
import {
  messageTokenTags,
  signMessageTokens,
  tokensTextDigest,
} from "../messages/message-tokens";
import { createOutbox } from "./outbox";
import { currentMessageChips, foldMessages } from "./fold";
import type { ComposerToken } from "../messages/composer-token";
import { keypair, message, signed } from "./testing";
import {
  eventDto,
  type EventData,
  type ReadFilter,
  type RelayEvent,
} from "./events";
import type { ProfileQueries } from "./profile-directory";
import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "nostr-tools/utils";

const author = keypair();
const other = keypair();
const root = message(other, "channel", "A thread", 1);
const reply = message(author, "channel", "Hello :wave:", 2, [
  ["e", root.id, "", "reply"],
  ["p", other.pubkey],
  ["emoji", "wave", "https://example.com/wave.png"],
  ["imeta", "url https://example.com/photo.png", "m image/png"],
]);
function setup(events: EventData[] = [root, reply], allowed = true) {
  const writer = {
    kinds: [9, 5, 40003],
    sign: vi.fn(async (event) => signed(author, event)),
    publish: vi.fn(async (_event: RelayEvent) => {}),
  };
  const { outbox, observe } = createOutbox(author.pubkey, writer, {
    load: () => [],
    save: () => {},
  });
  const messages = createMessages(
    outbox,
    author.pubkey,
    (id) => events.find((event) => event.id === id),
    () => [],
    () => {},
    () => allowed,
  );
  const row =
    foldMessages("channel", other.pubkey, events, {
      includeReplies: true,
    }).find((row) => row.id === reply.id) ??
    foldMessages("channel", other.pubkey, [reply], { includeReplies: true })[0];
  assert.exists(row);
  return { outbox, messages, row, writer, observe };
}
it("signs a fresh top-level message and folds its provenance, emoji, attachment and mention display", async () => {
  const { messages, row, outbox, writer } = setup();
  await outbox.ready();
  const currentRoot = foldMessages("channel", other.pubkey, [root])[0];
  assert.exists(currentRoot);
  await messages.sendToChannel(row, {
    ...currentRoot,
    content: "<!-- private draft -->",
  });
  await vi.waitFor(() => expect(writer.publish).toHaveBeenCalledOnce());
  const event = outbox.snapshot()[0]?.event;
  assert.exists(event);
  expect(event.id).not.toBe(reply.id);
  expect(event.pubkey).toBe(author.pubkey);
  expect(event.kind).toBe(9);
  expect(event.content).toBe(row.content);
  expect(event.tags).toContainEqual(["h", "channel"]);
  expect(event.tags).toContainEqual(["buzz:sent-from-thread", root.id]);
  expect(event.tags.some(([name]) => name === "e" || name === "p")).toBe(false);
  const shared = foldMessages("channel", other.pubkey, [event])[0];
  assert.exists(shared);
  expect(shared.threadRootId).toBeUndefined();
  expect(shared.sentFromThread).toEqual({ rootId: root.id });
  expect(shared.emoji).toEqual(row.emoji);
  expect(shared.attachments).toEqual(row.attachments);
  expect(shared.mentionReferences).toEqual([other.pubkey]);
});
it("keeps a tagged team whole without notifying its members again", async () => {
  const mate = keypair();
  const members = [other.pubkey, mate.pubkey];
  const tagged = message(author, "channel", "@Ada @Mate look", 2, [
    ["e", root.id, "", "reply"],
    ["p", other.pubkey],
    ["mention", mate.pubkey],
    ["buzz:team", "Ops Crew", ...members],
  ]);
  const { messages, outbox } = setup([root, tagged]);
  await outbox.ready();
  const row = foldMessages("channel", other.pubkey, [root, tagged], {
    includeReplies: true,
  }).find(({ id }) => id === tagged.id);
  assert.exists(row);
  await messages.sendToChannel(row);
  const event = outbox.snapshot()[0]?.event;
  assert.exists(event);
  expect(event.tags.some(([name]) => name === "p")).toBe(false);
  const shared = foldMessages("channel", other.pubkey, [event])[0];
  assert.exists(shared);
  const profiles = new Map([
    [other.pubkey, { name: "Ada" }],
    [mate.pubkey, { name: "Mate" }],
  ]);
  expect(
    collapseTeams(renderedProfileMentionParts(shared, profiles), shared),
  ).toContainEqual(
    expect.objectContaining({
      text: "@Ada @Mate",
      team: { name: "Ops Crew", members },
    }),
  );
  expect(members.some((key) => namedWithoutNotifying(shared, key))).toBe(false);
});
it("copies the edited body and edited attachment provenance", async () => {
  const edit = signed(author, {
    kind: 40003,
    created_at: 3,
    content: "Edited reply",
    tags: [
      ["e", reply.id],
      ["h", "channel"],
      ["imeta", "url https://example.com/new.png", "m image/png"],
    ],
  });
  const { messages, row, outbox } = setup([root, reply, edit]);
  await messages.sendToChannel(row);
  const event = outbox.snapshot()[0]?.event;
  assert.exists(event);
  expect(event.content).toBe("Edited reply");
  expect(event.tags).toContainEqual(edit.tags[2]);
  expect(event.tags).not.toContainEqual(
    reply.tags.find(([name]) => name === "imeta"),
  );
  expect(event.tags.some(([name]) => name === "p")).toBe(false);
});
it("rejects third-party authors, pending messages, mismatched destinations and unavailable membership", async () => {
  const { messages, row, outbox } = setup();
  for (const invalid of [
    { ...row, authorId: other.pubkey },
    { ...row, delivery: "sending" as const },
    { ...row, channelId: "elsewhere" },
    { ...row, threadRootId: "a".repeat(64) },
  ]) {
    await expect(messages.sendToChannel(invalid)).rejects.toThrow();
  }
  await expect(
    setup([root, reply], false).messages.sendToChannel(row),
  ).rejects.toThrow(/write access/);
  await expect(setup([root]).messages.sendToChannel(row)).rejects.toThrow(
    /Load/,
  );
  expect(outbox.snapshot()).toHaveLength(0);
});
it("ignores malformed provenance on received messages", () => {
  const invalid = message(author, "channel", "Hello", 4, [
    ["buzz:sent-from-thread", "invalid"],
  ]);
  expect(
    foldMessages("channel", other.pubkey, [invalid])[0]?.sentFromThread,
  ).toBeUndefined();
});

it("rejects a loaded reply authored by someone else even when the caller changes the displayed author", async () => {
  const foreign = message(other, "channel", "Other reply", 3, [
    ["e", root.id, "", "reply"],
  ]);
  const { messages, row, outbox } = setup([root, reply, foreign]);
  await expect(
    messages.sendToChannel({ ...row, id: foreign.id }),
  ).rejects.toThrow(/Only your own/);
  expect(outbox.snapshot()).toHaveLength(0);
});
it("preserves attachment-only replies", async () => {
  const image = message(author, "channel", "", 3, [
    ["e", root.id, "", "reply"],
    ["imeta", "url https://example.com/photo.png", "m image/png"],
  ]);
  const { messages, outbox } = setup([root, image]);
  const row = foldMessages("channel", other.pubkey, [image], {
    includeReplies: true,
  })[0];
  assert.exists(row);
  await messages.sendToChannel(row);
  const event = outbox.snapshot()[0]?.event;
  assert.exists(event);
  expect(event.content).toBe("https://example.com/photo.png");
  expect(
    foldMessages("channel", other.pubkey, [event])[0]?.attachments,
  ).toEqual(row.attachments);
});

it("shares a compact excerpt from the reconciled root, omitting spoilers and markup", async () => {
  const { messages, row, outbox } = setup();
  const currentRoot = foldMessages("channel", other.pubkey, [root])[0];
  assert.exists(currentRoot);
  await messages.sendToChannel(row, {
    ...currentRoot,
    content:
      "**Updated** <!-- private draft --> [layout](https://example.org) [map][route] ![Image](https://example.org/map.png) ||secret |<!-- -->| hidden|| https://example.org/bare\n\n" +
      '[route]: https://example.org/map "map title"\n[unused]: https://example.org/path "route\nnote"\n\n' +
      "😀".repeat(80),
  });
  const tag = outbox
    .snapshot()[0]
    ?.event.tags.find(([name]) => name === "buzz:sent-from-thread");
  expect(tag?.[2]).toBe(`Updated layout map ${"😀".repeat(44)}…`);
  expect(tag?.[2]).not.toContain("secret");
  expect(tag?.[2]).not.toContain("hidden");
  expect(tag?.[2]).not.toContain("https:");
  expect(Array.from(tag?.[2] ?? "")).toHaveLength(64);
  expect(tag?.[2]?.endsWith("…")).toBe(true);
});

it.each([
  ["Use `||` for OR. ||route note|| .", "Use || for OR. ."],
  ["\\|\\| escaped ||private||", "|| escaped"],
  [
    "**Bold** ~~edited~~ ||left\n\nright|| and\n\n||private||",
    "Bold edited ||left right|| and",
  ],
  ["Visible ||open", "Visible ||open"],
  ["Trail map\n\n[^unused]: route note for later", "Trail map"],
  ["[^unused]: route note for later", undefined],
  [
    "Trail[^used] map\n\n[^used]: visible in the footer ||private||\n[^unused]: hidden",
    "Trail map visible in the footer",
  ],
  [
    '```\n[example]: https://example.org "visible title"\n[^note]: visible code\n```',
    '[example]: "visible title" [^note]: visible code',
  ],
])("shares only the visible root prose in %s", async (content, excerpt) => {
  const { messages, row, outbox } = setup();
  const currentRoot = foldMessages("channel", other.pubkey, [root])[0];
  assert.exists(currentRoot);
  await messages.sendToChannel(row, { ...currentRoot, content });
  expect(outbox.snapshot()[0]?.event.tags).toContainEqual([
    "buzz:sent-from-thread",
    root.id,
    ...(excerpt ? [excerpt] : []),
  ]);
});
it("omits the excerpt when the supplied root belongs to another conversation", async () => {
  const { messages, row, outbox } = setup();
  await messages.sendToChannel(row, {
    ...row,
    id: root.id,
    channelId: "elsewhere",
    content: "Unrelated",
  });
  expect(outbox.snapshot()[0]?.event.tags).toContainEqual([
    "buzz:sent-from-thread",
    root.id,
  ]);
});

it("does not restore display-only mention bindings when sharing an edited reply", async () => {
  const original = message(author, "channel", "Hello @Other", 2, [
    ["e", root.id, "", "reply"],
    ["mention", other.pubkey],
  ]);
  const edit = signed(author, {
    kind: 40003,
    created_at: 3,
    content: "Edited @Other",
    tags: [
      ["e", original.id],
      ["h", "channel"],
    ],
  });
  const { messages, outbox } = setup([root, original, edit]);
  const rows = foldMessages("channel", other.pubkey, [root, original, edit], {
    includeReplies: true,
  });
  const row = rows.find((item) => item.id === original.id);
  assert.exists(row);
  const profiles = new Map([[other.pubkey, { name: "Other" }]]);
  expect(row.mentionReferences).toEqual([other.pubkey]);
  expect(profileMentionParts(row, profiles)).toEqual([
    { text: "Edited @Other" },
  ]);
  await messages.sendToChannel(row);
  const event = outbox.snapshot()[0]?.event;
  assert.exists(event);
  const shared = foldMessages("channel", other.pubkey, [event])[0];
  assert.exists(shared);
  expect(shared.edited).toBeFalsy();
  expect(profileMentionParts(shared, profiles)).toEqual([
    { text: "Edited @Other" },
  ]);
});

it("shares a relay-attributed reply with edited media only under explicit signing authority", async () => {
  const attributed = signed(other, {
    kind: 9,
    content: "Original",
    created_at: 5,
    tags: [
      ["h", "channel"],
      ["e", root.id, "", "reply"],
      ["actor", author.pubkey],
    ],
  });
  const edit = signed(author, {
    kind: 40003,
    content: "Edited attributed reply",
    created_at: 6,
    tags: [
      ["h", "channel"],
      ["e", attributed.id],
      ["imeta", "url https://example.com/new.png", "m image/png"],
    ],
  });
  const { messages, outbox } = setup([root, attributed, edit]);
  const row = foldMessages("channel", other.pubkey, [root, attributed, edit], {
    includeReplies: true,
    signingAuthority: other.pubkey,
  }).find((item) => item.id === attributed.id);
  assert.exists(row);
  expect(row.authorId).toBe(author.pubkey);
  await expect(messages.sendToChannel(row)).rejects.toThrow(/Only your own/);
  const trusted = createMessages(
    outbox,
    author.pubkey,
    (id) => [root, attributed, edit].find((event) => event.id === id),
    () => [],
    () => {},
    () => true,
    undefined,
    undefined,
    other.pubkey,
  );
  await trusted.sendToChannel(row);
  await outbox.ready();
  const sent = outbox.snapshot()[0]?.event;
  assert.exists(sent);
  expect(sent.content).toBe("Edited attributed reply");
  expect(sent.tags).toContainEqual(edit.tags[2]);
  expect(
    sent.tags.some(([name, id]) => name === "e" && id === attributed.id),
  ).toBe(false);
});

/** The relay's newest events matching a filter's time range. */
const relay = (events: EventData[]) => async (filter: ReadFilter) =>
  events
    .filter(
      (event) =>
        event.created_at >= (filter.since ?? 0) &&
        event.created_at <= (filter.until ?? Infinity),
    )
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, filter.limit);
/** A session that loaded only the thread, seeing copies it sends itself. */
function coldClient(
  outbox: ReturnType<typeof setup>["outbox"],
  readRelay: Parameters<typeof createMessages>[15],
  current?: Parameters<typeof createMessages>[14],
) {
  return createMessages(
    outbox,
    author.pubkey,
    (id) => [root, reply].find((event) => event.id === id),
    () => [],
    () => {},
    () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) =>
      outbox
        .snapshot()
        .map((item) => item.event)
        .filter((event) =>
          event.tags.some(([n, v]) => n === "buzz:copy-of" && v === id),
        ),
    undefined,
    undefined,
    current,
    readRelay,
  );
}
it("sends once when the same reply is sent twice while the relay is asked", async () => {
  const { outbox, row } = setup();
  await outbox.ready();
  let answer: (events: EventData[]) => void = () => {};
  const asked = new Promise<EventData[]>((resolve) => {
    answer = resolve;
  });
  const cold = coldClient(outbox, () => asked);
  const sends = [cold.sendToChannel(row), cold.sendToChannel(row)];
  answer([]);
  const results = await Promise.allSettled(sends);
  expect(results.map((result) => result.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(outbox.snapshot()).toHaveLength(1);
});
it("does not send a reply deleted while the relay is asked", async () => {
  const { outbox, row, writer, observe } = setup();
  await outbox.ready();
  let answer: (events: EventData[]) => void = () => {};
  const asked = new Promise<EventData[]>((resolve) => {
    answer = resolve;
  });
  const cold = coldClient(outbox, () => asked);
  const send = cold.sendToChannel(row);
  cold.remove([reply.id]);
  await vi.waitFor(() => expect(writer.publish).toHaveBeenCalledOnce());
  const deletion = writer.publish.mock.calls[0]?.[0];
  assert.exists(deletion);
  observe([deletion]);
  expect(outbox.snapshot()).toHaveLength(0);
  answer([]);
  await expect(send).rejects.toThrow(/changed/);
  expect(writer.publish).toHaveBeenCalledOnce();
  expect(outbox.snapshot()).toHaveLength(0);
});
it("does not send a reply deleted or edited on another device while the relay is asked", async () => {
  const { outbox, row } = setup();
  await outbox.ready();
  const edited = { ...row, editId: "f".repeat(64) };
  for (const [current, error] of [
    [undefined, /deleted/],
    [{ row: edited, events: [] }, /changed/],
  ] as const) {
    const cold = coldClient(outbox, relay([]), async () => current);
    await expect(cold.sendToChannel(row)).rejects.toThrow(error);
  }
  expect(outbox.snapshot()).toHaveLength(0);
  await coldClient(outbox, relay([]), async () => ({
    row,
    events: [],
  })).sendToChannel(row);
  expect(outbox.snapshot().map((item) => item.event.kind)).toEqual([9]);
});
it("reads the reply's state after the copy lookup, so a deletion between pages cancels", async () => {
  const { outbox, row } = setup();
  await outbox.ready();
  const full = Array.from({ length: 500 }, (_, index) =>
    message(author, "channel", `Post ${index}`, 1000 + index),
  );
  let deleted = false;
  let reads = 0;
  const cold = coldClient(
    outbox,
    async (filter) => {
      if (reads++) deleted = true;
      return relay(full)(filter);
    },
    async () => (deleted ? undefined : { row, events: [] }),
  );
  await expect(cold.sendToChannel(row)).rejects.toThrow(/deleted/);
  expect(outbox.snapshot()).toHaveLength(0);
});
it("asks for a retry when an online check fails, and queues offline", async () => {
  const { outbox, row } = setup();
  await outbox.ready();
  const full = Array.from({ length: 500 }, (_, index) =>
    message(author, "channel", `Post ${index}`, 1000 + index),
  );
  let reads = 0;
  const partial = coldClient(outbox, async (filter) => {
    if (reads++) throw new Error("timed out");
    return relay(full)(filter);
  });
  const found = async () => ({ row, events: [] });
  const failed = [
    partial,
    coldClient(
      outbox,
      async () => {
        throw new Error("timed out");
      },
      found,
    ),
    coldClient(outbox, relay([]), async () => {
      throw new Error("timed out");
    }),
  ];
  for (const client of failed)
    await expect(client.sendToChannel(row)).rejects.toThrow(/Try again/);
  expect(outbox.snapshot()).toHaveLength(0);
  await coldClient(outbox, async () => undefined, found).sendToChannel(row);
  expect(outbox.snapshot().map((item) => item.event.kind)).toEqual([9]);
});
function linkedSetup() {
  const { messages: base, row, outbox } = setup();
  const copies: EventData[] = [];
  const events: EventData[] = [root, reply];
  const messages = createMessages(
    outbox,
    author.pubkey,
    (id) => events.find((event) => event.id === id),
    () => [],
    () => {},
    () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) =>
      events.filter((event) =>
        event.tags.some(([n, v]) => n === "buzz:copy-of" && v === id),
      ),
    undefined,
    undefined,
    undefined,
    undefined,
    (id) =>
      currentMessageChips(
        id,
        [...events, ...outbox.snapshot().map((item) => item.event)],
        other.pubkey,
      ),
  );
  // `base` never sees the copies, as a client predating the duplicate guard.
  const send = async () => {
    const before = outbox.snapshot().length;
    await base.sendToChannel(row);
    const event = outbox.snapshot()[before]?.event;
    assert.exists(event);
    // Distinct ids: nudge created_at so two sends differ.
    events.push(event);
    copies.push(event);
    return event;
  };
  const targets = (before: number, kind: number) =>
    outbox
      .snapshot()
      .slice(before)
      .map((item) => item.event)
      .filter((event) => event.kind === kind)
      .flatMap((event) =>
        event.tags.filter(([n]) => n === "e").map(([, id]) => id),
      )
      .sort();
  return { messages, outbox, send, targets, copies, events, row };
}
it("refuses to send a reply that is already in the channel", async () => {
  const { messages, outbox, send, row, copies } = linkedSetup();
  await outbox.ready();
  expect(messages.inChannel(reply.id)).toBe(false);
  await send();
  expect(messages.inChannel(reply.id)).toBe(true);
  const before = outbox.snapshot().length;
  await expect(messages.sendToChannel(row)).rejects.toThrow(
    /already in the channel/,
  );
  // A fresh session holds no copy, but the relay does, behind more than a
  // page of newer posts and stamped before the reply by a slower clock.
  const copy = copies[0];
  assert.exists(copy);
  const early = message(author, "channel", copy.content, reply.created_at - 1, [
    ["buzz:copy-of", reply.id],
  ]);
  const newer = Array.from({ length: 501 }, (_, index) =>
    message(author, "channel", `Post ${index}`, copy.created_at + 1 + index),
  );
  const fresh = setup();
  await fresh.outbox.ready();
  const cold = coldClient(fresh.outbox, relay([early, ...newer]));
  expect(cold.inChannel(reply.id)).toBe(false);
  await expect(cold.sendToChannel(row)).rejects.toThrow(
    /already in the channel/,
  );
  expect(fresh.outbox.snapshot()).toHaveLength(0);
  expect(outbox.snapshot()).toHaveLength(before);
  const broadcast = message(author, "channel", "Also here", 3, [
    ["e", root.id, "", "reply"],
    ["broadcast", "1"],
  ]);
  const also = setup([root, broadcast]);
  const shared = foldMessages("channel", other.pubkey, [broadcast], {
    includeReplies: true,
  })[0];
  assert.exists(shared);
  expect(also.messages.inChannel(broadcast.id)).toBe(true);
  await expect(also.messages.sendToChannel(shared)).rejects.toThrow(
    /already in the channel/,
  );
  expect(also.outbox.snapshot()).toHaveLength(0);
});
it("editing the reply or one of two copies also updates the others", async () => {
  const { messages, outbox, send, targets, copies } = linkedSetup();
  await outbox.ready();
  await send();
  await send();
  const [a, b] = copies;
  assert.exists(a);
  assert.exists(b);
  const before = outbox.snapshot().length;
  messages.edit(a.id, "Changed", a.id);
  expect(targets(before, 40003)).toEqual([a.id, b.id, reply.id].sort());
  const next = outbox.snapshot().length;
  messages.edit(reply.id, "Changed again", reply.id);
  expect(targets(next, 40003)).toEqual([a.id, b.id, reply.id].sort());
});
it("an edit keeps each linked copy's own chips, and gives the composer's only to the message it edits", async () => {
  const { messages, outbox, send, copies, events } = linkedSetup();
  await outbox.ready();
  const plan = {
    kind: "plugin" as const,
    id: "plan",
    label: "Plan",
    owner: "example/plans",
    items: [{ id: "ship", text: "Ship it" }],
  };
  const notes = { ...plan, id: "notes", label: "Notes" };
  const bound = (tokens: ComposerToken[], content: string) => [
    ...messageTokenTags(tokens),
    ["buzz-tokens-text", tokensTextDigest(content)],
  ];
  // The reply carries items when it is copied; the copy carries none.
  events.push(
    signed(author, {
      kind: 40003,
      content: "See the Plan",
      created_at: 3,
      tags: [
        ["h", "channel"],
        ["e", reply.id],
        ...bound([plan], "See the Plan"),
      ],
    }),
  );
  await send();
  const [copy] = copies;
  assert.exists(copy);
  const chipsOf = (before: number) =>
    Object.fromEntries(
      outbox
        .snapshot()
        .slice(before)
        .map(({ event }) => [
          event.tags.find(([name]) => name === "e")?.[1],
          event.tags.filter(([name]) => name?.startsWith("buzz-tokens")),
        ]),
    );
  // Editing the copy, outside the composer, keeps the reply's chips on the
  // reply and none on the copy.
  let before = outbox.snapshot().length;
  messages.edit(copy.id, "See the Plan now", copy.id);
  expect(chipsOf(before)).toEqual({
    [copy.id]: [],
    [reply.id]: bound([plan], "See the Plan now"),
  });
  // The composer's chips go on the message it edits; the other keeps its own.
  before = outbox.snapshot().length;
  signMessageTokens([notes], () =>
    messages.edit(copy.id, "See the Notes and Plan", copy.id),
  );
  expect(chipsOf(before)).toEqual({
    [copy.id]: bound([notes], "See the Notes and Plan"),
    [reply.id]: bound([plan], "See the Notes and Plan"),
  });
  before = outbox.snapshot().length;
  signMessageTokens([], () => messages.edit(reply.id, "Just text", reply.id));
  expect(chipsOf(before)).toEqual({
    [copy.id]: bound([notes], "Just text"),
    [reply.id]: [],
  });
  // An edit carries no team tags, even when the composer signs teams.
  before = outbox.snapshot().length;
  signMessageTokens(
    [notes],
    () => messages.edit(copy.id, "See the Notes @Crew", copy.id),
    [{ name: "Crew", members: ["a".repeat(64)] }],
  );
  expect(
    outbox
      .snapshot()
      .slice(before)
      .flatMap((entry) => entry.event.tags)
      .filter(([name]) => name === "buzz:team"),
  ).toEqual([]);
  expect(chipsOf(before)[copy.id]).toEqual(
    bound([notes], "See the Notes @Crew"),
  );
});
it("keeps the chips the message shows, never those of an edit its author deleted", async () => {
  const { messages, outbox, events } = linkedSetup();
  await outbox.ready();
  const plan = {
    kind: "plugin" as const,
    id: "plan",
    label: "Plan",
    owner: "example/plans",
  };
  const added = signed(author, {
    kind: 40003,
    content: "See the Plan",
    created_at: 3,
    tags: [
      ["h", "channel"],
      ["e", reply.id],
      ...messageTokenTags([plan]),
      ["buzz-tokens-text", tokensTextDigest("See the Plan")],
    ],
  });
  const deleted = signed(author, {
    kind: 5,
    content: "",
    created_at: 4,
    tags: [
      ["h", "channel"],
      ["e", added.id],
      ["k", "40003"],
    ],
  });
  events.push(added, deleted);
  const before = outbox.snapshot().length;
  messages.edit(reply.id, "See the Plan now", reply.id);
  expect(
    outbox
      .snapshot()
      .slice(before)
      .map(({ event }) =>
        event.tags.filter(([name]) => name?.startsWith("buzz-tokens")),
      ),
  ).toEqual([[]]);
});
it("signs no chips in an edit of a relay-signed message attributed to the viewer", async () => {
  const plan = {
    kind: "plugin" as const,
    id: "plan",
    label: "Plan",
    owner: "example/plans",
    items: [{ id: "ship", text: "Private notes" }],
  };
  const attributed = signed(other, {
    kind: 9,
    content: "See the Plan",
    created_at: 5,
    tags: [
      ["h", "channel"],
      ["actor", author.pubkey],
      ...messageTokenTags([plan]),
      ["buzz-tokens-text", tokensTextDigest("See the Plan")],
    ],
  });
  const writer = {
    kinds: [9, 5, 40003],
    sign: vi.fn(async (event) => signed(author, event)),
    publish: vi.fn(async (_event: RelayEvent) => {}),
  };
  const { outbox } = createOutbox(author.pubkey, writer, {
    load: () => [],
    save: () => {},
  });
  await outbox.ready();
  const events = [attributed];
  const messages = createMessages(
    outbox,
    author.pubkey,
    (id) => events.find((event) => event.id === id),
    () => [],
    () => {},
    () => true,
    undefined,
    undefined,
    other.pubkey,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) => currentMessageChips(id, events, other.pubkey, other.pubkey),
  );
  for (const tokens of [undefined, [plan]]) {
    const edit = () =>
      messages.edit(attributed.id, "See the Plan now", attributed.id);
    const id = tokens ? signMessageTokens(tokens, edit) : edit();
    const sent = outbox.snapshot().find((item) => item.event.id === id)?.event;
    expect(sent?.content).toBe("See the Plan now");
    expect(JSON.stringify(sent?.tags)).not.toContain("Private notes");
    expect(sent?.tags.some(([name]) => name?.startsWith("buzz-tokens"))).toBe(
      false,
    );
  }
});
it("signs no chips in an agent owner's edit, which readers take chips from only when the agent signs", async () => {
  const agent = keypair();
  const owner = author;
  const plan = {
    kind: "plugin" as const,
    id: "plan",
    label: "Plan",
    owner: "example/plans",
  };
  const bound = [
    ...messageTokenTags([plan]),
    ["buzz-tokens-text", tokensTextDigest("See the Plan")],
  ];
  const original = message(agent, "channel", "See the Plan", 2, bound);
  const digest = createHash("sha256")
    .update(`nostr:agent-auth:${agent.pubkey}:`)
    .digest();
  const profile = eventDto(
    signed(agent, {
      kind: 0,
      created_at: 1,
      content: "{}",
      tags: [
        [
          "auth",
          owner.pubkey,
          "",
          bytesToHex(schnorr.sign(digest, owner.secret)),
        ],
      ],
    }),
  );
  const writer = {
    kinds: [9, 5, 40003],
    sign: vi.fn(async (event) => signed(owner, event)),
    publish: vi.fn(async (_event: RelayEvent) => {}),
  };
  const { outbox } = createOutbox(owner.pubkey, writer, {
    load: () => [],
    save: () => {},
  });
  await outbox.ready();
  const messages = createMessages(
    outbox,
    owner.pubkey,
    (id) => (id === original.id ? original : undefined),
    () => [],
    () => {},
    () => true,
    undefined,
    undefined,
    undefined,
    {
      ensure: async () => {},
      event: (pubkey: string) =>
        pubkey === agent.pubkey ? profile : undefined,
      owner: () => owner.pubkey,
    } as unknown as ProfileQueries,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    // The agent's message shows its chips.
    undefined,
    (id) => currentMessageChips(id, [original], agent.pubkey),
  );
  const id = await messages.editOwnedAgent(
    original.id,
    "See the Plan now",
    original.id,
  );
  const edit = outbox.snapshot().find((item) => item.event.id === id)?.event;
  expect(edit).toMatchObject({ kind: 40003, content: "See the Plan now" });
  expect(edit?.tags.some(([name]) => name?.startsWith("buzz-tokens"))).toBe(
    false,
  );
});
it("deleting the reply or either copy removes every linked copy", async () => {
  const { messages, outbox, send, targets, copies } = linkedSetup();
  await outbox.ready();
  await send();
  await send();
  const [a, b] = copies;
  assert.exists(a);
  assert.exists(b);
  const before = outbox.snapshot().length;
  messages.remove([a.id]);
  expect(targets(before, 5)).toEqual([a.id, b.id, reply.id].sort());
  const next = outbox.snapshot().length;
  messages.remove([reply.id]);
  expect(targets(next, 5)).toEqual([a.id, b.id, reply.id].sort());
});
it("a host reply signs its chips once and retries the exact bytes; the public API cannot add chips", async () => {
  const token = {
    kind: "skill" as const,
    id: JSON.stringify({ path: "/skills/review/SKILL.md", name: "Review" }),
    label: "/review",
    target: author.pubkey,
  };
  const h = setup();
  await h.outbox.ready();
  h.writer.publish.mockRejectedValueOnce(new Error("network cut"));
  const id = signMessageTokens([token], () =>
    h.messages.reply("channel", root.id, "Review", [author.pubkey]),
  );
  await vi.waitFor(() =>
    expect(
      h.outbox.snapshot().find((item) => item.event.id === id)?.delivery,
    ).toBe("unknown"),
  );
  const saved = h.outbox
    .snapshot()
    .find((item) => item.event.id === id)?.signed;
  assert.exists(saved);
  expect(saved.tags).toContainEqual(messageTokenTags([token])[0]);
  h.outbox.retry(id);
  await vi.waitFor(() => expect(h.writer.publish).toHaveBeenCalledTimes(2));
  expect(JSON.stringify(h.writer.publish.mock.calls[1]?.[0])).toBe(
    JSON.stringify(saved),
  );
  expect(h.writer.sign).toHaveBeenCalledTimes(1);
  // Outside the host scope, extra arguments are ignored.
  const send = h.messages.send as (...args: unknown[]) => string;
  const plain = send("channel", "Plain", [], [], undefined, [], {}, [token]);
  await vi.waitFor(() =>
    expect(h.writer.publish.mock.calls.at(-1)?.[0].id).toBe(plain),
  );
  expect(
    h.writer.publish.mock.calls
      .at(-1)?.[0]
      .tags.some(([name]) => name === "buzz-tokens-v1"),
  ).toBe(false);
});
it("only the host's own send carries its chips, not a send an outbox subscriber makes while it is queued", async () => {
  const token = {
    kind: "folder" as const,
    id: "/private/source",
    label: "source",
  };
  const tokens = (event?: { tags: string[][] }) =>
    event?.tags.filter(([name]) => name === "buzz-tokens-v1") ?? [];
  const h = setup(),
    other = setup();
  await Promise.all([h.outbox.ready(), other.outbox.ready()]);
  const reentrant: string[] = [];
  let entered = false;
  const stop = h.outbox.subscribe(() => {
    if (entered || !h.outbox.snapshot().length) return;
    entered = true;
    reentrant.push(
      h.messages.send("other-task", "subscriber send"),
      h.messages.reply("channel", root.id, "subscriber reply"),
      other.messages.send("other-session", "other session send"),
    );
  });
  const id = signMessageTokens([token], () =>
    h.messages.send("task", "intended", [author.pubkey]),
  );
  stop();
  expect(reentrant).toHaveLength(3);
  const queued = [...h.outbox.snapshot(), ...other.outbox.snapshot()];
  const event = (key: string) =>
    queued.find((item) => item.event.id === key)?.event;
  expect(tokens(event(id))).toEqual(messageTokenTags([token]));
  for (const key of reentrant) {
    expect(event(key)).toBeDefined();
    expect(tokens(event(key))).toEqual([]);
  }
  // A publish that throws restores the unsigned state.
  expect(() =>
    signMessageTokens([token], () => {
      throw new Error("refused");
    }),
  ).toThrow("refused");
  const plain = h.messages.send("task", "plain");
  expect(
    tokens(h.outbox.snapshot().find((item) => item.event.id === plain)?.event),
  ).toEqual([]);
});
it("deletes a reply and its channel copy with one target per deletion", async () => {
  const { messages, outbox, send } = linkedSetup();
  await outbox.ready();
  const copy = await send();
  const before = outbox.snapshot().length;
  messages.remove([reply.id]);
  expect(
    outbox
      .snapshot()
      .slice(before)
      .map((item) => item.event.tags.filter(([n]) => n !== "client-id")),
  ).toEqual(
    [reply.id, copy.id].map((id) => [
      ["h", "channel"],
      ["e", id],
      ["k", "9"],
    ]),
  );
});
it("still deletes the other copies when one deletion fails, then reports it", async () => {
  const { outbox, copies, send } = linkedSetup();
  await outbox.ready();
  await send();
  const events = [root, reply, ...copies];
  const sent: string[] = [];
  const messages = createMessages(
    {
      ...outbox,
      send(input, ...rest) {
        const target = input.tags.find(([n]) => n === "e")?.[1] ?? "";
        if (target === reply.id) throw new Error("storage full");
        sent.push(target);
        return outbox.send(input, ...rest);
      },
    },
    author.pubkey,
    (id) => events.find((event) => event.id === id),
    () => [],
    () => {},
    () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) =>
      events.filter((event) =>
        event.tags.some(([n, v]) => n === "buzz:copy-of" && v === id),
      ),
  );
  expect(() => messages.remove([reply.id])).toThrow(
    "Could not delete 1 of 2 linked messages",
  );
  expect(sent).toEqual(copies.map((copy) => copy.id));
});
