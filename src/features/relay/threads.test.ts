import { afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import type { ChannelMessage } from "./contracts";
import { shareMessageRows } from "./row-identity";
import {
  createThreadView,
  resumeAfter,
  threadReference,
  type ThreadResume,
} from "./threads";
import { byteSize } from "./budget";
import { ReadError } from "./errors";
import type { ReadFilter, RelayEvent } from "./events";
import type { RelayReader } from "./reader";
import type { OutgoingEvent } from "./outbox";
import type { LiveCallbacks } from "./live";
import {
  bounds,
  flush,
  keypair,
  message,
  profile,
  roster,
  scriptedTransport,
  signed,
  threadWindowAnswer,
  threadWindowBounds,
  threadWindowPage,
} from "./testing";

const scope = "https://relay.example";
const relay = keypair(),
  viewer = keypair(),
  alice = keypair();
const by = { relay, scope, viewer: viewer.pubkey };
const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});
function setup(archiveAuthority?: string) {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey, { scope });
  let traffic!: LiveCallbacks;
  const owner = createRelaySession({
    ...wire.transport,
    ...(archiveAuthority ? { archiveAuthority } : {}),
    subscribe(callbacks) {
      traffic = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  owners.push(owner);
  return { ...wire, ...owner, traffic };
}
const respondWindow = async (
  h: Pick<ReturnType<typeof setup>, "sent">,
  rows: readonly RelayEvent[],
  more?: RelayEvent,
) => threadWindowAnswer(by, await h.sent(), rows, more);
const respondThread = async (
  h: Pick<ReturnType<typeof setup>, "sent">,
  rows: readonly RelayEvent[],
  more?: RelayEvent,
) => {
  (await h.sent()).respond([root]);
  return respondWindow(h, rows, more);
};
const root = message(alice, "a", "Root", 1);
const replacementId = "f".repeat(64);
const membership = {
  type: "member_joined",
  actor: alice.pubkey,
  target: viewer.pubkey,
} satisfies NonNullable<ChannelMessage["membership"]>;
const attachment = {
  url: "https://example.com/original",
  kind: "video",
  mime: "video/mp4",
  size: 100,
  name: "original.mp4",
  duration: 5,
  dimensions: { width: 640, height: 360 },
  blurhash: "blur",
  previewUrl: "https://example.com/preview",
} satisfies ChannelMessage["attachments"][number];
const customEmoji = {
  shortcode: "wave",
  url: "https://example.com/wave",
} satisfies NonNullable<ChannelMessage["emoji"]>[number];
const reaction = {
  content: ":wave:",
  events: [{ id: root.id, authorId: viewer.pubkey }],
  emoji: customEmoji,
} satisfies ChannelMessage["reactions"][number];
const rowValue = (): ChannelMessage => ({
  id: root.id,
  channelId: "a",
  delivery: "sending",
  deliveryError: "pending",
  authorId: alice.pubkey,
  createdAt: 1,
  content: "Root",
  agentEnvelope: true,
  membership,
  edited: true,
  attachmentSeams: [1],
  mentions: [viewer.pubkey],
  attachments: [attachment],
  emoji: [customEmoji],
  reactions: [reaction],
  threadRootId: root.id,
  replyCount: 1,
  participants: [alice.pubkey],
});
const reply = (text: string, time: number, parent = root.id) =>
  message(alice, "a", text, time, [
    ["e", root.id, "", "root"],
    ["e", parent, "", "reply"],
  ]);
function seeded() {
  const h = setup();
  h.traffic.receive([root]);
  return { ...h, view: h.session.thread("a", root.id) };
}

it("drops shared row identity when any compared field changes", () => {
  const previous = rowValue();
  const changes: ReadonlyArray<
    readonly [string, (row: ChannelMessage) => ChannelMessage]
  > = [
    ["id", (row) => ({ ...row, id: replacementId })],
    ["channelId", (row) => ({ ...row, channelId: "b" })],
    ["delivery", (row) => ({ ...row, delivery: "failed" })],
    ["deliveryError", (row) => ({ ...row, deliveryError: "failed" })],
    ["authorId", (row) => ({ ...row, authorId: replacementId })],
    ["createdAt", (row) => ({ ...row, createdAt: 2 })],
    ["content", (row) => ({ ...row, content: "Edited" })],
    [
      "agentEnvelope",
      (row) => {
        const { agentEnvelope: _agentEnvelope, ...changed } = row;
        return changed;
      },
    ],
    [
      "membership.type",
      (row) => ({
        ...row,
        membership: { ...membership, type: "member_left" },
      }),
    ],
    [
      "membership.actor",
      (row) => ({
        ...row,
        membership: { ...membership, actor: replacementId },
      }),
    ],
    [
      "membership.target",
      (row) => ({
        ...row,
        membership: { ...membership, target: replacementId },
      }),
    ],
    [
      "edited",
      (row) => {
        const { edited: _edited, ...changed } = row;
        return changed;
      },
    ],
    [
      "attachmentSeams",
      (row) => {
        const { attachmentSeams: _seams, ...changed } = row;
        return changed;
      },
    ],
    ["attachmentSeams.offset", (row) => ({ ...row, attachmentSeams: [2] })],
    ["mentions", (row) => ({ ...row, mentions: [replacementId] })],
    [
      "attachments.url",
      (row) => ({
        ...row,
        attachments: [{ ...attachment, url: "https://example.com/new" }],
      }),
    ],
    [
      "attachments.kind",
      (row) => ({
        ...row,
        attachments: [{ ...attachment, kind: "audio" }],
      }),
    ],
    [
      "attachments.mime",
      (row) => {
        const { mime: _mime, ...changed } = attachment;
        return { ...row, attachments: [changed] };
      },
    ],
    [
      "attachments.size",
      (row) => {
        const { size: _size, ...changed } = attachment;
        return { ...row, attachments: [changed] };
      },
    ],
    [
      "attachments.name",
      (row) => {
        const { name: _name, ...changed } = attachment;
        return { ...row, attachments: [changed] };
      },
    ],
    [
      "attachments.duration",
      (row) => {
        const { duration: _duration, ...changed } = attachment;
        return { ...row, attachments: [changed] };
      },
    ],
    [
      "attachments.dimensions.width",
      (row) => ({
        ...row,
        attachments: [
          {
            ...attachment,
            dimensions: { ...attachment.dimensions, width: 800 },
          },
        ],
      }),
    ],
    [
      "attachments.dimensions.height",
      (row) => ({
        ...row,
        attachments: [
          {
            ...attachment,
            dimensions: { ...attachment.dimensions, height: 600 },
          },
        ],
      }),
    ],
    [
      "attachments.blurhash",
      (row) => {
        const { blurhash: _blurhash, ...changed } = attachment;
        return { ...row, attachments: [changed] };
      },
    ],
    [
      "attachments.previewUrl",
      (row) => {
        const { previewUrl: _previewUrl, ...changed } = attachment;
        return { ...row, attachments: [changed] };
      },
    ],
    [
      "emoji.shortcode",
      (row) => ({
        ...row,
        emoji: [{ ...customEmoji, shortcode: "new" }],
      }),
    ],
    [
      "emoji.url",
      (row) => ({
        ...row,
        emoji: [{ ...customEmoji, url: "https://example.com/new" }],
      }),
    ],
    [
      "reactions.content",
      (row) => ({
        ...row,
        reactions: [{ ...reaction, content: ":new:" }],
      }),
    ],
    [
      "reactions.emoji.shortcode",
      (row) => ({
        ...row,
        reactions: [
          {
            ...reaction,
            emoji: { ...customEmoji, shortcode: "new" },
          },
        ],
      }),
    ],
    [
      "reactions.emoji.url",
      (row) => ({
        ...row,
        reactions: [
          {
            ...reaction,
            emoji: { ...customEmoji, url: "https://example.com/new" },
          },
        ],
      }),
    ],
    [
      "reactions.events.id",
      (row) => ({
        ...row,
        reactions: [
          {
            ...reaction,
            events: [{ id: replacementId, authorId: viewer.pubkey }],
          },
        ],
      }),
    ],
    [
      "reactions.events.authorId",
      (row) => ({
        ...row,
        reactions: [
          { ...reaction, events: [{ id: root.id, authorId: alice.pubkey }] },
        ],
      }),
    ],
    [
      "reactions.events.count",
      (row) => ({ ...row, reactions: [{ ...reaction, events: [] }] }),
    ],
    ["threadRootId", (row) => ({ ...row, threadRootId: replacementId })],
    ["replyParentId", (row) => ({ ...row, replyParentId: replacementId })],
    [
      "mediaTargetUrl",
      (row) => ({ ...row, mediaTargetUrl: "https://example.com/other.mp4" }),
    ],
    ["replyCount", (row) => ({ ...row, replyCount: 2 })],
    ["participants", (row) => ({ ...row, participants: [replacementId] })],
  ];

  expect(shareMessageRows([previous], [rowValue()])[0]).toBe(previous);
  for (const [field, change] of changes) {
    expect(
      shareMessageRows([previous], [change(rowValue())])[0],
      field,
    ).not.toBe(previous);
  }
});

it("seeds a thread root and observed replies synchronously from retained session data", async () => {
  const h = setup();
  h.traffic.receive([roster(relay, "a", [viewer.pubkey])]);
  h.session.channels.ensure("a");
  h.next().respond([
    root,
    bounds(relay, "a", "head", { has_more: false, next_cursor: null }),
  ]);
  await flush();
  expect(h.session.channels.window("a").rows.map((row) => row.id)).toEqual([
    root.id,
  ]);
  const observedReply = reply("Observed reply", 2);
  h.traffic.receive([observedReply]);

  const view = h.session.thread("a", root.id);
  expect(view.snapshot().root?.id).toBe(root.id);
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([
    observedReply.id,
  ]);
});

/** A thread opened while the stream is up, as a settled view's resume needs. */
function live() {
  const h = setup();
  h.traffic.established("a");
  h.traffic.receive([root]);
  return { ...h, view: h.session.thread("a", root.id) };
}
it("reopens a closed thread at once from its last read and repairs it in the background", async () => {
  const h = live();
  const first = reply("first", 10);
  const loaded = h.view.refresh();
  await respondThread(h, [first]);
  await loaded;
  h.view.dispose();

  const view = h.session.thread("a", root.id);
  expect(view.snapshot()).toMatchObject({
    status: "ready",
    direction: "older",
  });
  expect(view.snapshot().root?.id).toBe(root.id);
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([first.id]);
  const later = reply("later", 11);
  const repair = view.refresh();
  expect(view.snapshot().status).toBe("ready");
  await respondThread(h, [later, first]);
  await repair;
  expect(view.snapshot()).toMatchObject({ status: "ready" });
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([
    first.id,
    later.id,
  ]);
  // Only the first refresh after reopening is a background repair.
  const next = view.refresh();
  expect(view.snapshot().status).toBe("loading");
  await respondThread(h, [later, first]);
  await next;
});

it("reopens a thread at once after a route retargeted it to its root", async () => {
  const h = live();
  const first = reply("first", 10);
  const loaded = h.view.refresh();
  await respondThread(h, [first]);
  await loaded;
  // Opening a thread from the timeline routes to its root, which the shown
  // view verifies in place.
  const selecting = h.view.retarget(root.id, new AbortController().signal);
  h.next().respond([root]);
  await flush();
  h.next().respond([]);
  expect(await selecting).toBe("selected");
  h.view.dispose();
  const view = h.session.thread("a", root.id);
  expect(view.snapshot().status).toBe("ready");
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([first.id]);

  view.dispose();
  const reopened = h.session.thread("a", root.id);
  expect(reopened.snapshot().replies.map((row) => row.id)).toEqual([first.id]);
  reopened.dispose();
});

it("reopens a thread from scratch after a cache clear, a close mid-read or an exact view", async () => {
  const h = live();
  const first = reply("first", 10);
  const load = async (view: typeof h.view) => {
    const loaded = view.refresh();
    await respondThread(h, [first]);
    await loaded;
  };
  await load(h.view);
  h.view.dispose();
  // An exact view of the root ignores the resume and leaves it in place.
  const exact = h.session.thread("a", root.id, { exact: true });
  expect(exact.snapshot().status).toBe("idle");
  exact.dispose();
  const resumed = h.session.thread("a", root.id);
  expect(resumed.snapshot().status).toBe("ready");
  resumed.dispose();

  await h.clearCache();
  h.traffic.receive([root]);
  const cleared = h.session.thread("a", root.id);
  expect(cleared.snapshot().status).toBe("idle");
  await load(cleared);
  // Closed while a read runs, it keeps an earlier resume; here there is none.
  const pending = cleared.refresh();
  const read = h.next();
  cleared.dispose();
  expect(read.signal?.aborted).toBe(true);
  await pending;
  expect(h.session.thread("a", root.id).snapshot().status).toBe("idle");
});

/** What a relay holding `events` answers one filter of a thread view built
 * directly, whose reader has no wire to verify. */
async function held(
  events: readonly RelayEvent[],
  filter: ReadFilter | undefined,
) {
  if (filter?.thread_window) return threadWindowPage(by, filter, events);
  return events.filter((event) => filter?.ids?.includes(event.id));
}
/** A thread view built directly: a session also replays the events it has
 * seen into a new view, so a resume would not be its only source of rows. */
const direct = (
  events: (typeof root)[] | Error,
  {
    resume,
    seed,
    sending = [],
    agentOwner = () => undefined,
  }: {
    resume?: ThreadResume;
    seed?: typeof root;
    sending?: (typeof root)[];
    agentOwner?: (pubkey: string) => string | undefined;
  } = {},
) =>
  createThreadView({
    channelId: "a",
    messageId: root.id,
    relayAuthor: relay.pubkey,
    agentOwner,
    reader: {
      read: async ([filter]: readonly ReadFilter[]) => {
        if (events instanceof Error) throw events;
        return held(events, filter);
      },
    } as unknown as RelayReader,
    canRefresh: () => false,
    seed,
    local: {
      snapshot: () =>
        sending.map((event) => ({ event, delivery: "sending" as const })),
      subscribe: () => () => {},
    },
    resume,
    canAccess: () => true,
    visible: (events) => events,
    notify: (listener) => listener(),
  });
const first = reply("first", 10);
const gone = reply("deleted while closed", 11);
const deletion = (event: typeof root) =>
  signed(alice, { kind: 5, content: "", tags: [["e", event.id]] });
async function closed() {
  const closing = direct([root, first, gone]);
  await closing.view.refresh();
  const resume = closing.resume();
  closing.view.dispose();
  if (typeof resume !== "object") throw new Error("No resume");
  return resume;
}
const replyIds = (thread: ReturnType<typeof direct>) =>
  thread.view.snapshot().replies.map((row) => row.id);

it("leaves an earlier resume in place once a retarget selects a reply", async () => {
  const select = async (thread: ReturnType<typeof direct>, id: string) =>
    expect(await thread.view.retarget(id, new AbortController().signal)).toBe(
      "selected",
    );
  const routed = direct([root, first]);
  await routed.view.refresh();
  await select(routed, root.id);
  expect(routed.resume()).toMatchObject({ root: { id: root.id } });
  // Its rows keep the selected reply even once routed back to the root.
  const selected = direct([root, first]);
  await selected.view.refresh();
  await select(selected, first.id);
  await select(selected, root.id);
  expect(selected.resume()).toBe("keep");
});

it("retains the displayed root but withdraws its proof across an unverified stream gap", async () => {
  const rows = [root, first];
  const thread = direct(rows);
  await thread.view.refresh();
  const read = thread.view.snapshot();
  expect(read.rootVerified).toBe(true);

  thread.stale();
  expect(thread.view.snapshot().root).toBe(read.root);
  expect(thread.view.snapshot().rootVerified).toBeUndefined();
  // Proven replay continuity can reuse evidence without querying the root again.
  rows.shift();
  await thread.established(true);
  expect(thread.view.snapshot().rootVerified).toBe(true);

  thread.stale();
  await thread.established();
  expect(thread.view.snapshot().rootVerified).toBeUndefined();
  expect(thread.view.snapshot().root).toBeUndefined();
  thread.view.dispose();
});

it("drops a resumed row its repair does not read again", async () => {
  const resume = await closed();
  // The relay omits a deleted row, and its deletion with it.
  const view = direct([root, first], { resume });
  expect(view.view.snapshot()).toMatchObject({
    status: "ready",
    resumed: true,
  });
  expect(replyIds(view)).toEqual([first.id, gone.id]);
  await view.view.refresh();
  expect(replyIds(view)).toEqual([first.id]);
  expect(view.view.snapshot().resumed).toBeUndefined();
  // A repair that fails leaves nothing it could not confirm on screen.
  const failing = direct(new Error("offline"), { resume });
  expect(failing.view.snapshot().replies).toHaveLength(2);
  await failing.view.refresh();
  expect(failing.view.snapshot()).toMatchObject({
    status: "error",
    replies: [],
    resumed: undefined,
  });
});

it("a resumed relayed row is attributed by its agent's owner now, not when it closed", async () => {
  const agent = keypair();
  const relayed = message(alice, "a", "Relayed", 10, [
    ["e", root.id, "", "root"],
    ["e", root.id, "", "reply"],
    ["relayed-from", agent.pubkey, "b"],
  ]);
  let owner: string | undefined = alice.pubkey;
  const agentOwner = () => owner;
  const closing = direct([root, relayed], { agentOwner });
  await closing.view.refresh();
  const resume = closing.resume();
  closing.view.dispose();
  if (typeof resume !== "object") throw new Error("No resume");
  const verified = (thread: ReturnType<typeof direct>) =>
    thread.view.snapshot().replies.find((row) => row.id === relayed.id)
      ?.relayedFrom?.verified;
  expect(resume.replies[0]?.relayedFrom?.verified).toBe(true);
  // The agent's profile withdrew its attestation while the thread was closed.
  owner = undefined;
  const view = direct([root, relayed], { resume, agentOwner });
  expect(view.view.snapshot().resumed).toBe(true);
  expect(verified(view)).toBe(false);
  // Attested again, the open view follows the owner it looked up.
  owner = alice.pubkey;
  view.ownersChanged();
  expect(verified(view)).toBe(true);
});

it("never shows a resumed row over its own evidence or a retained deletion", async () => {
  const resume = await closed();
  // A deletion admitted beside its target hides the resumed row before any read.
  const seeded = direct([root, first], { resume, seed: root });
  seeded.receive([gone]);
  expect(replyIds(seeded)).toEqual([first.id, gone.id]);
  seeded.receive([deletion(gone)]);
  expect(replyIds(seeded)).toEqual([first.id]);
  // A tombstone retained alone never reaches a view, so the session takes
  // what it deletes out of the resume first.
  expect(
    resumeAfter(resume, [deletion(gone)])?.replies.map((row) => row.id),
  ).toEqual([first.id]);
  expect(resumeAfter(resume, [deletion(root)])).toBeUndefined();
  expect(resumeAfter(resume, [first])).toBe(resume);
});

it("shows a reply sent from a reopened thread before its first read lands", async () => {
  const resume = await closed();
  const mine = reply("mine", 12);
  const view = direct([root, first], { resume, sending: [mine] });
  expect(view.view.snapshot().replies.at(-1)).toMatchObject({
    id: mine.id,
    delivery: "sending",
  });
});

it("reopens without admitting retained replies when only the resume holds the root", async () => {
  const h = live();
  const loaded = h.view.refresh();
  await respondThread(h, [gone, first]);
  await loaded;
  h.view.dispose();
  // Unrelated traffic evicts the root from the session's recent events, then
  // a replay brings back the reply the relay has since deleted.
  h.traffic.receive(
    Array.from({ length: 9 }, (_, index) =>
      message(alice, "a", "x".repeat(1024 * 1024), 100 + index),
    ),
  );
  h.traffic.receive([gone]);
  const view = h.session.thread("a", root.id);
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([
    first.id,
    gone.id,
  ]);
  const repair = view.refresh();
  await respondThread(h, [first]);
  await repair;
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([first.id]);
});

it("keeps a reply selected during a reopened thread's repair", async () => {
  const h = live();
  const first = reply("first", 10);
  const loaded = h.view.refresh();
  await respondThread(h, [first]);
  await loaded;
  h.view.dispose();
  const view = h.session.thread("a", root.id);
  const repair = view.refresh();
  const rootRead = h.next();
  const selecting = view.retarget(first.id, new AbortController().signal);
  h.next().respond([first]);
  await flush();
  h.next().respond([]);
  expect(await selecting).toBe("selected");
  // Newer replies pushed it past the repair's range; it was still read.
  rootRead.respond([root]);
  await respondWindow(h, []);
  await repair;
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([first.id]);
});

it("keeps a resume when its reopened view closes mid-read, and drops every resume on lost access", async () => {
  const h = live();
  const loaded = h.view.refresh();
  await respondThread(h, [reply("first", 10)]);
  await loaded;
  h.view.dispose();
  // StrictMode, or a quick switch away, closes a view while its repair runs.
  const quick = h.session.thread("a", root.id);
  const pending = quick.refresh();
  const read = h.next();
  quick.dispose();
  expect(read.signal?.aborted).toBe(true);
  await pending;
  const view = h.session.thread("a", root.id);
  expect(view.snapshot().status).toBe("ready");
  const denied = view.refresh();
  h.next().fail(new ReadError("denied", "Relay read failed (403)"));
  await denied;
  view.dispose();
  expect(h.session.thread("a", root.id).snapshot().status).toBe("idle");
});

it("resolves canonical marked ancestry, never arbitrary references or a lone root", () => {
  const tags = (extra: string[][]) => message(alice, "a", "test", 1, extra);
  expect(threadReference(tags([["e", root.id]]))).toBeUndefined();
  expect(threadReference(tags([["e", root.id, "", "root"]]))).toBeUndefined();
  expect(threadReference(tags([["e", root.id, "", "reply"]]))).toEqual({
    rootId: root.id,
    parentId: root.id,
  });
  expect(
    threadReference(
      tags([
        ["e", root.id, "", "reply"],
        ["e", "bad", "", "reply"],
      ]),
    )?.rootId,
  ).toBe(root.id);
  const nested = reply("nested", 3, "a".repeat(64));
  expect(threadReference(nested)).toEqual({
    rootId: root.id,
    parentId: "a".repeat(64),
  });
});

it("resolves a selected broadcast reply to its actual root", async () => {
  const h = setup();
  const selected = reply("nested", 3, "b".repeat(64));
  const view = h.session.thread("a", selected.id);
  const loading = view.refresh();
  h.next().respond([selected]);
  const window = await respondThread(h, [selected]);
  expect(window["#e"]).toEqual([root.id]);
  await loading;
  expect(view.snapshot().root?.id).toBe(root.id);
});

it("preserves folded identities across status changes and extends them across pages", async () => {
  const h = seeded();
  const newest = reply("newest", 20);
  const initial = h.view.refresh();
  const loading = h.view.snapshot();
  await respondThread(h, [newest], newest);
  await initial;

  const ready = h.view.snapshot();
  expect(ready.root).toBe(loading.root);
  const retainedRoot = ready.root;
  const retainedReply = ready.replies[0];
  const retainedReplies = ready.replies;

  const more = h.view.loadMore();
  expect(h.view.snapshot()).toMatchObject({ status: "loading" });
  expect(h.view.snapshot().root).toBe(retainedRoot);
  expect(h.view.snapshot().replies).toBe(retainedReplies);
  await respondThread(h, [reply("older", 10)]);
  await more;

  expect(h.view.snapshot().root).toBe(retainedRoot);
  expect(h.view.snapshot().replies[1]).toBe(retainedReply);
  expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
    "older",
    "newest",
  ]);
});

