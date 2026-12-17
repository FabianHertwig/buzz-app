// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAgentLibrary } from "../agents/library";
import { readyAgentChoices } from "../agents/test-fakes";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type { ThreadSnapshot, ThreadView } from "../relay/threads";
import type { MessageComposerProps } from "./MessageComposer";
import type { MessageRowProps } from "./MessageRow";
import { replyTree } from "./reply-tree";
import { ThreadPanel } from "./ThreadPanel";
import { indexBranchUnreadCounts } from "./thread-virtual";

vi.mock("./TypingIndicator", () => ({
  TypingIndicator: () => null,
  useLiveConversationAgents: () => [],
}));
vi.mock("../relay/react", () => {
  const profiles = new Map();
  return { useProfileGeneration: () => 0, useRowProfiles: () => profiles };
});
vi.mock("./MessageRow", () => ({
  MessageRow: ({
    row,
    branchSummary,
  }: MessageRowProps & { branchSummary?: ReactNode }) => (
    <article data-message-id={row.id}>
      <span>{row.content}</span>
      {branchSummary}
    </article>
  ),
}));
vi.mock("./MessageComposer", () => ({
  MessageComposer: ({ placeholder }: MessageComposerProps) => (
    <textarea aria-label={placeholder ?? "Reply"} />
  ),
}));

type Entry = {
  target: Element;
  contentRect: { width: number; height: number };
};

const observers = new Set<{
  callback: (entries: Entry[]) => void;
  targets: Set<Element>;
  virtua: boolean;
}>();

const viewer = "c".repeat(64);
const authorA = "a".repeat(64);
const authorB = "b".repeat(64);

function makeId(index: number) {
  return index.toString(16).padStart(64, "0");
}

function makeMessage(
  index: number,
  content: string,
  createdAt: number,
  replyParentId?: string,
): ChannelMessage {
  return {
    id: makeId(index),
    channelId: "channel",
    authorId: index % 2 === 0 ? authorA : authorB,
    content,
    createdAt,
    mentions: [],
    participants: [],
    attachments: [],
    reactions: [],
    replyCount: 0,
    ...(replyParentId ? { replyParentId } : {}),
  };
}

function flushVirtuaResize(rowHeight = 60) {
  for (const observer of observers) {
    if (!observer.virtua) continue;
    const entries: Entry[] = [];
    for (const target of observer.targets) {
      const isItem = target.tagName === "LI";
      entries.push({
        target,
        contentRect: {
          width: 800,
          height: isItem ? rowHeight : 600,
        },
      });
    }
    if (entries.length) observer.callback(entries);
  }
}

beforeEach(() => {
  vi.stubGlobal("scrollTo", () => {});
  Element.prototype.scrollTo = () => {};
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.parentElement;
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly watch = {
        callback: undefined as unknown as (entries: Entry[]) => void,
        targets: new Set<Element>(),
        virtua: new Error().stack?.includes("node_modules/virtua") ?? false,
      };
      constructor(callback: (entries: Entry[]) => void) {
        this.watch.callback = callback;
        observers.add(this.watch);
      }
      observe(target: Element) {
        this.watch.targets.add(target);
      }
      unobserve(target: Element) {
        this.watch.targets.delete(target);
      }
      disconnect() {
        observers.delete(this.watch);
      }
    },
  );
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(Element.prototype, "scrollTo");
  observers.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function createHarness(
  root: ChannelMessage,
  initialReplies: ChannelMessage[],
  unreadIds: ReadonlySet<string> = new Set(),
) {
  let snapshot: ThreadSnapshot = {
    status: "ready",
    root,
    replies: initialReplies,
    error: undefined,
    canLoadMore: false,
    limited: false,
  };
  const listeners = new Set<() => void>();
  const view: ThreadView = {
    snapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: vi.fn(async () => {}),
    loadMore: vi.fn(async () => {}),
    retarget: vi.fn<ThreadView["retarget"]>(async () => "selected"),
    dispose: vi.fn(),
  };
  const attentionCalls = vi.fn((_channelId: string, id: string) => ({
    unread: unreadIds.has(id),
  }));
  const profiles = new Map();
  const agentsSnapshot = readyAgentChoices([]);
  const unreadSnap =
    unreadIds.size > 0
      ? { observedCount: unreadIds.size, latestUnreadAt: 1000 }
      : undefined;
  const session = {
    viewer,
    thread: vi.fn(() => view),
    profiles: {
      ensure: vi.fn(async () => {}),
      snapshot: () => profiles,
      subscribe: () => () => {},
    },
    agentChoices: {
      ...createAgentLibrary(undefined).queries,
      snapshot: () => agentsSnapshot,
    },
    messages: { retry: vi.fn() },
    media: () => undefined,
    unread: {
      sync: () => ({ capability: "supported", completeness: "complete" }),
      snapshot: () => unreadSnap,
      subscribe: () => () => {},
      attention: attentionCalls,
      threadReadThrough: () => 250,
    },
  } as unknown as RelaySession;

  return {
    session,
    attentionCalls,
    publish(nextReplies: ChannelMessage[]) {
      snapshot = { ...snapshot, replies: nextReplies };
      for (const listener of listeners) listener();
    },
  };
}

