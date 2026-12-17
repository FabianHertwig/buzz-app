import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ThreadPanel } from "./ThreadPanel";
import type { MessageRowProps } from "./MessageRow";
import { createAgentLibrary } from "../agents/library";
import type { ChannelMessage, Profile } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type { ThreadSnapshot } from "../relay/threads";

// Live agent replies, each delivered in its own task, against a small layout
// model: rows stack in DOM order, each as tall as its text. A geometry read
// after the rows changed lays them out, as a forced layout does in the
// browser; the frame lays out what is still dirty at no counted cost.
vi.mock("./TypingIndicator", () => ({
  TypingIndicator: () => null,
  useLiveConversationAgents: () => [],
}));
vi.mock("./MessageRow", () => ({
  MessageRow: ({ row }: MessageRowProps) => (
    <article data-message-id={row.id}>{row.content}</article>
  ),
}));
vi.mock("./MessageComposer", () => ({ MessageComposer: () => null }));
// Rows here register no message list, so each test says what a selection key
// does to the scroller.
let selectMessage: ((event: { preventDefault(): void }) => void) | undefined;
vi.mock("./message-selection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./message-selection")>()),
  moveMessageSelection: (event: { preventDefault(): void }) =>
    selectMessage?.(event),
}));

afterEach(() => {
  selectMessage = undefined;
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of ["scrollTop", "scrollIntoView", "scrollTo"] as const)
    delete (HTMLElement.prototype as Partial<HTMLElement>)[key];
});

const root: ChannelMessage = {
  id: "a".repeat(64),
  channelId: "channel",
  authorId: "b".repeat(64),
  content: "root",
  createdAt: 1,
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
};
const agent = (index: number) => `f${index.toString(16).padStart(63, "0")}`;
const reply = (index: number, author = agent(index)): ChannelMessage => ({
  ...root,
  id: `d${index.toString(16).padStart(63, "0")}`,
  authorId: author,
  content: `agent reply ${index}`,
  createdAt: 1_000 + index,
  replyParentId: root.id,
  threadRootId: root.id,
});