it("preserves folded identities when a page fails", async () => {
  const h = seeded();
  const first = reply("first", 10);
  const initial = h.view.refresh();
  await respondThread(h, [first], first);
  await initial;
  const ready = h.view.snapshot();

  const more = h.view.loadMore();
  expect(h.view.snapshot().root).toBe(ready.root);
  expect(h.view.snapshot().replies).toBe(ready.replies);
  h.next().fail(new Error("offline"));
  await more;

  expect(h.view.snapshot()).toMatchObject({ status: "error" });
  expect(h.view.snapshot().root).toBe(ready.root);
  expect(h.view.snapshot().replies).toBe(ready.replies);
});

it("updates nested replies and reply-targeted overlays without a new socket or arbitrary e-tag matches", async () => {
  const h = seeded();
  const parent = reply("parent", 10),
    child = reply("child", 11, parent.id);
  const loading = h.view.refresh();
  await respondThread(h, [parent]);
  await loading;
  h.traffic.receive([
    child,
    message(alice, "a", "reference only", 12, [["e", root.id]]),
    message(alice, "b", "wrong channel", 12, [["e", root.id, "", "reply"]]),
  ]);
  const edit = signed(alice, {
    kind: 40003,
    content: "child edited",
    tags: [["e", child.id]],
  });
  h.traffic.receive([edit]);
  expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
    "parent",
    "child edited",
  ]);
  h.traffic.receive([
    signed(alice, { kind: 5, content: "", tags: [["e", child.id]] }),
  ]);
  expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
    "parent",
  ]);
});

