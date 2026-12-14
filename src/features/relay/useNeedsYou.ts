import { useCallback, useSyncExternalStore } from "react";
import { mutedNeedsYou, type NeedsYou, needsYou } from "./inbox";
import type { RelaySession } from "./session";

/** Observe only confirmed preferences; optimistic menu intents do not quiet unread. */
export function useConfirmedMute(session: RelaySession, channelId: string) {
  const get = useCallback(() => {
    const snapshot = session.sidebarPreferences.snapshot();
    return !snapshot.cached && !!snapshot.data?.muted.includes(channelId);
  }, [session, channelId]);
  return useSyncExternalStore(session.sidebarPreferences.subscribe, get, get);
}

/**
 * Whether a conversation needs you (see `needsYou`). Under mute, followed
 * threads and direct mentions still surface; muted DMs and Solo timelines stay
 * quiet. Every sidebar unread cue reads this: counts, dots, ordering and scroll
 * cues.
 */
export function useNeedsYou(
  session: RelaySession,
  channelId: string,
): NeedsYou {
  const muted = useConfirmedMute(session, channelId);
  const get = useCallback(() => {
    const inbox = session.unread.inbox();
    return muted ? mutedNeedsYou(inbox, channelId) : needsYou(inbox, channelId);
  }, [session, channelId, muted]);
  return useSyncExternalStore(session.unread.subscribeInbox, get, get);
}
