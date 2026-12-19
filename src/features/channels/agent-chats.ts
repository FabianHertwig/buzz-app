import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { readView, subscribeView, writeView } from "../../shared/view-state";

/*
 * Chats in an agent DM: a DM of only the viewer and agents shows no feed.
 * Each top-level message the viewer starts is a chat, read as a thread.
 *
 * PROTOTYPE, DISPLAY ONLY. Agents answer a DM at its top level today, never
 * in a thread. So an agent's top-level post joins the chat its signed
 * `buzz:request` names, directly or through a message already in that chat.
 * Nothing is threaded on the relay: an agent that names no request lands in
 * Other messages. The real fix is the harness threading DM answers.
 */

/** What this device remembers about an agent DM's chats. */
export type AgentChatMemory = Readonly<{
  /** Roots started from the new chat view, before any answer arrives. */
  started: readonly string[];
  /** Replies the viewer sent inside a chat, to that chat's root, so an
   * agent answering one of them joins the chat. */
  links: Readonly<Record<string, string>>;
  /** Newest answer time read in each chat (by root), and in "other". */
  seen: Readonly<Record<string, number>>;
  /** Answers at or before this (Unix seconds) count as read: the first
   * time this device grouped the DM. */
  baseline?: number | undefined;
}>;

export const OTHER_MESSAGES = "other";
const EMPTY: AgentChatMemory = Object.freeze({
  started: [],
  links: {},
  seen: {},
});
const KEEP = 500;
const memoryKey = (channelId: string) => `agent-chats:${channelId}`;

export function readAgentChatMemory(
  scope: string,
  channelId: string,
): AgentChatMemory {
  return readView<AgentChatMemory>(scope, memoryKey(channelId), EMPTY);
}

function updateMemory(
  scope: string,
  channelId: string,
  change: (memory: AgentChatMemory) => AgentChatMemory,
) {
  const memory = readAgentChatMemory(scope, channelId);
  const next = change(memory);
  if (next !== memory) writeView(scope, memoryKey(channelId), next);
}

/** Remember a root sent from the new chat view as a chat. */
export function rememberChatStart(
  scope: string,
  channelId: string,
  rootId: string,
) {
  updateMemory(scope, channelId, (memory) =>
    memory.started.includes(rootId)
      ? memory
      : { ...memory, started: [...memory.started, rootId].slice(-KEEP) },
  );
}

/** Remember the viewer's reply inside a chat, by its chat's root. */
export function rememberChatReply(
  scope: string,
  channelId: string,
  replyId: string,
  rootId: string,
) {
  updateMemory(scope, channelId, (memory) => {
    if (memory.links[replyId] === rootId) return memory;
    const links = Object.entries({ ...memory.links, [replyId]: rootId });
    return { ...memory, links: Object.fromEntries(links.slice(-KEEP)) };
  });
}

/** Mark a chat (or Other messages) read through `at`, Unix seconds. */
export function markChatSeen(
  scope: string,
  channelId: string,
  key: string,
  at: number,
) {
  updateMemory(scope, channelId, (memory) =>
    (memory.seen[key] ?? 0) >= at
      ? memory
      : { ...memory, seen: { ...memory.seen, [key]: at } },
  );
}

function setBaseline(scope: string, channelId: string, at: number) {
  updateMemory(scope, channelId, (memory) =>
    memory.baseline !== undefined ? memory : { ...memory, baseline: at },
  );
}

export type AgentChat = Readonly<{
  root: ChannelMessage;
  /** Agent top-level posts grouped into this chat, oldest first. */
  answers: readonly ChannelMessage[];
  /** Newest root or answer, Unix seconds. */
  lastActiveAt: number;
  /** An answer from someone else is newer than this chat was read. */
  unread: boolean;
}>;

export type AgentChats = Readonly<{
  /** Newest first. */
  chats: readonly AgentChat[];
  /** Top-level messages that aren't chats, oldest first. */
  other: readonly ChannelMessage[];
  otherUnread: boolean;
}>;

/** The one grouping every surface reads: the chat view, the nav's rows and
 * their unread state and order, and Other messages. A top-level message is a
 * chat when it has thread replies, was started from the new chat view, or
 * has posts grouped into it. Everything else is Other messages. */