it("purges atomically on access loss, fences late results and allows explicit regrant recovery", async () => {
  const h = seeded();
  h.traffic.receive([roster(relay, "a", [viewer.pubkey], 10)]);
  const loading = h.view.refresh();
  h.next().respond([root]);
  const stale = await h.sent();
  const [window] = stale.filters;
  if (!window?.thread_window) throw new Error("Expected a thread window read");
  expect(stale.filters).toEqual([
    {
      kinds: [40002, 9],
      "#h": ["a"],
      "#e": [root.id],
      depth_limit: 100,
      limit: 10,
      include_aux: true,
      thread_window: true,
    },
  ]);
  h.traffic.receive([roster(relay, "a", [], 11)]);
  expect(stale.signal?.aborted).toBe(true);
  expect(h.view.snapshot().root).toBeUndefined();
  expect(h.view.snapshot().replies).toEqual([]);
  h.traffic.receive([roster(relay, "a", [viewer.pubkey], 12)]);
  stale.respond([reply("late", 10), await threadWindowBounds(by, window)]);
  await loading;
  expect(h.view.snapshot().replies).toEqual([]);
  const fresh = h.view.refresh();
  h.next().respond([root]);
  await respondThread(h, [reply("fresh", 13)]);
  await fresh;
  expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
    "fresh",
  ]);
});