function harness() {
  // Each scenario reads its own panel's geometry.
  cleanup();
  let viewport = 600;
  let laidOut = "";
  const counts = { reads: 0, forced: 0 };
  const offsets = new WeakMap<Element, number>();
  const scrollerOf = (element: Element) =>
    element.closest<HTMLElement>("[data-message-scroller]");
  const rows = (scroller: HTMLElement) => [
    ...scroller.querySelectorAll<HTMLElement>("[data-message-id]"),
  ];
  const signature = (scroller: HTMLElement) =>
    `${viewport}|${rows(scroller)
      .map((row) => `${row.dataset.messageId}:${row.textContent?.length}`)
      .join(",")}`;
  const lay = (scroller: HTMLElement) => {
    const boxes = new Map<HTMLElement, { top: number; height: number }>();
    let top = 0;
    for (const row of rows(scroller)) {
      const height = 100 + (row.textContent?.length ?? 0);
      boxes.set(row, { top, height });
      top += height;
    }
    return { boxes, content: top + 200 };
  };
  const read = (scroller: HTMLElement) => {
    counts.reads++;
    const next = signature(scroller);
    if (next !== laidOut) {
      counts.forced++;
      laidOut = next;
    }
    return lay(scroller);
  };
  const box = (element: HTMLElement) => {
    const scroller = scrollerOf(element);
    if (!scroller) return new DOMRect(0, 0, 500, 600);
    const { boxes } = read(scroller);
    if (element === scroller) return new DOMRect(0, 0, 500, viewport);
    const top = offsets.get(scroller) ?? 0;
    const inside = [...boxes].filter(([row]) => element.contains(row));
    const first = inside[0]?.[1];
    const last = inside.at(-1)?.[1];
    return first && last
      ? new DOMRect(0, first.top - top, 500, last.top + last.height - first.top)
      : new DOMRect(0, 0, 0, 0);
  };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return box(this);
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      if (!this.matches("[data-message-scroller]")) return box(this).height;
      read(this);
      return viewport;
    },
  );
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.matches("[data-message-scroller]")
        ? read(this).content
        : box(this).height;
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.matches("[data-message-scroller]")) return 0;
      read(this);
      return offsets.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      if (!this.matches("[data-message-scroller]")) return;
      const { content } = read(this);
      offsets.set(this, Math.max(0, Math.min(value, content - viewport)));
    },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollTo = vi.fn();
  const resizeObservers = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe() {
        resizeObservers.add(this.callback);
      }
      disconnect() {
        resizeObservers.delete(this.callback);
      }
    },
  );
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.spyOn(document, "hasFocus").mockReturnValue(false);

  const snapshot: { -readonly [K in keyof ThreadSnapshot]: ThreadSnapshot[K] } =
    {
      status: "ready",
      root,
      replies: [],
      error: undefined,
      canLoadMore: false,
      limited: false,
    };
  let published: ThreadSnapshot = { ...snapshot };
  const threadListeners = new Set<() => void>();
  const view = {
    snapshot: () => published,
    subscribe(listener: () => void) {
      threadListeners.add(listener);
      return () => threadListeners.delete(listener);
    },
    refresh: vi.fn(async () => {}),
    loadMore: vi.fn(async () => {}),
    retarget: vi.fn(async () => "selected" as const),
    dispose: vi.fn(),
  };
  // Profiles and activity publish for every agent; equal content keeps its
  // objects, as the profile directory and activity reads do.
  let profiles: ReadonlyMap<string, Profile> = new Map();
  const profileListeners = new Set<() => void>();
  const activityListeners = new Set<() => void>();
  const session = {
    viewer: "c".repeat(64),
    thread: vi.fn(() => view),
    profiles: {
      ensure: vi.fn(async () => {}),
      snapshot: () => profiles,
      subscribe(listener: () => void) {
        profileListeners.add(listener);
        return () => profileListeners.delete(listener);
      },
      generation: () => 0,
    },
    agentActivity: {
      snapshot: () => undefined,
      subscribe(listener: () => void) {
        activityListeners.add(listener);
        return () => activityListeners.delete(listener);
      },
    },
    agentChoices: createAgentLibrary(undefined).queries,
    messages: { retry: vi.fn() },
    media: () => undefined,
    unread: {
      sync: () => ({ capability: "unsupported" }),
      snapshot: () => undefined,
      subscribe: () => () => {},
      attention: () => ({ unread: false }),
      threadReadThrough: () => -1,
    },
  } as unknown as RelaySession;
  const props = {
    active: true,
    session,
    scope: "scope",
    channelName: "General",
    channelId: "channel",
    messageId: root.id,
    close: vi.fn(),
    onOpenLink: () => false,
  };
  const publish = () => {
    published = { ...snapshot };
    for (const listener of threadListeners) listener();
  };
  const { container, rerender } = render(<ThreadPanel {...props} />);
  const scroller = container.querySelector(
    "[data-message-scroller]",
  ) as HTMLElement;
  /** The browser's own frame: callbacks, layout, then resize observers when
   * a size changed since the last frame. */
  let framed = "";
  const frame = async () => {
    act(() => {
      const due = [...frames.values()];
      frames.clear();
      for (const callback of due) callback(performance.now());
      laidOut = signature(scroller);
      if (laidOut !== framed)
        for (const callback of resizeObservers) callback();
    });
    laidOut = framed = signature(scroller);
    // The frame's callbacks end their own task.
    await Promise.resolve();
  };
  return {
    snapshot,
    view,
    scroller,
    counts,
    frame,
    /** One delivery: its commit and then the rest of its task's microtasks. */
    async task(change: () => void) {
      act(() => {
        change();
        publish();
      });
      await Promise.resolve();
    },
    /** Profile and activity updates from these agents. */
    agentUpdates(agents: Iterable<number>) {
      for (const index of agents) {
        const id = agent(index);
        const next = new Map(profiles);
        next.set(id, profiles.get(id) ?? { name: `Agent ${index}` });
        profiles = next;
        for (const listener of profileListeners) listener();
        for (const listener of activityListeners) listener();
      }
    },
    /** Selects or covers this tab, as the workspace does. */
    show(active: boolean) {
      container.toggleAttribute("data-covered", !active);
      rerender(<ThreadPanel {...props} active={active} />);
    },
    resize(height: number) {
      viewport = height;
    },
    scroll(top: number) {
      scroller.scrollTop = top;
      fireEvent.scroll(scroller);
    },
    get top() {
      return offsets.get(scroller) ?? 0;
    },
    get bottom() {
      return Math.max(0, lay(scroller).content - viewport);
    },
    /** The first row shown, and how far its top sits below the viewport's. */
    firstShown() {
      const top = offsets.get(scroller) ?? 0;
      for (const [row, place] of lay(scroller).boxes)
        if (place.top + place.height > top)
          return [row.dataset.messageId, place.top - top] as const;
      return undefined;
    },
  };
}

