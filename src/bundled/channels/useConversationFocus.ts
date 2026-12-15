import { useLayoutEffect, useRef } from "react";
import type { Navigation } from "../../features/navigation/controller";
import type { PageNavigation } from "../../features/navigation/service";
import {
  coversWorkspace,
  type NavigationScope,
} from "../../features/navigation/targets";
import type { FocusSource, FocusedConversation } from "./conversation-focus";
import { type ConversationTab, rootOfTab, tabPane } from "./useChannelTabState";

type Tabs = Readonly<{
  tabs: readonly ConversationTab[];
  selected: string;
  mainSelected?: string | undefined;
  paneOpen: boolean;
  setTabs(change: (tabs: ConversationTab[]) => ConversationTab[]): void;
  select(id: string): void;
  selectMain(id: string | undefined): void;
}>;

/** A page that hosts tabs but is no conversation itself, such as Activity: the
 * tab in view is a side tab however focus sits, such as on the row that opened
 * it, or a conversation moved into the main pane. `available` says whether
 * the viewer can read a tab's conversation. */
export type PageFocus = Readonly<{
  available(tab: ConversationTab): boolean;
}>;

export type FocusPublisher = (source: FocusSource) => {
  changed(): void;
  retire(): void;
};

const inView = (
  scope: NavigationScope,
  tab: ConversationTab,
  pane: "main" | "side",
): FocusedConversation => ({
  scope,
  channelId: tab.channelId,
  ...(tab.kind === "thread" ? { threadId: tab.rootId ?? rootOfTab(tab) } : {}),
  pane,
});

/** The conversation in view: the side tab when the owner last worked in the
 * side pane and it shows a conversation or thread, else the main one. */
export function focusedConversation(
  scope: NavigationScope,
  currentId: string | undefined,
  tabs: Tabs,
  pane: "main" | "side",
): FocusedConversation | undefined {
  const side = tabs.tabs.find(
    (tab) => tab.id === tabs.selected && tabPane(tab) === "side",
  );
  if (pane === "side" && tabs.paneOpen && side)
    return inView(scope, side, "side");
  const main = tabs.tabs.find(
    (tab) => tab.id === tabs.mainSelected && tabPane(tab) === "main",
  );
  if (main) return inView(scope, main, "main");
  return currentId ? { scope, channelId: currentId, pane: "main" } : undefined;
}

/** The page's conversation in view: its selected side tab, or a conversation
 * moved to the main pane when the owner last worked there. The page's own
 * content is never one. */
export function focusedPageConversation(
  scope: NavigationScope,
  tabs: Tabs,
  pane: "main" | "side",
  available: PageFocus["available"],
): FocusedConversation | undefined {
  const side = tabs.tabs.find(
    (tab) => tab.id === tabs.selected && tabPane(tab) === "side",
  );
  const main = tabs.tabs.find(
    (tab) => tab.id === tabs.mainSelected && tabPane(tab) === "main",
  );
  const shown =
    main && (pane === "main" || !(tabs.paneOpen && side))
      ? inView(scope, main, "main")
      : tabs.paneOpen && side
        ? inView(scope, side, "side")
        : undefined;
  const tab = shown && (shown.pane === "main" ? main : side);
  return shown && tab && available(tab) ? shown : undefined;
}

/** Publishes this visit's conversation in view while it is live. A Channels
 * page names its main conversation in `currentId`; a `page` has none, and
 * can't open a chat beside it. */
export function useConversationFocus(
  publish: FocusPublisher | undefined,
  navigation: PageNavigation | undefined,
  navigator: Navigation,
  scope: NavigationScope | undefined,
  currentId: string | undefined,
  tabs: Tabs,
  page?: PageFocus,
) {
  const latest = useRef({ navigation, scope, currentId, tabs, page });
  latest.current = { navigation, scope, currentId, tabs, page };
  const pane = useRef<"main" | "side">("main");
  const handle = useRef<ReturnType<FocusPublisher>>(undefined);
  useLayoutEffect(() => {
    if (!publish) return;
    const source: FocusSource = {
      // A retained page whose visit ended, or that Settings or a join
      // dialog covers, is not in view.
      focus: () => {
        const { navigation, scope, currentId, tabs, page } = latest.current;
        // Only a page told when its visit ends can know it is in view.
        return scope &&
          !(page && !navigation) &&
          !navigation?.signal.aborted &&
          !coversWorkspace(navigator.snapshot().entry.target)
          ? page
            ? focusedPageConversation(scope, tabs, pane.current, page.available)
            : focusedConversation(scope, currentId, tabs, pane.current)
          : undefined;
      },
      openInSide: (channelId) => {
        if (latest.current.page || !source.focus()) return false;
        const { currentId, tabs } = latest.current;
        if (channelId === currentId) {
          pane.current = "main";
          // A thread moved to main covers the conversation; show it instead.
          if (tabs.mainSelected) tabs.selectMain(undefined);
          else handle.current?.changed();
        } else {
          const id = `conversation:${channelId}`;
          tabs.setTabs((open) =>
            open.some((tab) => tab.id === id)
              ? open
              : [...open, { id, kind: "conversation", channelId }],
          );
          tabs.select(id);
          // Announced once the new tab renders, never with the old selection.
          pane.current = "side";
        }
        return true;
      },
    };
    const published = publish(source);
    handle.current = published;
    // The pane the owner works in: the one that last took focus.
    const moved = (event: FocusEvent) => {
      const workspace =
        event.target instanceof Element
          ? event.target.closest(
              "[data-panel-workspace], [data-main-workspace], [data-solo-focus-pane]",
            )
          : null;
      if (!workspace) return;
      pane.current = workspace.hasAttribute("data-panel-workspace")
        ? "side"
        : "main";
      published.changed();
    };
    document.addEventListener("focusin", moved);
    const stopCover = navigator.subscribe(published.changed);
    return () => {
      document.removeEventListener("focusin", moved);
      stopCover();
      if (handle.current === published) handle.current = undefined;
      published.retire();
    };
  }, [publish, navigator]);
  // Leaving the visit takes it out of view, even with nothing to re-render.
  const signal = navigation?.signal;
  useLayoutEffect(() => {
    const changed = () => handle.current?.changed();
    signal?.addEventListener("abort", changed);
    return () => signal?.removeEventListener("abort", changed);
  }, [signal]);
  // Tab, selection and visit changes re-read the focus after they render.
  useLayoutEffect(() => handle.current?.changed());
}