it("disposes pending work and never allocates beyond the shared owned-view budget", async () => {
  const h = seeded();
  const loading = h.view.refresh();
  const pending = h.next();
  h.view.dispose();
  expect(pending.signal?.aborted).toBe(true);
  pending.respond([root]);
  await loading;
  for (let i = 0; i < 64; i++) h.session.thread("a", root.id);
  expect(() => h.session.thread("a", root.id)).toThrow("capacity");
});

it("repairs retained thread pages through the real channel-established catch-up path without head invalidation cancelling traversal", async () => {
  const h = seeded();
  h.traffic.receive([
    roster(relay, "a", [viewer.pubkey]),
    profile(alice, { name: "Alice" }),
  ]);
  h.session.channels.ensure("a");
  h.next().respond([
    bounds(relay, "a", "head", { has_more: false, next_cursor: null }),
  ]);
  await flush();
  const old = reply("old", 10),
    missed = reply("missed", 15),
    later = reply("later", 20);
  const first = h.view.refresh();
  await respondThread(h, [later], later);
  await first;
  const more = h.view.loadMore();
  await respondThread(h, [old]);
  await more;
  h.traffic.established("b");
  expect(h.pending).toHaveLength(0);
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.state({ status: "retrying", routes: [] });
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.established("a");
  const repair = h.next();
  await flush(); // EOSE queues the actual retained channel catch-up.
  const head = h.next();
  expect(head.filters[0]?.depth_limit).toBeUndefined();
  expect(head.filters[0]?.["#h"]).toEqual(["a"]);
  expect(repair.signal?.aborted).toBe(false);
  head.respond([
    bounds(relay, "a", "head", { has_more: false, next_cursor: null }),
  ]);
  // The repair reads both pages it held again, from the newest.
  repair.respond([root]);
  await respondWindow(h, [later, missed], missed);
  expect(await respondWindow(h, [old])).toMatchObject({
    until: missed.created_at,
    before_id: missed.id,
  });
  await vi.waitFor(() =>
    expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
      "old",
      "missed",
      "later",
    ]),
  );
});

