// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAgentActivity } from "../agents/activity";
import { createLocalAgentActivity } from "../agents/local-activity";
import type { ChannelMessage } from "../relay/contracts";
import type { MessageRowProps } from "./MessageRow";
import { ThreadPanel } from "./ThreadPanel";
import { row, stubThreadLayout, threadSession } from "./thread-panel-testing";

vi.mock("./use-reading", () => ({
  Reading: () => null,
  readingPositioned: () => {},
}));
vi.mock("../relay/react", () => {
  const profiles = new Map();
  return { useProfileGeneration: () => 0, useRowProfiles: () => profiles };
});
vi.mock("./MessageRow", () => ({
  MessageRow: ({ row }: MessageRowProps) => <article>{row.content}</article>,
}));
vi.mock("./MessageComposer", () => ({ MessageComposer: () => null }));
stubThreadLayout();

it("shows a failure in open activity history and keeps edits when it reopens", async () => {
  const agent = "b".repeat(64);
  const local = createLocalAgentActivity();
  const activity = createAgentActivity(
    true,
    () => {},
    () => true,
    undefined,
    undefined,
    { source: local.reader, scope: "test" },
  );
  const release = activity.queries.activate();
  onTestFinished(() => {
    release();
    activity.dispose();
  });
  const thread = threadSession([], activity.queries);
  const replies: ChannelMessage[] = [
    { ...row("request", "root"), threadRootId: "root", createdAt: 1 },
    {
      ...row("checking", "root"),
      threadRootId: "root",
      createdAt: 2,
      authorId: agent,
      audience: "agents",
    },
    {
      ...row("writing", "root"),
      threadRootId: "root",
      createdAt: 3,
      authorId: agent,
      audience: "agents",
    },
  ];
  render(
    <ThreadPanel
      session={thread.session}
      scope="test"
      channelName="C"
      channelId="c"
      messageId="root"
      onOpenLink={() => false}
    />,
  );
  thread.update(replies);

  fireEvent.click(
    screen.getByRole("button", { name: /^Show activity history/ }),
  );
  expect(screen.getByText("checking")).toBeVisible();

  const work = local.begin({
    scope: "test",
    agent,
    channelId: "c",
    messageId: "root",
    threadRootId: "root",
  });
  act(() => work.started());
  act(() => work.finish({ ok: false, error: "Provider failed" }));
  expect(await screen.findByText("Provider failed")).toBeVisible();

  fireEvent.click(
    screen.getByRole("button", { name: /^Collapse activity history/ }),
  );
  expect(screen.queryByText("Provider failed")).not.toBeInTheDocument();
  thread.update(
    replies.map((reply) =>
      reply.id === "checking"
        ? { ...reply, content: "Edited activity" }
        : reply,
    ),
  );

  fireEvent.click(
    screen.getByRole("button", { name: /^Show activity history/ }),
  );
  expect(screen.getByText("Edited activity")).toBeVisible();
  expect(screen.getByText("Provider failed")).toBeVisible();
});
