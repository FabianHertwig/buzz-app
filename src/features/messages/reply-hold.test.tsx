// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RelaySession } from "../relay/session";
import { clearView, readView, writeView } from "../../shared/view-state";
import {
  composerSchema as schema,
  projectComposerDocument,
} from "./composer-document";
import { typedDraft } from "./composer-testing";
import { followUpQueue } from "./follow-up-queue";
import { mentionDraft } from "./mention-draft";
import { carryHeldDraft, ReplyHold } from "./reply-hold";

afterEach(cleanup);

it("a held workspace keeps its chat's queued messages while its reader swaps composers", async () => {
  // The message queues behind the agent's turn.
  let state = "working";
  const listeners = new Set<() => void>();
  const session = {
    channels: { list: () => ({ channels: [{ id: "chat" }] }) },
    agentActivity: {
      activate: () => () => {},
      snapshot: () => ({
        local: [],
        turns: [
          {
            agent: "agent",
            channelId: "chat",
            turnId: "t",
            timestamp: 1,
            state,
          },
        ],
        typing: [],
        status: "listening",
      }),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as RelaySession;
  const publish = vi.fn(() => "next");
  const view = (held: boolean, reader: string) => (
    <ReplyHold
      id="task"
      held={held}
      target="chat"
      session={session}
      channelId="chat"
    >
      <p>{reader}</p>
    </ReplyHold>
  );
  const mounted = render(view(true, "Channel composer"));
  followUpQueue(session).submit({
    text: "next",
    channelId: "chat",
    recipients: ["agent"],
    publish,
    beforeRelease: async () => {},
  });
  mounted.rerender(view(true, "Thread composer"));
  await act(async () => {
    state = "ended";
    for (const listener of listeners) listener();
  });
  expect(publish).not.toHaveBeenCalled();
  mounted.rerender(view(false, "Thread composer"));
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
});

it("carries held drafts with mixed automatic, explicit and quiet mentions without displacing authored drafts", () => {
  const scope = "reply-hold-mixed";
  const from = "reply-hold:task";
  const to = "draft:chat:thread:root";
  const ada = {
    pubkey: "a".repeat(64),
    name: "Ada",
    automatic: true as const,
  };
  const bea = {
    pubkey: "b".repeat(64),
    name: "Bea",
    explicit: true as const,
  };
  const cam = {
    pubkey: "c".repeat(64),
    name: "Cam",
    quiet: true as const,
  };
  const dan = {
    pubkey: "d".repeat(64),
    name: "Dan",
    quiet: true as const,
  };

  // 1. Automatic-only held draft does not join or add blank lines to an authored
  // saved draft containing only a quiet mention, nor to an authored blank draft.
  for (const saved of [
    mentionDraft({
      text: "@Cam ",
      recipients: [],
      quiet: [{ ...cam, start: 0, end: 4 }],
    }),
    typedDraft({ text: "", recipients: [] }),
  ]) {
    writeView(scope, to, saved);
    writeView(
      scope,
      from,
      mentionDraft({
        text: "@Ada ",
        recipients: [{ ...ada, start: 0, end: 4 }],
      }),
    );
    expect(carryHeldDraft(scope, from, to)).toBe(true);
    expect(readView(scope, from, null)).toBeNull();
    expect(readView(scope, to, null)).toEqual(saved);
  }

  // 2. Mixed held draft (automatic + explicit + quiet, with and without snapshot)
  // strips only the automatic recipient when appended to an authored saved draft.
  const heldDoc = projectComposerDocument(
    schema.nodes.doc.create(
      null,
      schema.nodes.paragraph.create(null, [
        schema.nodes.token.create({ source: "@Ada", recipient: ada }),
        schema.text(" ask "),
        schema.nodes.token.create({ source: "@Dan", reference: dan }),
      ]),
    ),
  ).draft;
  const heldPlain = mentionDraft({
    text: "@Ada ask @Dan",
    recipients: [{ ...ada, start: 0, end: 4 }],
    quiet: [{ ...dan, start: 9, end: 13 }],
  });
  for (const held of [heldDoc, heldPlain]) {
    writeView(
      scope,
      to,
      mentionDraft({
        text: "@Bea see @Cam",
        recipients: [{ ...bea, start: 0, end: 4 }],
        quiet: [{ ...cam, start: 9, end: 13 }],
      }),
    );
    writeView(scope, from, held);
    expect(carryHeldDraft(scope, from, to)).toBe(true);
    const carried = mentionDraft(readView(scope, to, null));
    expect(carried.text).toBe("@Bea see @Cam\n\nask @Dan");
    expect(carried.recipients).toEqual([{ ...bea, start: 0, end: 4 }]);
    expect(carried.quiet).toEqual([
      { ...cam, start: 9, end: 13 },
      { ...dan, start: 19, end: 23 },
    ]);
  }

  // 3. When the target is post-send empty, the held draft keeps both its
  // automatic recipient and quiet mention intact.
  writeView(scope, to, mentionDraft(""));
  writeView(scope, from, heldDoc);
  expect(carryHeldDraft(scope, from, to)).toBe(true);
  const kept = mentionDraft(readView(scope, to, null));
  expect(kept.text).toBe("@Ada ask @Dan");
  expect(kept.recipients).toEqual([{ ...ada, start: 0, end: 4 }]);
  expect(kept.quiet).toEqual([{ ...dan, start: 9, end: 13 }]);
  clearView(scope, to);
});

it.each([
  ["an empty target takes the held pick", null, "", "held"],
  ["an authored target takes the held pick", null, "Saved", "held"],
  ["a target keeps its own pick", "own", "Saved", "own"],
])(
  "moves agents picked while held with the text: %s",
  (_name, own, text, kept) => {
    const scope = "reply-hold-agents";
    const agent = (name: string) => [{ pubkey: "a".repeat(64), name }];
    writeView(scope, "to", text ? typedDraft(mentionDraft(text)) : null);
    writeView(scope, "to:agents", own && agent(own));
    writeView(scope, "from", typedDraft(mentionDraft("Held")));
    writeView(scope, "from:agents", agent("held"));
    expect(carryHeldDraft(scope, "from", "to")).toBe(true);
    expect(readView(scope, "to:agents", null)).toEqual(agent(kept));
    expect(readView(scope, "from:agents", null)).toBeNull();
  },
);

it.each(["automatic", "seeded"])(
  "leaves behind an %s tag for an agent outside the confirmed chat",
  (mark) => {
    const scope = "reply-hold-members";
    const ada = "a".repeat(64);
    const bea = "b".repeat(64);
    writeView(
      scope,
      "from",
      typedDraft(
        mentionDraft({
          text: "@Ada @Bea please look",
          recipients: [
            { pubkey: ada, name: "Ada", start: 0, end: 4, [mark]: true },
            { pubkey: bea, name: "Bea", start: 5, end: 9, [mark]: true },
          ],
        }),
      ),
    );
    writeView(scope, "to", null);
    expect(carryHeldDraft(scope, "from", "to", [bea])).toBe(true);
    const carried = mentionDraft(readView(scope, "to", null));
    expect(carried.text).toBe("@Bea please look");
    expect(carried.recipients.map(({ pubkey }) => pubkey)).toEqual([bea]);
  },
);

const plan = (items: string[]) => ({
  kind: "plugin" as const,
  id: "plan",
  label: "Plan",
  owner: "test/fixture",
  items: items.map((text) => ({ id: text, text })),
});

it("carries held plugin chips into the saved draft's row, each once", () => {
  const other = { ...plan(["B"]), id: "other" };
  writeView("carry", "to", {
    text: "Saved",
    recipients: [],
    chips: [plan(["A"])],
  });
  writeView("carry", "from", {
    text: "Held",
    recipients: [],
    chips: [plan(["A"]), other],
  });
  expect(carryHeldDraft("carry", "from", "to")).toBe(true);
  expect(readView("carry", "to", null)).toMatchObject({
    text: "Saved\n\nHeld",
    chips: [plan(["A"]), other],
  });
  expect(readView("carry", "from", null)).toBeNull();
});

it("keeps both drafts when their plugin chips share an id but differ", () => {
  const saved = { text: "Saved", recipients: [], chips: [plan(["A"])] };
  const held = { text: "Held", recipients: [], chips: [plan(["B"])] };
  const agents = [{ pubkey: "a".repeat(64), name: "Ada" }];
  writeView("carry", "to", saved);
  writeView("carry", "from", held);
  writeView("carry", "from:agents", agents);
  expect(carryHeldDraft("carry", "from", "to")).toBe(false);
  expect(readView("carry", "to", null)).toEqual(saved);
  expect(readView("carry", "from", null)).toEqual(held);
  // Agents picked for the held text stay with it.
  expect(readView("carry", "to:agents", null)).toBeNull();
  expect(readView("carry", "from:agents", null)).toEqual(agents);
  clearView("carry", "from:agents");
});

it("keeps both drafts when their plugin chips together wouldn't fit the chip tag", () => {
  const many = (prefix: string) =>
    Array.from({ length: 20 }, (_, index) => ({
      ...plan(["A"]),
      id: `${prefix}${index}`,
    }));
  const saved = { text: "Saved", recipients: [], chips: many("s") };
  const held = { text: "Held", recipients: [], chips: many("h") };
  writeView("carry", "to", saved);
  writeView("carry", "from", held);
  expect(carryHeldDraft("carry", "from", "to")).toBe(false);
  expect(readView("carry", "to", null)).toEqual(saved);
  expect(readView("carry", "from", null)).toEqual(held);
});
