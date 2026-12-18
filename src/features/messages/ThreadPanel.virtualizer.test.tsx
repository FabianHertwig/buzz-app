// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAgentLibrary } from "../agents/library";
import { readyAgentChoices } from "../agents/test-fakes";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type { ThreadSnapshot, ThreadView } from "../relay/threads";
import type { MessageComposerProps } from "./MessageComposer";
import type { MessageRowProps } from "./MessageRow";
import { ThreadPanel } from "./ThreadPanel";

let nextComposerSendId: string | undefined;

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
    keepMounted,
  }: MessageRowProps & { branchSummary?: ReactNode }) => {
    const [playing, setPlaying] = useState(false);
    const [viewerOpen, setViewerOpen] = useState(false);
    useEffect(
      () => (playing ? keepMounted?.(row.id) : undefined),
      [playing, keepMounted, row.id],
    );
    useEffect(
      () => (viewerOpen ? keepMounted?.(row.id) : undefined),
      [viewerOpen, keepMounted, row.id],
    );
    return (
      <article data-message-id={row.id} tabIndex={-1}>
        <span>{row.content}</span>
        {row.attachments.length > 0 && (
          <>
            <button type="button" onClick={() => setPlaying((on) => !on)}>
              {playing ? `Pause ${row.content}` : `Play ${row.content}`}
            </button>
            <button
              type="button"
              onClick={() => setViewerOpen((open) => !open)}
            >
              {viewerOpen ? `Close ${row.content}` : `Open ${row.content}`}
            </button>
          </>
        )}
        {branchSummary}
      </article>
    );
  },
}));
vi.mock("./MessageComposer", () => ({
  MessageComposer: ({ placeholder, onSend }: MessageComposerProps) => (
    <div>
      <textarea aria-label={placeholder ?? "Reply"} />
      <button
        type="button"
        onClick={() => {
          if (nextComposerSendId) onSend?.(nextComposerSendId);
        }}
      >
        Send mock reply
      </button>
    </div>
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
  attachments: ChannelMessage["attachments"] = [],
  extra?: Partial<ChannelMessage>,
): ChannelMessage {
  return {
    id: makeId(index),
    channelId: "channel",
    authorId: index % 2 === 0 ? authorA : authorB,
    content,
    createdAt,
    mentions: [],
    participants: [],
    attachments,
    reactions: [],
    replyCount: 0,
    ...(replyParentId ? { replyParentId } : {}),
    ...extra,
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
  Element.prototype.scrollBy = function (
    this: Element,
    xOrOptions?: number | ScrollToOptions,
    y?: number,
  ) {
    if (typeof xOrOptions === "number") {
      this.scrollTop += y ?? 0;
    } else if (xOrOptions?.top) {
      this.scrollTop += xOrOptions.top;
    }
  };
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
  nextComposerSendId = undefined;
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(Element.prototype, "scrollTo");
  Reflect.deleteProperty(Element.prototype, "scrollBy");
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
  const nestedChild3 = makeMessage(
    603,
    "Nested reply 3",
    1003,
    nestedChild2.id,
  );
  const unreadIds = new Set([unreadReply.id, nestedChild2.id, nestedChild3.id]);
  const harness = createHarness(
    root,
    [...replies, nestedChild1, nestedChild2, nestedChild3],
    unreadIds,
  );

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
    name: /View 3 replies\. 2 new in available replies/i,
  });
  fireEvent.click(expandButton);
  expect(screen.getByText("Nested reply 1")).toBeInTheDocument();
  expect(screen.getByText("Nested reply 2")).toBeInTheDocument();
  expect(screen.getByText("Nested reply 3")).toBeInTheDocument();
  firstRender.unmount();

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

it("keeps mounted reply DOM identity and focus when a thread grows past the virtualization threshold", async () => {
  const root = makeMessage(1, "Thread root", 1);
  const initialReply = makeMessage(2, "Exact reply", 10);
  const harness = createHarness(root, [initialReply]);

  const { container } = render(
    <ThreadPanel
      active
      session={harness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={initialReply.id}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );

  const originalList = container.querySelector("ol");
  const originalRow = container.querySelector<HTMLElement>(
    `[data-message-id="${initialReply.id}"]`,
  );
  expect(originalList).not.toBeNull();
  expect(originalRow).not.toBeNull();
  originalRow?.focus();
  expect(document.activeElement).toBe(originalRow);

  const expandedReplies = [
    initialReply,
    ...Array.from({ length: 80 }, (_, index) =>
      makeMessage(index + 3, `Loaded reply #${index + 1}`, 20 + index),
    ),
  ];
  act(() => {
    harness.publish(expandedReplies);
  });

  expect(container.querySelector("ol")).toBe(originalList);
  expect(
    container.querySelector(`[data-message-id="${initialReply.id}"]`),
  ).toBe(originalRow);
  expect(document.activeElement).toBe(originalRow);
});

it("waits for initial virtualized items before running initial positioning and unread-line placement", async () => {
  const root = makeMessage(1, "Thread root", 1);
  const replies = Array.from({ length: 200 }, (_, index) =>
    makeMessage(index + 2, `Reply #${index + 1}`, 10 + index),
  );
  const harness = createHarness(root, replies);

  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.querySelector("[data-message-id]") ? 4000 : 600;
    },
  );

  const { container, unmount } = render(
    <ThreadPanel
      active
      localOnly
      session={harness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={root.id}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );
  await settleVirtualizer(40);

  const scroller = container.querySelector<HTMLElement>(
    '[aria-label="Thread messages"]',
  );
  expect(scroller).not.toBeNull();
  expect(scroller?.scrollTop).toBe(4000);
  unmount();

  const unreadReply = replies[120];
  if (!unreadReply) throw new Error("Expected fixture reply");
  const unreadHarness = createHarness(root, replies, new Set([unreadReply.id]));
  const originalGetRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-new-messages-boundary")) {
        return {
          x: 0,
          y: 1200,
          top: 1200,
          bottom: 1224,
          left: 0,
          right: 800,
          width: 800,
          height: 24,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalGetRect.call(this);
    },
  );

  const second = render(
    <ThreadPanel
      active
      session={unreadHarness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={root.id}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );
  await settleVirtualizer(40);

  const unreadScroller = second.container.querySelector<HTMLElement>(
    '[aria-label="Thread messages"]',
  );
  expect(
    second.container.querySelector("[data-new-messages-boundary]"),
  ).not.toBeNull();
  expect(unreadScroller?.scrollTop).toBe(1200);
});

it("pins returning Back/Forward anchors and off-screen own-send replies in virtualized threads", async () => {
  const root = makeMessage(1, "Thread root", 1);
  const replies = Array.from({ length: 300 }, (_, index) =>
    makeMessage(index + 2, `Reply #${index + 1}`, 10 + index),
  );
  const returningAnchor = replies[150];
  const sentReply = makeMessage(901, "My off-screen reply", 1500);
  if (!returningAnchor) throw new Error("Expected fixture reply");
  const harness = createHarness(root, replies);

  const controller = new AbortController();
  const navigation = {
    signal: controller.signal,
    traversal: true,
    target: {
      kind: "conversation" as const,
      channelId: "channel",
      messageId: root.id,
      threadRootId: root.id,
    },
    focus: "content" as const,
    interrupted: false,
    complete: vi.fn(),
    position: (place: string) =>
      place === "thread"
        ? {
            anchor: {
              id: returningAnchor.id,
              top: 40,
              ancestors: [],
            },
          }
        : undefined,
    savePosition: vi.fn(),
  };

  const { container } = render(
    <ThreadPanel
      active
      session={harness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={root.id}
      navigation={navigation as never}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );
  await settleVirtualizer();

  expect(
    container.querySelector(`[data-message-id="${returningAnchor.id}"]`),
  ).not.toBeNull();

  const scrolledIds: Array<string | undefined> = [];
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(
    function (this: HTMLElement) {
      scrolledIds.push(this.dataset.messageId);
    },
  );
  const repliesWithSent = [
    ...replies.slice(0, 140),
    sentReply,
    ...replies.slice(140),
  ];
  nextComposerSendId = sentReply.id;
  fireEvent.click(screen.getByRole("button", { name: "Send mock reply" }));
  act(() => {
    harness.publish(repliesWithSent);
  });
  await settleVirtualizer();

  expect(scrolledIds).toContain(sentReply.id);
});

it("keeps a restored reading anchor aligned when Virtua updates list height before paint", async () => {
  const root = makeMessage(1, "Thread root", 100);
  const replies = Array.from({ length: 200 }, (_, index) =>
    makeMessage(index + 2, `Reply ${index + 1}`, 200 + index, root.id),
  );
  const returningAnchor = replies[150];
  if (!returningAnchor) throw new Error("Expected fixture reply");
  const harness = createHarness(root, replies);

  let scrollHeight = 2000;
  let anchorTop = 40;
  let scrollTop = 600;
  const controller = new AbortController();
  const navigation = {
    signal: controller.signal,
    traversal: true,
    target: {
      kind: "conversation" as const,
      channelId: "channel",
      messageId: root.id,
      threadRootId: root.id,
    },
    focus: "content" as const,
    interrupted: false,
    complete: vi.fn(),
    position: (place: string) =>
      place === "thread"
        ? {
            anchor: {
              id: returningAnchor.id,
              top: 40,
              ancestors: [],
            },
          }
        : undefined,
    savePosition: vi.fn(),
  };

  const { container } = render(
    <ThreadPanel
      active
      session={harness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={root.id}
      navigation={navigation as never}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );
  await settleVirtualizer();

  const region = screen.getByRole("region", { name: "Thread messages" });
  const list = container.querySelector("ol");
  const anchorRow = container.querySelector<HTMLElement>(
    `[data-message-id="${returningAnchor.id}"]`,
  );
  if (!list || !anchorRow) throw new Error("Expected virtualized list and row");

  Object.defineProperty(region, "clientHeight", {
    configurable: true,
    get: () => 600,
  });
  Object.defineProperty(region, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(region, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      const delta = value - scrollTop;
      scrollTop = value;
      anchorTop -= delta;
    },
  });
  vi.spyOn(region, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        top: 0,
        bottom: 600,
        left: 0,
        right: 800,
        width: 800,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect,
  );
  vi.spyOn(list, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        top: 0,
        bottom: scrollHeight,
        left: 0,
        right: 800,
        width: 800,
        height: scrollHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect,
  );
  let sawAnchor = false;
  for (const item of Array.from(list.children)) {
    const containsAnchor = item.contains(anchorRow);
    const afterAnchor = sawAnchor;
    if (containsAnchor) sawAnchor = true;
    vi.spyOn(item, "getBoundingClientRect").mockImplementation(() => {
      const top = containsAnchor
        ? anchorTop
        : afterAnchor
          ? anchorTop + 100
          : -200;
      const height = 80;
      return {
        top,
        bottom: top + height,
        left: 0,
        right: 800,
        width: 800,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });
  }
  for (const row of container.querySelectorAll<HTMLElement>(
    "[data-message-id]",
  )) {
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
      const top = row === anchorRow ? anchorTop : -200;
      const height = 80;
      return {
        top,
        bottom: top + height,
        left: 0,
        right: 800,
        width: 800,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });
  }

  fireEvent.wheel(region);
  const beforeScrollTop = scrollTop;
  scrollHeight = 2127;
  anchorTop += 127;
  await act(async () => {
    list.style.height = "2127px";
  });

  expect(scrollTop).toBe(beforeScrollTop + 127);
  expect(anchorTop).toBe(40);
});

it("keeps top-level and nested replies mounted while active media or dialogs hold them, then unmounts once released", async () => {
  const root = makeMessage(1, "Thread root", 1);
  const audioAttachment: ChannelMessage["attachments"] = [
    {
      url: "https://example.org/media/clip.mp3",
      kind: "audio",
      mime: "audio/mpeg",
    },
  ];
  const replies = Array.from({ length: 500 }, (_, index) =>
    makeMessage(
      index + 2,
      `Reply #${index + 1}`,
      10 + index,
      undefined,
      index === 1 ? audioAttachment : [],
    ),
  );
  const mediaReply = replies[1];
  const branchHead = replies[2];
  const ordinaryReply = replies[3];
  if (!mediaReply || !branchHead || !ordinaryReply) {
    throw new Error("Expected fixture replies");
  }
  const nestedMediaReply = makeMessage(
    601,
    "Nested audio reply",
    1001,
    branchHead.id,
    audioAttachment,
  );
  const harness = createHarness(root, [...replies, nestedMediaReply]);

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

  const region = screen.getByRole("region", { name: "Thread messages" });
  Object.defineProperty(region, "scrollHeight", {
    configurable: true,
    get: () => 30_000,
  });
  const list = container.querySelector("ol");
  if (!list) throw new Error("Expected virtualized list");

  fireEvent.click(screen.getByRole("button", { name: /View 1 reply/i }));
  const mediaNode = list.querySelector<HTMLElement>(
    `[data-message-id="${mediaReply.id}"]`,
  );
  const nestedNode = list.querySelector<HTMLElement>(
    `[data-message-id="${nestedMediaReply.id}"]`,
  );
  expect(mediaNode).not.toBeNull();
  expect(nestedNode).not.toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Play Reply #2" }));
  fireEvent.click(screen.getByRole("button", { name: "Open Reply #2" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Play Nested audio reply" }),
  );
  (document.activeElement as HTMLElement | null)?.blur?.();

  act(() => {
    fireEvent.wheel(region);
    region.scrollTop = 15_000;
    fireEvent.scroll(region);
  });
  await settleVirtualizer();

  expect(
    list.querySelector(`[data-message-id="${ordinaryReply.id}"]`),
  ).toBeNull();
  expect(list.querySelector(`[data-message-id="${mediaReply.id}"]`)).toBe(
    mediaNode,
  );
  expect(list.querySelector(`[data-message-id="${nestedMediaReply.id}"]`)).toBe(
    nestedNode,
  );

  fireEvent.click(screen.getByRole("button", { name: "Close Reply #2" }));
  (document.activeElement as HTMLElement | null)?.blur?.();
  await settleVirtualizer();
  expect(list.querySelector(`[data-message-id="${mediaReply.id}"]`)).toBe(
    mediaNode,
  );

  fireEvent.click(screen.getByRole("button", { name: "Pause Reply #2" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Pause Nested audio reply" }),
  );
  (document.activeElement as HTMLElement | null)?.blur?.();
  await settleVirtualizer();

  expect(list.querySelector(`[data-message-id="${mediaReply.id}"]`)).toBeNull();
  expect(
    list.querySelector(`[data-message-id="${nestedMediaReply.id}"]`),
  ).toBeNull();
});

it("tracks focused replies reactively and keeps them mounted across scroll eviction until focus leaves", async () => {
  const root = makeMessage(1, "Thread root", 1);
  const replies = Array.from({ length: 500 }, (_, index) =>
    makeMessage(index + 2, `Reply #${index + 1}`, 10 + index),
  );
  const focusedReply = replies[1];
  const ordinaryReply = replies[2];
  if (!focusedReply || !ordinaryReply) {
    throw new Error("Expected fixture replies");
  }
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

  const region = screen.getByRole("region", { name: "Thread messages" });
  Object.defineProperty(region, "scrollHeight", {
    configurable: true,
    get: () => 30_000,
  });
  const list = container.querySelector("ol");
  if (!list) throw new Error("Expected virtualized list");

  act(() => {
    fireEvent.wheel(region);
    region.scrollTop = 60;
    fireEvent.scroll(region);
  });
  await settleVirtualizer();

  const focusedNode = list.querySelector<HTMLElement>(
    `[data-message-id="${focusedReply.id}"]`,
  );
  expect(focusedNode).not.toBeNull();

  act(() => {
    focusedNode?.focus();
  });
  expect(document.activeElement).toBe(focusedNode);

  act(() => {
    region.scrollTop = 15_000;
    fireEvent.scroll(region);
  });
  await settleVirtualizer();

  expect(
    list.querySelector(`[data-message-id="${ordinaryReply.id}"]`),
  ).toBeNull();
  expect(list.querySelector(`[data-message-id="${focusedReply.id}"]`)).toBe(
    focusedNode,
  );
  expect(document.activeElement).toBe(focusedNode);

  act(() => {
    focusedNode?.blur();
  });
  await settleVirtualizer();

  expect(
    list.querySelector(`[data-message-id="${focusedReply.id}"]`),
  ).toBeNull();
});

it("pins the disclosure item when targeting a non-first member of an off-screen top-level group", async () => {
  const root = makeMessage(1, "Thread root", 1);
  const replies = Array.from({ length: 500 }, (_, index) =>
    makeMessage(
      index + 2,
      `Reply #${index + 1}`,
      10 + index,
      undefined,
      [],
      index === 250 || index === 251 ? { audience: "agents" } : undefined,
    ),
  );
  const firstGrouped = replies[250];
  const secondGrouped = replies[251];
  const ordinaryNeighbor = replies[240];
  if (!firstGrouped || !secondGrouped || !ordinaryNeighbor) {
    throw new Error("Expected fixture replies");
  }
  const harness = createHarness(root, replies);

  const { container } = render(
    <ThreadPanel
      active
      session={harness.session}
      scope="scope"
      channelName="General"
      channelId="channel"
      messageId={secondGrouped.id}
      close={() => {}}
      onOpenLink={() => false}
    />,
  );
  await settleVirtualizer();

  const list = container.querySelector("ol");
  if (!list) throw new Error("Expected virtualized list");

  expect(
    list.querySelector(`[data-message-id="${ordinaryNeighbor.id}"]`),
  ).toBeNull();
  expect(
    list.querySelector(`[data-activity-group-id="${firstGrouped.id}"]`),
  ).not.toBeNull();
  expect(
    list.querySelector(`[data-message-id="${secondGrouped.id}"]`),
  ).not.toBeNull();
});
