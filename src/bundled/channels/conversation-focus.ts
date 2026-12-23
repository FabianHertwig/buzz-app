// What the Channels plugin tells other plugins about the conversation the
// owner is looking at. Navigation's entry names only the main view; a chat or
// thread open in a side tab is local to the Channels page, so the page
// publishes it here while its visit is live.
import type { NavigationScope } from "../../features/navigation/targets";

/** The conversation in view: the main one, or the side tab being used. */
export type FocusedConversation = Readonly<{
  scope: NavigationScope;
  channelId: string;
  /** The thread's root, when the tab in view is a thread. */
  threadId?: string;
  /** Where it shows: the main view or a side tab. */
  pane: "main" | "side";
}>;

/** Preview: expect it to change. */
export type ConversationFocus = Readonly<{
  /** Undefined while no Channels conversation is on screen. */
  snapshot(): FocusedConversation | undefined;
  /** Calls `listener` after the snapshot changes. */
  subscribe(listener: () => void): () => void;
  /** Opens `channelId` in a side tab beside the conversation in view, or
   * selects its tab, and reports it as in view. False when the Channels page
   * is not showing a conversation in `scope`'s community. */
  openInSide(
    target: Readonly<{ scope: NavigationScope; channelId: string }>,
  ): boolean;
}>;

/** What a live Channels visit publishes. */
export type FocusSource = Readonly<{
  focus(): FocusedConversation | undefined;
  openInSide(channelId: string): boolean;
}>;

const sameScope = (a: NavigationScope, b: NavigationScope) =>
  a.viewer === b.viewer && a.communityOrigin === b.communityOrigin;

const same = (
  a: FocusedConversation | undefined,
  b: FocusedConversation | undefined,
) =>
  a === b ||
  (!!a &&
    !!b &&
    a.channelId === b.channelId &&
    a.threadId === b.threadId &&
    a.pane === b.pane &&
    sameScope(a.scope, b.scope));

export function createConversationFocus() {
  let source: FocusSource | undefined;
  let shown: FocusedConversation | undefined;
  const listeners = new Set<() => void>();
  const refresh = () => {
    const next = source?.focus();
    if (same(shown, next)) return;
    shown = next;
    for (const listener of [...listeners]) listener();
  };
  const service: ConversationFocus = Object.freeze({
    snapshot: () => shown,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    openInSide({ scope, channelId }) {
      return source && shown && sameScope(shown.scope, scope)
        ? source.openInSide(channelId)
        : false;
    },
  });
  /** A later source replaces an earlier one; retiring one that was replaced
   * changes nothing. */
  const publish = (next: FocusSource) => {
    source = next;
    refresh();
    return {
      /** Read `focus()` again, after the page's state changed. */
      changed: () => {
        if (source === next) refresh();
      },
      retire: () => {
        if (source !== next) return;
        source = undefined;
        refresh();
      },
    };
  };
  return { service, publish };
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    conversationFocus: ConversationFocus;
  }
}