async function settleVirtualizer(rowHeight = 60) {
  for (let pass = 0; pass < 2; pass++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    act(() => {
      flushVirtuaResize(rowHeight);
    });
  }
}

it("mounts only a bounded window of reply rows for a 500-reply thread and supports live reply append", async () => {
  const root = makeMessage(1, "Thread root", 1);
  const replies = Array.from({ length: 500 }, (_, index) =>
    makeMessage(index + 2, `Reply #${index + 1}`, 10 + index),
  );
  const harness = createHarness(root, replies);

  const { container } = render(
    <ThreadPanel
      active
      session={harness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={root.id}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );
  await settleVirtualizer();

  const list = container.querySelector("ol");
  expect(list).not.toBeNull();
  const mountedBefore = list?.querySelectorAll("[data-message-id]").length ?? 0;
  expect(mountedBefore).toBeGreaterThanOrEqual(10);
  expect(mountedBefore).toBeLessThan(60);

  // The dock hides a collapsed tab without unmounting its history.
  const history = screen.getByRole("region", { name: "Thread messages" });
  for (const width of [0, 800]) {
    Object.defineProperty(history, "clientWidth", {
      value: width,
      configurable: true,
    });
    act(() => {
      for (const observer of [...observers]) {
        if (!observer.virtua && observer.targets.has(history)) {
          observer.callback([
            {
              target: history,
              contentRect: { width, height: width ? 600 : 0 },
            },
          ]);
        }
      }
    });
    await settleVirtualizer();
    const rows = container.querySelectorAll("ol [data-message-id]");
    expect(rows.length).toBeLessThan(60);
    expect(rows.length).toBeGreaterThan(0);
  }

  // Live reply append keeps the new latest reply mounted while keeping the DOM window bounded.
  const liveReply = makeMessage(502, "Live reply #501", 600);
  act(() => {
    harness.publish([...replies, liveReply]);
  });
  await settleVirtualizer();

  const mountedAfter = list?.querySelectorAll("[data-message-id]").length ?? 0;
  expect(mountedAfter).toBeGreaterThanOrEqual(10);
  expect(mountedAfter).toBeLessThan(60);
  expect(
    list?.querySelector(`[data-message-id="${liveReply.id}"]`),
  ).not.toBeNull();
});

it("keeps unread divider, exact jump-to-reply target, and expandable nested branch working in a 500-reply thread", async () => {
  const root = makeMessage(1, "Thread root", 1);
  const replies = Array.from({ length: 500 }, (_, index) =>
    makeMessage(index + 2, `Reply #${index + 1}`, 10 + index),
  );
  const branchHead = replies[0];
  const targetReply = replies[299];
  const unreadReply = replies[249];
  if (!branchHead || !targetReply || !unreadReply) {
    throw new Error("Expected fixture replies");
  }
  const nestedChild1 = makeMessage(601, "Nested reply 1", 1001, branchHead.id);
  const nestedChild2 = makeMessage(602, "Nested reply 2", 1002, branchHead.id);
  const unreadIds = new Set([unreadReply.id, nestedChild2.id]);
  const harness = createHarness(
    root,
    [...replies, nestedChild1, nestedChild2],
    unreadIds,
  );

  // Ordinary open at root shows unread divider and branch unread summary while staying virtualized.
  const firstRender = render(
    <ThreadPanel
      active
      session={harness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={root.id}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );
  await settleVirtualizer();

  const list = firstRender.container.querySelector("ol");
  expect(list).not.toBeNull();
  const mountedFirst = list?.querySelectorAll("[data-message-id]").length ?? 0;
  expect(mountedFirst).toBeGreaterThanOrEqual(10);
  expect(mountedFirst).toBeLessThan(60);
  expect(
    firstRender.container.querySelector("[data-new-messages-boundary]"),
  ).not.toBeNull();
  const expandButton = screen.getByRole("button", {
    name: /View 2 replies\. 1 new in available replies/i,
  });
  fireEvent.click(expandButton);
  expect(screen.getByText("Nested reply 1")).toBeInTheDocument();
  expect(screen.getByText("Nested reply 2")).toBeInTheDocument();
  firstRender.unmount();

  // Exact jump-to-reply target (#300) stays mounted inside the virtualized 500-reply thread.
  const secondRender = render(
    <ThreadPanel
      active
      session={harness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={targetReply.id}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );
  await settleVirtualizer();

  const targetList = secondRender.container.querySelector("ol");
  expect(targetList).not.toBeNull();
  const mountedTarget =
    targetList?.querySelectorAll("[data-message-id]").length ?? 0;
  expect(mountedTarget).toBeGreaterThanOrEqual(10);
  expect(mountedTarget).toBeLessThan(60);
  expect(
    targetList?.querySelector(`[data-message-id="${targetReply.id}"]`),
  ).not.toBeNull();
});

it("pre-indexes branch descendant unread attention identically to per-branch scans", () => {
  const rootId = makeId(1);
  const topA = makeMessage(2, "Top A", 10);
  const topB = makeMessage(3, "Top B", 20);
  const childA1 = makeMessage(4, "A1", 30, topA.id);
  const childA2 = makeMessage(5, "A2", 40, topA.id);
  const childA3 = makeMessage(6, "A3 (reply to A2)", 50, childA2.id);
  const childB1 = makeMessage(7, "B1", 60, topB.id);
  const replies = [topA, topB, childA1, childA2, childA3, childB1];
  const unreadSet = new Set([childA1.id, childA3.id]);

  const tree = replyTree(replies, rootId);
  const branchReplies = new Map<string, ChannelMessage[]>();
  for (const reply of replies) {
    for (const ancestor of tree.ancestors(reply.id)) {
      const list = branchReplies.get(ancestor) ?? [];
      list.push(reply);
      branchReplies.set(ancestor, list);
    }
  }

  let calls = 0;
  const indexed = indexBranchUnreadCounts(
    replies,
    tree,
    branchReplies.size > 0,
    (id) => {
      calls++;
      return unreadSet.has(id);
    },
  );

  // Verify exact parity with the previous per-branch scan for every reply.
  for (const reply of replies) {
    const descendants = branchReplies.get(reply.id) ?? [];
    const expected = descendants.filter((child) =>
      unreadSet.has(child.id),
    ).length;
    expect(indexed.get(reply.id) ?? 0).toBe(expected);
  }
  expect(indexed.get(topA.id)).toBe(2);
  expect(indexed.get(topB.id) ?? 0).toBe(0);
  // Only nested replies (4) are queried once each — never top-level replies.
  expect(calls).toBe(4);

  // Flat threads with no nested branches skip unread queries completely.
  let flatCalls = 0;
  const flatReplies = [topA, topB];
  const flatTree = replyTree(flatReplies, rootId);
  const flatIndexed = indexBranchUnreadCounts(
    flatReplies,
    flatTree,
    false,
    () => {
      flatCalls++;
      return true;
    },
  );
  expect(flatIndexed.size).toBe(0);
  expect(flatCalls).toBe(0);
});