it("repairs a ready thread on stream establishment without notifying when nothing changed, then runs an older page requested meanwhile", async () => {
  const h = seeded();
  const newer = reply("newer", 20);
  const first = h.view.refresh();
  await respondThread(h, [newer], newer);
  await first;
  const ready = h.view.snapshot();
  const statuses: string[] = [];
  const stop = h.view.subscribe(() => statuses.push(h.view.snapshot().status));

  h.traffic.established("a");
  const repair = h.next();
  expect(h.view.snapshot()).toBe(ready);
  void h.view.loadMore();
  expect(h.pending).toHaveLength(0);
  repair.respond([root]);
  await respondWindow(h, [newer], newer);
  const page = await h.sent();
  // The unchanged repair published nothing; only the queued page shows loading.
  expect(statuses).toEqual(["loading"]);
  expect(h.view.snapshot()).toMatchObject({ readKind: "older" });
  expect(h.view.snapshot().replies).toBe(ready.replies);

  page.respond([root]);
  expect(await respondWindow(h, [reply("old", 10)])).toMatchObject({
    until: newer.created_at,
    before_id: newer.id,
  });
  await vi.waitFor(() => {
    expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
      "old",
      "newer",
    ]);
    expect(statuses.at(-1)).toBe("ready");
  });
  stop();
});

