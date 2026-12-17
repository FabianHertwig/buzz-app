import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { createAgentLibrary } from "../agents/library";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type { ThreadSnapshot } from "../relay/threads";

const noTyping: never[] = [];
const noProfiles = new Map();

/** jsdom has no layout observer and no scrolling; browser resize behavior is
 * covered in Playwright. Call once at the top of a test file. */
export function stubThreadLayout() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    cleanup();
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });
}

/** A message by one person in channel `c`. */
export function row(id: string, replyParentId?: string): ChannelMessage {
  return {
    id,
    replyParentId,
    channelId: "c",
    authorId: "a".repeat(64),
    content: id,
    createdAt: 1,
    mentions: [],
    attachments: [],
    reactions: [],
    participants: [],
    replyCount: 0,
  };
}

/** A session that serves one ready thread under `root`, and changes it. */
export function threadSession(
  replies: ChannelMessage[],
  agentActivity?: RelaySession["agentActivity"],
) {
  let snapshot: ThreadSnapshot = {
    root: row("root"),
    replies,
    status: "ready",
    error: undefined,
    canLoadMore: false,
    limited: false,
  };
  const listeners = new Set<() => void>();
  const view = {
    snapshot: () => snapshot,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    refresh: async () => {},
    loadMore: async () => {},
    dispose: () => {},
  };
  const session = {
    thread: () => view,
    profiles: {
      ensure: async () => {},
      subscribe: () => () => {},
      snapshot: () => noProfiles,
    },
    typing: { subscribe: () => () => {}, snapshot: () => noTyping },
    agentChoices: createAgentLibrary(undefined).queries,
    agentActivity,
    messages: { retry: () => {} },
    media: () => undefined,
    unread: {
      subscribe: () => () => {},
      snapshot: () => undefined,
      attention: () => ({ unread: false }),
      threadReadThrough: () => -1,
    },
  } as unknown as RelaySession;
  const publish = (next: Partial<ThreadSnapshot>) =>
    act(() => {
      snapshot = { ...snapshot, ...next };
      for (const fn of listeners) fn();
    });
  return {
    session,
    setRoot: (root: ChannelMessage | undefined) => publish({ root }),
    update: (replies: ChannelMessage[], patch: Partial<ThreadSnapshot> = {}) =>
      publish({ ...patch, replies }),
  };
}
