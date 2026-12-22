// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RelaySession } from "../relay/session";
import { followUpQueue } from "./follow-up-queue";
import { readView, writeView } from "../../shared/view-state";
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

it("keeps a team's members tagged for older builds when merged text is too long to save as a document", () => {
  const members = [
    { pubkey: "a".repeat(64), name: "Juni" },
    { pubkey: "b".repeat(64), name: "Carmen" },
  ];
  const saved = "x".repeat(9000);
  writeView("scope", "to", saved);
  writeView("scope", "from", {
    text: `@Crew ${"y".repeat(9000)}`,
    recipients: members.map((member) => ({
      ...member,
      team: "Crew",
      start: 0,
      end: 5,
    })),
  });
  expect(carryHeldDraft("scope", "from", "to")).toBe(true);
  const { text, recipients } = mentionDraft(readView("scope", "to", null));
  expect(text).toBe(`${saved}\n\n@Juni @Carmen ${"y".repeat(9000)}`);
  // A build without teams keeps only a recipient whose own name is its span.
  expect(
    recipients.map(({ pubkey, start, end }) => [
      pubkey,
      text.slice(start, end),
    ]),
  ).toEqual(members.map(({ pubkey, name }) => [pubkey, `@${name}`]));
});