it("keeps a failed establishment repair visible and drops the older page requested meanwhile", async () => {
  const h = seeded();
  const old = reply("old", 10);
  const first = h.view.refresh();
  await respondThread(h, [old], old);
  await first;

  h.traffic.established("a");
  const repair = h.next();
  void h.view.loadMore();
  repair.fail(new Error("offline"));
  await flush();
  expect(h.pending).toHaveLength(0);
  expect(h.view.snapshot()).toMatchObject({ status: "error" });
  expect(h.view.snapshot().error).toContain("offline");
});

it("explicitly limits oversized evidence rather than evicting aux and resurrecting deleted rows", async () => {
  const h = seeded();
  const payload = "x".repeat(7 * 1024 * 1024);
  const page = async (number: number) => {
    const row = reply(payload, 10 - number);
    await respondThread(h, [row], row);
  };
  const loading = h.view.refresh();
  await page(1);
  await loading;
  for (let number = 2; number <= 5; number++) {
    const more = h.view.loadMore();
    await page(number);
    await more;
  }
  expect(h.view.snapshot()).toMatchObject({
    status: "error",
    limited: true,
    canLoadMore: false,
    root: undefined,
    replies: [],
  });
});

/** One answer holding all of `events` but the root, whatever the page size:
 * for a view built directly, to read more evidence than a window carries. */
async function whole(
  events: readonly RelayEvent[],
  filter: ReadFilter | undefined,
) {
  if (!filter?.thread_window) return held(events, filter);
  return [
    ...events.filter((event) => event.id !== root.id),
    await threadWindowBounds(by, filter),
  ];
}

// Sign this immutable evidence once at module setup, outside each test's clock.
const summaryBudgetFixture = (() => {
  const deleted = reply("deleted", 2);
  const replies = [
    deleted,
    ...Array.from({ length: 999 }, (_, i) => reply(`${i}`, i + 3)),
  ];
  const summaries = Object.freeze(
    replies.map((_, i) =>
      signed(relay, {
        kind: 39005,
        created_at: i + 2,
        tags: [["e", root.id]],
        content: JSON.stringify({ reply_count: i + 1 }),
      }),
    ),
  );
  return Object.freeze({
    deleted,
    summaries,
    events: Object.freeze([root, ...replies, ...summaries]),
    tombstone: signed(alice, {
      kind: 5,
      content: "",
      tags: [["e", deleted.id]],
    }),
    overflow: Object.freeze(
      Array.from({ length: 998 }, (_, i) => reply(`more ${i}`, i + 1002)),
    ),
  });
})();

it.each(["live", "read"])(
  "compacts superseded summaries before the %s thread budget without evicting messages or tombstones",
  async (source) => {
    const { deleted, summaries, events, tombstone, overflow } =
      summaryBudgetFixture;
    const thread = createThreadView({
      channelId: "a",
      messageId: root.id,
      relayAuthor: relay.pubkey,
      reader: {
        read: async ([filter]: readonly ReadFilter[]) => whole(events, filter),
      },
      seed: root,
      local: undefined,
      canAccess: () => true,
      visible: (events) => events,
      notify: (listener) => listener(),
      maxEvents: 2000,
    });
    try {
      if (source === "read") await thread.view.refresh();
      else thread.receive(events);
      expect(thread.view.snapshot()).toMatchObject({
        limited: false,
        error: undefined,
        root: { id: root.id, replyCount: 1000 },
      });
      expect(thread.view.snapshot().replies).toHaveLength(1000);
      expect(thread.events()).toHaveLength(1002);
      expect(thread.events()).toContain(summaries.at(-1));

      thread.receive([tombstone]);
      thread.receive([deleted, ...summaries.slice(0, -1)]);
      expect(thread.view.snapshot().replies).toHaveLength(999);
      expect(thread.events()).toContain(deleted);
      expect(thread.events()).toContain(tombstone);
      expect(thread.events()).toHaveLength(1003);

      // The cap still applies to messages, even after summary compaction.
      thread.receive(overflow);
      expect(thread.view.snapshot()).toMatchObject({
        status: "error",
        limited: true,
        root: undefined,
        replies: [],
      });
    } finally {
      thread.view.dispose();
    }
  },
);