const initial = Array.from({ length: 12 }, (_, index) =>
  reply(index, root.authorId),
);
async function openAtBottom(h: ReturnType<typeof harness>) {
  h.snapshot.replies = initial;
  await h.task(() => {});
  await h.frame();
}

it.each([10, 100, 300])(
  "keeps a following reader at the end with at most one forced layout a frame while %i agents reply, and none for their profile and activity updates",
  async (agents) => {
    const h = harness();
    await openAtBottom(h);
    expect(h.top).toBeGreaterThan(0);
    expect(h.top).toBe(h.bottom);
    const start = { ...h.counts };

    // One second of 60 frames. Each agent replies once and updates its
    // profile and activity, every delivery in a task of its own.
    let posted = 0;
    for (let frame = 0; frame < 60; frame++) {
      const due = Math.round(((frame + 1) * agents) / 60) - posted;
      for (let index = 0; index < due; index++, posted++) {
        await h.task(() => h.agentUpdates([posted]));
        await h.task(() => {
          h.snapshot.replies = [...h.snapshot.replies, reply(posted)];
        });
      }
      await h.frame();
    }
    expect(posted).toBe(agents);
    expect(h.top).toBe(h.bottom);
    // The budget is layout work, at most one forced layout a frame with
    // replies; positioning that forces less passes too.
    const forced = h.counts.forced - start.forced;
    expect(forced).toBeLessThanOrEqual(Math.min(60, agents));

    // Updates that change no row read and lay out nothing.
    const quiet = { ...h.counts };
    for (let frame = 0; frame < 60; frame++) {
      await h.task(() =>
        h.agentUpdates(Array.from({ length: agents }, (_, index) => index)),
      );
      await h.frame();
    }
    expect(h.counts).toEqual(quiet);
  },
  // jsdom renders every reply row on each commit: 300 replies take seconds.
  30_000,
);

type Step = { change: () => void };
async function play(
  setup: (h: ReturnType<typeof harness>) => Promise<void>,
  steps: (h: ReturnType<typeof harness>) => Step[],
  framePerCommit: boolean,
) {
  const h = harness();
  await setup(h);
  const before = h.firstShown();
  for (const step of steps(h)) {
    await h.task(step.change);
    if (framePerCommit) await h.frame();
  }
  await h.frame();
  return { h, before, top: h.top, first: h.firstShown() };
}

