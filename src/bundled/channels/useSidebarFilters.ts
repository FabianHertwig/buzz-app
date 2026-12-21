import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { DEFAULT_ACTIVE_WINDOW_SECONDS } from "../../features/relay/sidebar-preferences";
import {
  type MentionActivityItem,
  rowUnread,
  type ThreadActivityItem,
  type UnreadCapability,
} from "../../features/relay/unread";
import type { sidebarSections } from "./sidebar-sections";

export type { SidebarFilterMode as SidebarFilter } from "../../features/relay/sidebar-preferences";
import type { SidebarFilterMode as SidebarFilter } from "../../features/relay/sidebar-preferences";
export const SIDEBAR_ACTIVE_WINDOW = DEFAULT_ACTIVE_WINDOW_SECONDS * 1000;

/**
 * Filter only the existing section roster to rows with unreads, or to rows
 * active within each card's window. The current destination and conversations
 * that need you (`keep`) always stay.
 */
export function useSidebarFilters<
  Section extends ReturnType<typeof sidebarSections>[number],
>(
  sections: readonly Section[],
  filters: Readonly<Record<string, SidebarFilter>>,
  current: string | undefined,
  keep: ReadonlySet<string>,
  unread: UnreadCapability,
  muted: readonly string[] | undefined,
  windows: Readonly<Record<string, number>> = {},
  activityReady = true,
) {
  const targets = JSON.stringify(
    sections.flatMap((section) =>
      filters[section.key] === "unreads"
        ? section.rows.map((row) => [
            row.id,
            row.channelType === "dm",
            !!muted?.includes(row.id),
          ])
        : [],
    ),
  );
  const unreadIds = useShownUnreads(unread, targets);
  const [clock, tick] = useState(0);
  const now = Date.now();
  let nextExpiry = Infinity;
  // Unknown activity is not inactivity. Keep those rows during loading or a
  // failed read; a successful read can establish that a channel has no activity.
  const visible = sections.map((section) => {
    const mode = filters[section.key];
    const active = mode === "active";
    const activeWindow =
      (windows[section.key] ?? DEFAULT_ACTIVE_WINDOW_SECONDS) * 1000;
    const rows = section.rows.filter((channel) => {
      if (active && channel.lastActivityAt !== undefined) {
        const expiry = channel.lastActivityAt * 1000 + activeWindow;
        if (expiry > now) nextExpiry = Math.min(nextExpiry, expiry);
      }
      if (mode !== "active" && mode !== "unreads") return true;
      return (
        channel.id === current ||
        keep.has(channel.id) ||
        (mode === "unreads"
          ? unreadIds.has(channel.id)
          : channel.lastActivityAt === undefined
            ? !channel.activityKnown && !activityReady
            : channel.lastActivityAt * 1000 + activeWindow > now)
      );
    });
    const shown = new Set(rows.map(({ id }) => id));
    return {
      ...section,
      allRows: section.rows,
      rows,
      hiddenRows: section.rows.filter(({ id }) => !shown.has(id)),
    };
  });
  // One owned deadline keeps an idle sidebar correct when activity ages out.
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(
      () => tick(clock + 1),
      Math.min(Math.max(0, nextExpiry - Date.now()), 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [nextExpiry, clock]);
  return visible;
}

/** Channels among `targets` (a JSON array of `[id, dm, muted]`) whose rows
 * show unread, as their badges do: a muted channel's ordinary traffic doesn't
 * count. Reading a conversation takes it out once you leave it. */
function useShownUnreads(unread: UnreadCapability, targets: string) {
  const channels = useMemo(
    () => JSON.parse(targets) as [string, boolean, boolean][],
    [targets],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = channels.map(([channelId]) =>
        unread.subscribe({ kind: "channel", channelId }, listener),
      );
      return () => {
        for (const stop of stops) stop();
      };
    },
    [channels, unread],
  );
  const snapshot = useCallback(
    () =>
      JSON.stringify(
        channels
          .filter(([channelId, dm, muted]) =>
            rowUnread(
              unread.snapshot({ kind: "channel", channelId }),
              dm,
              muted,
            ),
          )
          .map(([channelId]) => channelId),
      ),
    [channels, unread],
  );
  const ids = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => new Set<string>(JSON.parse(ids)), [ids]);
}

/** Whether a channel has unread messages, a manual mark or unread threads.
 * `shown` asks what its row shows instead, which opening the channel quiets. */
export function channelHasUnread(
  unread: UnreadCapability,
  channelId: string,
  shown = false,
) {
  const state = unread.snapshot({ kind: "channel", channelId });
  if (state.manual !== "none") return true;
  if (shown && state.row) return state.row.observedCount > 0;
  return (
    (state.observedCount ?? 0) > 0 ||
    (unread.activity(channelId).items?.length ?? 0) > 0
  );
}

/** Channels among `ids` (a JSON id array) with unread messages or threads, or
 * with `markedOnly`, just those marked unread by hand.
 * `shown` asks what their rows show instead, while search still leads with
 * every unread conversation. */