it("retains one authorized summary per target with replay-independent timestamp and id ordering", () => {
  const answer = reply("answer", 2);
  const summary = (
    key: typeof relay,
    target: string,
    time: number,
    count: number,
  ) =>
    signed(key, {
      kind: 39005,
      created_at: time,
      tags: [["e", target]],
      content: JSON.stringify({ reply_count: count }),
    });
  const first = summary(relay, root.id, 3, 2);
  const second = summary(relay, root.id, 3, 3);
  const winner = first.id < second.id ? first : second;
  const loser = winner === first ? second : first;
  const childSummary = summary(relay, answer.id, 2, 1);
  const thread = createThreadView({
    channelId: "a",
    messageId: root.id,
    relayAuthor: relay.pubkey,
    reader: {} as RelayReader,
    seed: root,
    local: undefined,
    canAccess: () => true,
    visible: (events) => events,
    notify: (listener) => listener(),
  });
  try {
    thread.receive([answer, loser, childSummary]);
    thread.receive([winner, summary(alice, root.id, 100, 999)]);
    thread.receive([loser, summary(relay, root.id, 2, 1)]);
    expect(thread.events().filter((event) => event.kind === 39005)).toEqual(
      expect.arrayContaining([winner, childSummary]),
    );
    expect(thread.events()).toHaveLength(4);
    expect(thread.view.snapshot().root?.replyCount).toBe(
      JSON.parse(winner.content).reply_count,
    );
  } finally {
    thread.view.dispose();
  }
});

it("trips the live byte limit at exactly the whole-thread serialised size", async () => {
  const h = seeded();
  const first = reply("first", 10);
  const loading = h.view.refresh();
  await respondThread(h, [first]);
  await loading;
  const limit = 32 * 1024 * 1024;
  const sized = (length: number) => reply("x".repeat(length), 11);
  const fits = sized(limit - byteSize([root, first, sized(0)]));
  expect(byteSize([root, first, fits])).toBe(limit);
  h.traffic.receive([fits]);
  expect(h.view.snapshot()).toMatchObject({ status: "ready", limited: false });
  expect(h.view.snapshot().replies).toHaveLength(2);
  h.traffic.receive([reply("y", 12)]);
  expect(h.view.snapshot()).toMatchObject({
    status: "error",
    limited: true,
    replies: [],
  });
});

it("checks live overlays against retained thread targets after shared-cache eviction, without allowing orphan or denied targets", async () => {
  const h = seeded();
  const row = reply("retained", 10);
  const first = h.view.refresh();
  await respondThread(h, [row]);
  await first;
  // Byte budget eviction with a few large, unrelated verified events.
  h.traffic.receive(
    Array.from({ length: 9 }, (_, i) =>
      message(alice, "b", "x".repeat(1024 * 1024), 100 + i),
    ),
  );
  expect(h.view.snapshot().replies[0]?.content).toBe("retained");
  const edit = signed(alice, {
    kind: 40003,
    content: "edited after eviction",
    tags: [["e", row.id]],
  });
  h.traffic.receive([edit]);
  expect(h.view.snapshot().replies[0]?.content).toBe("edited after eviction");
  h.traffic.receive([
    signed(alice, {
      kind: 5,
      content: "",
      tags: [
        ["e", row.id],
        ["e", "a".repeat(64)],
      ],
    }),
  ]);
  expect(h.view.snapshot().replies).toHaveLength(1);
  h.traffic.receive([
    signed(alice, { kind: 5, content: "", tags: [["e", row.id]] }),
  ]);
  expect(h.view.snapshot().replies).toEqual([]);
  h.traffic.receive([roster(relay, "a", [], 200)]);
  h.traffic.receive([edit]);
  const raw = h.session.read([{ ids: [edit.id], limit: 1 }]);
  h.next().respond([edit]);
  expect(await raw).toEqual([]);
  expect(h.view.snapshot().root).toBeUndefined();
});

it("keeps pre-refresh live tombstones and edits when a stale finite repair omits them", async () => {
  const h = seeded();
  const deleted = reply("deleted", 10),
    edited = reply("original", 11);
  const first = h.view.refresh();
  await respondThread(h, [edited, deleted]);
  await first;
  h.traffic.receive([
    signed(alice, { kind: 5, content: "", tags: [["e", deleted.id]] }),
    signed(alice, { kind: 40003, content: "edited", tags: [["e", edited.id]] }),
  ]);
  expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
    "edited",
  ]);
  const refresh = h.view.refresh();
  await respondThread(h, [edited, deleted]);
  await refresh;
  expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
    "edited",
  ]);
});

it("keeps deleted edits and reactions removed, including a delete-of-aux arriving before its target in a page", async () => {
  const h = seeded();
  const row = reply("original", 10);
  const edit = signed(alice, {
    kind: 40003,
    content: "edited",
    tags: [["e", row.id]],
  });
  const reaction = signed(viewer, {
    kind: 7,
    content: "+",
    tags: [["e", row.id]],
  });
  const removeEdit = signed(alice, {
    kind: 5,
    content: "",
    tags: [["e", edit.id]],
  });
  const first = h.view.refresh();
  await respondThread(h, [row, removeEdit, edit, reaction]);
  await first;
  expect(h.view.snapshot().replies[0]).toMatchObject({
    content: "original",
    reactions: [{ content: "+" }],
  });
  h.traffic.receive([
    signed(alice, { kind: 5, content: "", tags: [["e", reaction.id]] }),
  ]);
  expect(h.view.snapshot().replies[0]?.reactions).toEqual([
    { content: "+", events: [{ id: reaction.id, authorId: viewer.pubkey }] },
  ]);
  h.traffic.receive([
    signed(viewer, { kind: 5, content: "", tags: [["e", reaction.id]] }),
  ]);
  expect(h.view.snapshot().replies[0]?.reactions).toEqual([]);
});