it.each([true, false])(
  "keeps the same place for a following reader, a held reader, an older page and a resize when commits share a frame (one frame per commit: %s)",
  async (framePerCommit) => {
    const append =
      (h: ReturnType<typeof harness>, index: number) => (): void => {
        h.snapshot.replies = [...h.snapshot.replies, reply(index)];
      };

    // A following reader stays at the end.
    const follow = await play(
      openAtBottom,
      (h) =>
        [20, 21, 22, 23, 24].map((index) => ({ change: append(h, index) })),
      framePerCommit,
    );
    expect(follow.top).toBe(follow.h.bottom);

    // A held reader keeps its first shown row in place while a row above it
    // grows and replies arrive below.
    const held = await play(
      async (h) => {
        await openAtBottom(h);
        fireEvent.wheel(h.scroller, { deltaY: -1 });
        h.scroll(700);
        await h.frame();
      },
      (h) => [
        { change: append(h, 20) },
        {
          change: () => {
            h.snapshot.replies = h.snapshot.replies.map((row, index) =>
              index === 1 ? { ...row, content: `${row.content} grew` } : row,
            );
          },
        },
        { change: append(h, 21) },
        { change: append(h, 22) },
      ],
      framePerCommit,
    );
    expect(held.first).toEqual(held.before);
    expect(held.top).toBe(700 + " grew".length);

    // An older page keeps the row the reader asked from, while replies
    // arrive in the same frame.
    const older = await play(
      async (h) => {
        h.snapshot.direction = "older";
        h.snapshot.canLoadMore = true;
        await openAtBottom(h);
        fireEvent.wheel(h.scroller, { deltaY: -1 });
        h.scroll(150);
        await h.frame();
        expect(h.view.loadMore).toHaveBeenCalledOnce();
      },
      (h) => [
        {
          change: () => {
            h.snapshot.status = "loading";
          },
        },
        {
          change: () => {
            h.snapshot.status = "ready";
            h.snapshot.canLoadMore = false;
            h.snapshot.replies = [
              ...[100, 101, 102].map((index) => ({
                ...reply(index, root.authorId),
                createdAt: 10 + index,
              })),
              ...h.snapshot.replies,
            ];
          },
        },
        { change: append(h, 20) },
        { change: append(h, 21) },
      ],
      framePerCommit,
    );
    expect(older.first).toEqual(older.before);
    expect(older.top).toBeGreaterThan(150);

    // A shorter viewport keeps a held reader's row; a following reader
    // stays at the end.
    const resized = await play(
      async (h) => {
        await openAtBottom(h);
        fireEvent.wheel(h.scroller, { deltaY: -1 });
        h.scroll(700);
        await h.frame();
      },
      (h) => [
        { change: append(h, 20) },
        {
          change: () => {
            h.resize(400);
            append(h, 21)();
          },
        },
        { change: append(h, 22) },
      ],
      framePerCommit,
    );
    expect(resized.first).toEqual(resized.before);
    const resizedFollow = await play(
      openAtBottom,
      (h) => [
        { change: append(h, 20) },
        {
          change: () => {
            h.resize(400);
            append(h, 21)();
          },
        },
        { change: append(h, 22) },
      ],
      framePerCommit,
    );
    expect(resizedFollow.top).toBe(resizedFollow.h.bottom);
  },
);

it("returns a held reader to its place when its tab is covered before a waiting reply's frame", async () => {
  const h = harness();
  await openAtBottom(h);
  fireEvent.wheel(h.scroller, { deltaY: -1 });
  h.scroll(700);
  await h.frame();
  const before = h.firstShown();

  // A live reply waits for the frame, and the tab is covered before it runs.
  await h.task(() => {
    h.snapshot.replies = [...h.snapshot.replies, reply(20)];
  });
  await h.task(() => h.show(false));
  await h.frame();

  // WebKit drops the covered reader's scroll offset.
  h.scroller.scrollTop = 0;
  await h.task(() => h.show(true));
  await h.frame();
  expect(h.firstShown()).toEqual(before);
});

it("keeps a keyboard selection that moves the reader before a waiting reply's frame", async () => {
  const h = harness();
  await openAtBottom(h);
  await h.task(() => {
    h.snapshot.replies = [...h.snapshot.replies, reply(20)];
  });
  // Selection scrolls to an earlier message and takes the key.
  selectMessage = (event) => {
    h.scroller.scrollTop = 500;
    event.preventDefault();
  };
  fireEvent.keyDown(h.scroller, { key: "ArrowUp" });
  fireEvent.scroll(h.scroller);
  const selected = h.firstShown();
  await h.frame();
  expect(h.firstShown()).toEqual(selected);
});
