import { useCallback, useLayoutEffect, useState, type ReactNode } from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import {
  bindChannelMenu,
  type ChannelMenuRequest,
} from "../../features/channel-navigation/sidebar-rows-service";
import { channelAt } from "../../features/relay/list-index";
import { viewerMember } from "../../features/relay/membership";
import type { RelaySession } from "../../features/relay/session";
import type { RelayData } from "../../features/relay/service";
import {
  hasOpenMenu,
  hasOpenSuggestion,
  modalState,
} from "../../shared/design-system/overlayLayer";

type Section = { key: string; rows: readonly ChannelSummary[] };
type RowMenu = {
  channelId: string;
  sectionKey: string;
  anchor?: HTMLElement;
  triggerId?: string;
  request?: ChannelMenuRequest;
};

type Inventory = {
  session: RelaySession;
  relay: RelayData;
  sections: readonly Section[];
  reset: () => void;
};

function eligible({ session, relay }: Inventory, request: ChannelMenuRequest) {
  const current = relay.snapshot();
  if (
    !request.active() ||
    !request.trigger.isConnected ||
    current.session !== session ||
    current.status !== "ready" ||
    current.cached ||
    current.denied
  )
    return false;
  const list = session.channels.list();
  const row = channelAt(list.channels, request.channelId);
  return (
    list.status === "ready" &&
    row &&
    !row.cached &&
    !row.metadataCached &&
    !row.metadataPending &&
    !row.archived &&
    (row.channelType === "stream" ||
      row.channelType === "forum" ||
      row.channelType === "dm") &&
    (!row.readOnly || row.viewerRole === "guest") &&
    viewerMember(row, current.viewer)
  );
}

/** Sidebar-owned menu identity follows rendered placement, not a saved group id. */
export function useChannelRowMenu(
  sections: readonly Section[],
  actionsFor: (
    channel: ChannelSummary,
    sectionKey: string,
  ) => readonly ReactNode[],
  inventory?: Inventory,
) {
  const [rowMenu, setRowMenu] = useState<RowMenu>();
  const request = rowMenu?.request;
  useLayoutEffect(() => {
    if (!inventory) return;
    return bindChannelMenu(inventory.session, (next) => {
      if (
        !eligible(inventory, next) ||
        modalState(document) ||
        hasOpenMenu(document) ||
        hasOpenSuggestion(document)
      )
        return false;
      // Collapse, filtering and windowing change presentation, never placement.
      const section = inventory.sections.find(({ rows }) =>
        rows.some(({ id }) => id === next.channelId),
      );
      if (!section) return false;
      inventory.reset();
      setRowMenu({
        channelId: next.channelId,
        sectionKey: section.key,
        request: next,
      });
      return true;
    });
  }, [inventory]);
  useLayoutEffect(() => {
    if (!request) return;
    const check = () => {
      if (!request.trigger.isConnected || !request.active())
        setRowMenu((menu) => (menu?.request === request ? undefined : menu));
    };
    // A page can unmount its trigger without changing sidebar state.
    const observer = new MutationObserver(() => {
      if (!request.trigger.isConnected) check();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const unsubscribe = request.subscribe(check);
    check();
    return () => {
      unsubscribe();
      observer.disconnect();
    };
  }, [request]);
  const placements = request && inventory ? inventory.sections : sections;
  const channel =
    rowMenu &&
    placements
      .find((section) => section.key === rowMenu.sectionKey)
      ?.rows.find((channel) => channel.id === rowMenu.channelId);
  // Clear during render so children cannot commit a stale portal after a move.
  // Merely masking `open` leaves the old identity able to resurrect on return.
  if (rowMenu) {
    if (
      !channel ||
      (request
        ? !inventory || !eligible(inventory, request)
        : actionsFor(channel, rowMenu.sectionKey).length === 0)
    )
      setRowMenu(undefined);
  }
  const open = useCallback(
    (
      channel: ChannelSummary,
      sectionKey: string,
      anchor?: HTMLElement,
      triggerId?: string,
    ) => {
      setRowMenu({
        channelId: channel.id,
        sectionKey,
        ...(anchor ? { anchor } : {}),
        ...(triggerId ? { triggerId } : {}),
      });
    },
    [],
  );
  const close = useCallback(() => setRowMenu(undefined), []);
  return { rowMenu, channel, open, close };
}