it.each([
  ["explicit NIP-11 self", relay.pubkey, alice.pubkey],
  ["contact-key fallback", undefined, relay.pubkey],
])(
  "attributes relay-signed workflow output only under an %s",
  async (_, authority, author) => {
    const h = setup(authority);
    const output = signed(relay, {
      kind: 9,
      content: "Scheduled",
      created_at: 1,
      tags: [
        ["p", alice.pubkey],
        ["h", "a"],
        ["buzz:workflow", "true"],
      ],
    });
    h.traffic.receive([roster(relay, "a", [viewer.pubkey])]);
    h.session.channels.ensure("a");
    h.next().respond([
      output,
      bounds(relay, "a", "head", { has_more: false, next_cursor: null }),
    ]);
    await flush();
    expect(h.session.channels.window("a").rows[0]?.authorId).toBe(author);
    expect(h.session.thread("a", output.id).snapshot().root?.authorId).toBe(
      author,
    );
  },
);

it("ignores known replay IDs while admitting new evidence after reads and purge", async () => {
  const events = [
    root,
    ...Array.from({ length: 500 }, (_, i) => reply(`${i}`, i + 2)),
  ];
  let hidden: string | undefined;
  const thread = createThreadView({
    channelId: "a",
    messageId: root.id,
    relayAuthor: relay.pubkey,
    reader: {
      read: async ([filter]: readonly ReadFilter[]) => whole(events, filter),
    },
    seed: root,
    local: undefined,
    canAccess: () => true,
    visible: (events) => events.filter((event) => event.id !== hidden),
    notify: (listener) => listener(),
  });
  try {
    thread.receive([root]);

    await thread.view.refresh();
    const snapshot = thread.view.snapshot();
    expect(snapshot.replies).toHaveLength(500);
    const listener = vi.fn();
    thread.view.subscribe(listener);
    // Reconnect delivers retained replies individually, not as one batch.
    for (const event of events) thread.receive([event]);
    expect(listener).not.toHaveBeenCalled();
    expect(thread.view.snapshot()).toBe(snapshot);

    const fresh = reply("new", 502);
    thread.receive([...events, fresh]);
    expect(thread.view.snapshot().replies).toHaveLength(501);
    thread.receive([fresh]);

    // Pruned IDs may be received again; this is not an unbounded seen-ID set.
    hidden = fresh.id;
    thread.purge();
    expect(thread.view.snapshot().replies).toHaveLength(500);
    hidden = undefined;
    thread.receive([fresh]);
    expect(thread.view.snapshot().replies).toHaveLength(501);
    expect(thread.events()).toContain(fresh);
  } finally {
    thread.view.dispose();
  }
});

it("re-folds for local operations and profiles only when the thread's own change", () => {
  const agent = keypair();
  const answer = signed(agent, {
    kind: 9,
    content: "Whole answer",
    created_at: 2,
    tags: reply("", 2).tags,
  });
  const edit = signed(alice, {
    kind: 40003,
    content: "Spoken",
    created_at: 3,
    tags: [
      ["h", "a"],
      ["e", answer.id],
    ],
  });
  let owner: string | undefined;
  const elsewhere: OutgoingEvent = {
    event: message(viewer, "b", "Elsewhere", 4),
    delivery: "sending",
  };
  let operations = [elsewhere];
  const thread = createThreadView({
    channelId: "a",
    messageId: root.id,
    relayAuthor: relay.pubkey,
    agentOwner: () => owner,
    reader: {} as RelayReader,
    seed: root,
    local: { snapshot: () => operations, subscribe: () => () => {} },
    canAccess: () => true,
    visible: (events) => events,
    notify: (listener) => listener(),
  });
  thread.receive([answer, edit]);
  const content = (id: string) =>
    thread.view.snapshot().replies.find((row) => row.id === id)?.content;
  expect(content(answer.id)).toBe("Whole answer");
  const listener = vi.fn();
  thread.view.subscribe(listener);
  // Another conversation's send settles, and an unrelated profile arrives.
  operations = [{ ...elsewhere, delivery: "accepted" }];
  thread.localChanged();
  thread.ownersChanged();
  expect(listener).not.toHaveBeenCalled();
  // The agent's owner is verified: their edit now applies.
  owner = alice.pubkey;
  thread.ownersChanged();
  expect(content(answer.id)).toBe("Spoken");
  // A reply sent in this thread appears with its delivery.
  const sending = reply("Mine", 5);
  operations = [...operations, { event: sending, delivery: "sending" }];
  thread.localChanged();
  expect(content(sending.id)).toBe("Mine");
  expect(listener).toHaveBeenCalledTimes(2);
  // The same operations in a new snapshot change nothing.
  operations = [...operations];
  thread.localChanged();
});

it("shows a just-sent root from the outbox and reads once the relay accepts it", async () => {
  const mine = message(viewer, "a", "Side chat", 6);
  let operations: OutgoingEvent[] = [{ event: mine, delivery: "sending" }];
  const reads: ReadFilter[][] = [];
  const thread = createThreadView({
    channelId: "a",
    messageId: mine.id,
    relayAuthor: relay.pubkey,
    reader: {
      read: async (filters) => {
        reads.push([...filters]);
        return [];
      },
    } as RelayReader,
    seed: undefined,
    local: { snapshot: () => operations, subscribe: () => () => {} },
    canAccess: () => true,
    canRefresh: () => true,
    visible: (events) => events,
    notify: (listener) => listener(),
  });
  await thread.view.refresh();
  // Nothing is read for a root the relay hasn't accepted, so it isn't missing.
  expect(reads).toHaveLength(0);
  expect(thread.view.snapshot().missing).toBeUndefined();
  expect(thread.view.snapshot().root?.id).toBe(mine.id);
  // Accepted: the thread reads it from the relay.
  operations = [{ event: mine, delivery: "accepted" }];
  thread.localChanged();
  await flush();
  expect(reads.length).toBeGreaterThan(0);
});
