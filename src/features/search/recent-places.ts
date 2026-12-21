import type { Entry } from "../drafts-sent/model";

/** Somewhere you were: a conversation, or one thread in it. */
export type RecentPlace = {
  channelId: string;
  /** A thread you wrote in, which opens at what you said. */
  threadRootId?: string;
  messageId?: string;
  /** What you last wrote there. */
  mine?: string;
  /** When you last wrote or opened it, in Unix seconds. */
  at: number;
};

/** Where you wrote or went, newest first: each thread you wrote in is its own
 * place, and a conversation is one more. Only your own actions count, so a
 * busy channel you never open stays out. */
export function recentPlaces(
  sent: readonly Entry[],
  visits: ReadonlyMap<string, number>,
): RecentPlace[] {
  const places = new Map<string, RecentPlace>();
  for (const entry of sent) {
    if (entry.createdAt === undefined) continue;
    const key = entry.threadRootId ?? entry.channelId;
    const kept = places.get(key);
    if (kept && kept.at >= entry.createdAt) continue;
    places.set(key, {
      channelId: entry.channelId,
      ...(entry.threadRootId ? { threadRootId: entry.threadRootId } : {}),
      messageId: entry.id,
      mine: entry.text,
      at: entry.createdAt,
    });
  }
  for (const [channelId, at] of visits) {
    const kept = places.get(channelId);
    if (!kept || kept.at < at)
      places.set(channelId, { ...kept, channelId, at });
  }
  return [...places.values()].sort((a, b) => b.at - a.at);
}