export function groupAgentChats(
  rows: readonly ChannelMessage[],
  memory: AgentChatMemory,
  viewer: string | undefined,
): AgentChats {
  // Oldest first, so a chain's earlier links are known before later ones.
  const top = rows
    .filter((row) => !row.threadRootId && !row.membership)
    .sort((a, b) => a.createdAt - b.createdAt);
  const groupOf = new Map<string, string>(Object.entries(memory.links));
  const present = new Set(top.map((row) => row.id));
  for (const row of top) {
    const named = row.request && groupOf.get(row.request);
    groupOf.set(row.id, named || row.id);
  }
  const answers = new Map<string, ChannelMessage[]>();
  const loose: ChannelMessage[] = [];
  for (const row of top) {
    const group = groupOf.get(row.id) ?? row.id;
    if (group === row.id) continue;
    // A chain whose root isn't loaded has no chat to show it in.
    if (!present.has(group)) {
      loose.push(row);
      continue;
    }
    const list = answers.get(group);
    if (list) list.push(row);
    else answers.set(group, [row]);
  }
  const started = new Set(memory.started);
  const baseline = memory.baseline ?? Number.POSITIVE_INFINITY;
  const newer = (row: ChannelMessage, key: string) =>
    row.authorId !== viewer &&
    row.createdAt > Math.max(baseline, memory.seen[key] ?? 0);
  const chats: AgentChat[] = [];
  const other: ChannelMessage[] = [...loose];
  for (const row of top) {
    if (groupOf.get(row.id) !== row.id) continue;
    const grouped = answers.get(row.id) ?? [];
    if (!(row.replyCount > 0 || started.has(row.id) || grouped.length)) {
      other.push(row);
      continue;
    }
    chats.push({
      root: row,
      answers: grouped,
      lastActiveAt: Math.max(
        row.createdAt,
        ...grouped.map((answer) => answer.createdAt),
      ),
      unread: grouped.some((answer) => newer(answer, row.id)),
    });
  }
  chats.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  other.sort((a, b) => a.createdAt - b.createdAt);
  return {
    chats,
    other,
    otherUnread: other.some((row) => newer(row, OTHER_MESSAGES)),
  };
}

const NO_ROWS: readonly ChannelMessage[] = Object.freeze([]);
const noSubscribe = () => () => {};

/** The live grouping of one agent DM, from its loaded top-level window and
 * this device's memory. Loads the window when enabled. */
export function useAgentChats(
  session: RelaySession,
  channelId: string,
  enabled: boolean,
): AgentChats {
  const rows = useAgentWindow(session, channelId, enabled);
  const scope = session.scope;
  const key = memoryKey(channelId);
  const subscribe = useCallback(
    (listener: () => void) =>
      enabled ? subscribeView(scope, listener, key) : noSubscribe(),
    [enabled, scope, key],
  );
  const raw = useCallback(
    () =>
      enabled ? JSON.stringify(readAgentChatMemory(scope, channelId)) : "",
    [enabled, scope, channelId],
  );
  const serialized = useSyncExternalStore(subscribe, raw, raw);
  const memory = useMemo<AgentChatMemory>(
    () => (serialized ? JSON.parse(serialized) : EMPTY),
    [serialized],
  );
  // The first grouping on this device reads everything already there as read.
  const based = useRef(false);
  if (
    enabled &&
    !based.current &&
    memory.baseline === undefined &&
    rows.length
  ) {
    based.current = true;
    queueMicrotask(() =>
      setBaseline(scope, channelId, Math.floor(Date.now() / 1000)),
    );
  }
  return useMemo(
    () => groupAgentChats(rows, memory, session.viewer),
    [rows, memory, session.viewer],
  );
}

function useAgentWindow(
  session: RelaySession,
  channelId: string,
  enabled: boolean,
) {
  const channels = session.channels;
  useEffect(
    () => (enabled ? channels.ensure(channelId) : undefined),
    [channels, channelId, enabled],
  );
  const subscribe = useCallback(
    (listener: () => void) =>
      enabled ? channels.subscribeWindow(channelId, listener) : noSubscribe(),
    [channels, channelId, enabled],
  );
  const read = useCallback(
    () => (enabled ? channels.window(channelId).rows : NO_ROWS),
    [channels, channelId, enabled],
  );
  return useSyncExternalStore(subscribe, read, read);
}
