// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { keypair, signed } from "../relay/testing";
import { createTyping } from "../relay/typing";
import { useActivityIndicator } from "./use-activity-indicator";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const agent = keypair(),
  other = keypair(),
  viewer = keypair();
const epoch = 1_800_000_000;
const thread = "c".repeat(64);
const otherThread = "d".repeat(64);
const row = (id: string, threadRootId?: string): ChannelMessage => ({
  id,
  channelId: "here",
  ...(threadRootId ? { threadRootId, replyParentId: threadRootId } : {}),
  authorId: agent.pubkey,
  createdAt: 100,
  content: "",
  mentions: [],
  attachments: [],
  reactions: [],
  participants: [],
  replyCount: 0,
});
const pulse = (key: typeof agent, channelId: string, root?: string) =>
  signed(key, {
    kind: 20002,
    content: "",
    tags: [["h", channelId], ...(root ? [["e", root, "", "reply"]] : [])],
    created_at: epoch,
  });

it("renders only for typing in its own conversation and thread", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const typing = createTyping(
    viewer.pubkey,
    () => true,
    (listener) => listener(),
  );
  const session = { typing: typing.capability } as unknown as RelaySession;
  const renders = { top: 0, thread: 0 };
  const live = { top: false, thread: false };
  function Probe(props: { name: "top" | "thread"; message: ChannelMessage }) {
    renders[props.name]++;
    live[props.name] = useActivityIndicator(session, props.message, true);
    return null;
  }
  render(
    <>
      <Probe name="top" message={row("top")} />
      <Probe name="thread" message={row("reply", thread)} />
    </>,
  );
  const before = { ...renders };

  act(() => typing.accept([pulse(other, "elsewhere")], true));
  expect(renders).toEqual(before);
  act(() => typing.accept([pulse(other, "here", otherThread)], true));
  expect(renders.thread).toBe(before.thread);

  act(() => typing.accept([pulse(agent, "here")], true));
  act(() => typing.accept([pulse(agent, "here", thread)], true));
  expect(live).toEqual({ top: true, thread: true });

  act(() => vi.advanceTimersByTime(8_000));
  expect(live).toEqual({ top: false, thread: false });
});
