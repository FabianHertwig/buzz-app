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
import { carryHeldDraft, ReplyHold } from "./reply-hold";
import { readView, writeView } from "../../shared/view-state";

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
  writeView("carry", "to", saved);
  writeView("carry", "from", held);
  expect(carryHeldDraft("carry", "from", "to")).toBe(false);
  expect(readView("carry", "to", null)).toEqual(saved);
  expect(readView("carry", "from", null)).toEqual(held);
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