export function useUnreadChannelIds(
  unread: UnreadCapability,
  ids: string,
  shown = false,
  /** Only conversations marked unread by hand. */
  markedOnly = false,
) {
  const targets = useMemo(
    () =>
      (JSON.parse(ids) as string[]).map((channelId) => ({
        kind: "channel" as const,
        channelId,
      })),
    [ids],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = targets.flatMap((target) => [
        unread.subscribe(target, listener),
        unread.subscribeActivity(target.channelId, listener),
      ]);
      return () => {
        for (const stop of stops) stop();
      };
    },
    [targets, unread],
  );
  const snapshot = useCallback(
    () =>
      JSON.stringify(
        targets
          .filter((target) =>
            markedOnly
              ? unread.snapshot(target).manual !== "none"
              : channelHasUnread(unread, target.channelId, shown),
          )
          .map((target) => target.channelId),
      ),
    [targets, unread, shown, markedOnly],
  );
  const unreadIds = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => new Set<string>(JSON.parse(unreadIds)), [unreadIds]);
}

/** Finder shows activity as text, so its snapshots leave out the message
 * bodies that preview chips bind by. */
const withoutPreviewMentions = (key: string, value: unknown) =>
  key === "previewMentions" ? undefined : value;

/** The newest unread thread reply of each channel among `targets` (a JSON
 * array of `[id, dm]` pairs) whose unread is only thread replies: no manual
 * mark and no unread message outside the listed threads. A DM shares one read
 * marker across its threads, so it qualifies only with a single unread thread. */
export function useUnreadThreadOnly(unread: UnreadCapability, targets: string) {
  const channels = useMemo(
    () => JSON.parse(targets) as [string, boolean][],
    [targets],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = channels.flatMap(([channelId]) => [
        unread.subscribe({ kind: "channel", channelId }, listener),
        unread.subscribeActivity(channelId, listener),
      ]);
      return () => {
        for (const stop of stops) stop();
      };
    },
    [channels, unread],
  );
  const snapshot = useCallback(
    () =>
      JSON.stringify(
        channels.flatMap(([channelId, dm]) => {
          const items = unread.activity(channelId).items ?? [];
          const state = unread.snapshot({ kind: "channel", channelId });
          const replies = items.reduce(
            (sum, item) => sum + item.unreadCount,
            0,
          );
          return items[0] &&
            (!dm || items.length === 1) &&
            state.manual === "none" &&
            (state.observedCount ?? 0) <= replies
            ? [items[0]]
            : [];
        }),
        withoutPreviewMentions,
      ),
    [channels, unread],
  );
  const threads = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(
    () =>
      new Map(
        (JSON.parse(threads) as ThreadActivityItem[]).map((item) => [
          item.channelId,
          item,
        ]),
      ),
    [threads],
  );
}

export type UnreadReason = Readonly<{
  /** The newest unread message that mentions the viewer, top-level or a
   * reply, with a reply's thread (`rootId`). */
  mention?: (MentionActivityItem & { rootId?: string }) | undefined;
  /** The newest thread the viewer is in with unread replies. A thread that
   * counts only for a mention or broadcast is not one. */
  thread?: ThreadActivityItem | undefined;
  /** An ordinary message on its row is marked unread: that shows under mute. */
  marked?: true | undefined;
}>;

/** Why each channel among `ids` (a JSON id array) needs attention beyond its
 * own messages, for channels with an unread mention or thread reply. */
export function useUnreadReasons(unread: UnreadCapability, ids: string) {
  const channels = useMemo(() => JSON.parse(ids) as string[], [ids]);
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = channels.flatMap((channelId) => [
        unread.subscribeActivity(channelId, listener),
        unread.subscribe({ kind: "channel", channelId }, listener),
      ]);
      return () => {
        for (const stop of stops) stop();
      };
    },
    [channels, unread],
  );
  const snapshot = useCallback(
    () =>
      JSON.stringify(
        channels.flatMap((channelId) => {
          const { items, mentions } = unread.activity(channelId);
          const mention = [
            ...(mentions ?? []),
            ...(items ?? []).flatMap(({ mention, rootId }) =>
              mention ? [{ ...mention, rootId }] : [],
            ),
          ].reduce<UnreadReason["mention"]>(
            (newest, item) =>
              !newest ||
              item.createdAt > newest.createdAt ||
              (item.createdAt === newest.createdAt &&
                item.messageId < newest.messageId)
                ? item
                : newest,
            undefined,
          );
          // Items come newest first.
          const thread = items?.find(({ participating }) => participating);
          const marked = !!unread.snapshot({ kind: "channel", channelId }).row
            ?.markedCount;
          const reason: UnreadReason = {
            ...(mention ? { mention } : {}),
            ...(thread ? { thread } : {}),
            ...(marked ? { marked: true as const } : {}),
          };
          return reason.mention || reason.thread || reason.marked
            ? [[channelId, reason] as const]
            : [];
        }),
        withoutPreviewMentions,
      ),
    [channels, unread],
  );
  const reasons = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(
    () =>
      new Map(JSON.parse(reasons) as [string, UnreadReason][]) as ReadonlyMap<
        string,
        UnreadReason
      >,
    [reasons],
  );
}
