import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
} from "../../shared/design-system/ui/Popover";
import type { RelaySession } from "../../features/relay/session";
import type { FollowedThread } from "../../features/relay/unread";
import { readView, subscribeView, writeView } from "../../shared/view-state";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { FadingLabel } from "./FadingLabel";
import { SidebarMoreRow } from "./SidebarMoreRow";
import { SidebarSectionSubnav, useSidebarSubnav } from "./SidebarSectionSubnav";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { Switch } from "../../shared/design-system/ui/Switch";
import { plainText } from "../../features/markdown/plain-text";
import activityStyles from "../../features/agents/ActivityRows.module.css";
import { ActivityItemRow, useActivityAuthor } from "./ActivityItemRow";
import { useShownThread } from "../../features/channel-navigation/nav-thread";
import {
  readThreadName,
  saveThreadName,
  threadNameKey,
  useThreadNamesRevision,
} from "./thread-names";
import styles from "./ChannelSidebarRow.module.css";

/** How many threads a conversation lists under its row at most. The rest
 * are counted on the last row and live in the full list. */
export const THREADS_SHOWN = 4;

const NONE: readonly FollowedThread[] = Object.freeze([]);

// The window width where the sidebar becomes an overlay (AppShell): "See all"
// replaces the nav there, and pops out beside it anywhere wider.
const NARROW = "(max-width: 650px)";
const subscribeNarrow = (change: () => void) => {
  const query = window.matchMedia(NARROW);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
};
const getNarrow = () => window.matchMedia(NARROW).matches;
const useNarrowWindow = () =>
  useSyncExternalStore(subscribeNarrow, getNarrow, getNarrow);

/** The channel's threads the viewer started, replied in or follows, newest
 * first. */
export function useFollowedThreads(
  session: RelaySession,
  channelId: string,
): readonly FollowedThread[] {
  const subscribe = useCallback(
    (listener: () => void) => {
      const off = session.unread.subscribe(
        { kind: "channel", channelId },
        listener,
      );
      const offSync = session.unread.subscribeSync(listener);
      const offRoots = session.unread.subscribeFollowedThreads?.(listener);
      return () => {
        off();
        offSync();
        offRoots?.();
      };
    },
    [session, channelId],
  );
  // The engine builds a fresh list each read: keep the last one while its
  // contents match, so the nav renders only on a real change.
  const last = useRef<{ key: string; value: readonly FollowedThread[] }>(
    undefined,
  );
  const get = useCallback(() => {
    const value = session.unread.followedThreads?.(channelId) ?? NONE;
    const key = value
      .map(
        (thread) => `${thread.rootId}:${thread.lastActiveAt}:${thread.preview}`,
      )
      .join("|");
    if (last.current?.key !== key) last.current = { key, value };
    return last.current.value;
  }, [session, channelId]);
  return useSyncExternalStore(subscribe, get, get);
}

/** A thread's unread state, and its newest message for Mark as read. */
type ThreadUnread = Readonly<{
  unread: boolean;
  latestId?: string | undefined;
}>;
const READ: ThreadUnread = Object.freeze({ unread: false });

/** Each thread's unread state: bold for anything new. Threads carry no
 * count: the rule behind one counts every reply in a followed thread. */
export function useThreadUnread(
  session: RelaySession,
  channelId: string,
  threads: readonly FollowedThread[],
): ReadonlyMap<string, ThreadUnread> {
  const roots = threads.map((thread) => thread.rootId).join(",");
  const subscribe = useCallback(
    (listener: () => void) => {
      const offs = roots
        .split(",")
        .filter(Boolean)
        .map((rootId) =>
          session.unread.subscribe(
            { kind: "thread", channelId, rootId },
            listener,
          ),
        );
      return () => {
        for (const off of offs) off();
      };
    },
    [session, channelId, roots],
  );
  const last = useRef<{
    key: string;
    value: ReadonlyMap<string, ThreadUnread>;
  }>(undefined);
  const get = useCallback(() => {
    const entries = roots
      .split(",")
      .filter(Boolean)
      .map((rootId) => {
        const snapshot = session.unread.snapshot({
          kind: "thread",
          channelId,
          rootId,
        });
        const count = snapshot.observedCount ?? 0;
        const state: ThreadUnread =
          count > 0 || snapshot.manual !== "none"
            ? Object.freeze({
                unread: true,
                latestId: snapshot.latestMessage?.id,
              })
            : READ;
        return [rootId, state] as const;
      });
    const key = entries
      .map(([id, state]) => `${id}:${state.unread}:${state.latestId ?? ""}`)
      .join("|");
    if (last.current?.key !== key)
      last.current = { key, value: new Map(entries) };
    return last.current.value;
  }, [session, channelId, roots]);
  return useSyncExternalStore(subscribe, get, get);
}

/** Whether a channel lists its threads under it. Expanded unless the viewer
 * collapsed it, on this device. */
export function useThreadsExpanded(scope: string, channelId: string) {
  const key = `sidebar:threads-collapsed:${channelId}`;
  const subscribe = useCallback(
    (listener: () => void) => subscribeView(scope, listener, key),
    [scope, key],
  );
  const get = useCallback(
    () => readView<boolean>(scope, key, false) !== true,
    [scope, key],
  );
  const expanded = useSyncExternalStore(subscribe, get, get);
  const toggle = useCallback(
    () => writeView(scope, key, expanded ? true : null),
    [scope, key, expanded],
  );
  return [expanded, toggle] as const;
}

/** The threads a conversation lists, at most `THREADS_SHOWN`, newest first:
 * the open one first in line, then unread ones, then the most recent read
 * ones. `hiddenUnread` counts the unread ones that don't fit, and
 * `firstHiddenUnread` is the newest of them. `threads` come newest first. */
export function listedThreads(
  threads: readonly FollowedThread[],
  unread: ReadonlyMap<string, ThreadUnread>,
  shown: string | undefined,
) {
  const isUnread = (thread: FollowedThread) =>
    !!unread.get(thread.rootId)?.unread;
  const picked = new Set<string>();
  const pick = (thread: FollowedThread) => {
    if (picked.size < THREADS_SHOWN) picked.add(thread.rootId);
  };
  for (const thread of threads) if (thread.rootId === shown) pick(thread);
  for (const thread of threads) if (isUnread(thread)) pick(thread);
  for (const thread of threads) pick(thread);
  const hidden = threads.filter((thread) => !picked.has(thread.rootId));
  const hiddenUnread = hidden.filter(isUnread);
  return {
    listed: threads.filter((thread) => picked.has(thread.rootId)),
    hidden: hidden.length,
    hiddenUnread: hiddenUnread.length,
    firstHiddenUnread: hiddenUnread[0]?.rootId,
  };
}

/** A thread's name in the nav: the viewer's local name for it, otherwise its
 * root as plain text, so Markdown, links and mentions never show as source. */
export function threadName(scope: string, thread: FollowedThread) {
  return (
    readThreadName(scope, threadNameKey(thread.channelId, thread.rootId)) ||
    plainText(thread.preview, { limit: 160 }) ||
    "Thread"
  );
}

/** The threads listed under an expanded channel row, on the name's edge. */
export function ChannelThreadRows({
  session,
  channelId,
  channelName,
  threads,
  onOpenThread,
}: {
  session: RelaySession;
  channelId: string;
  channelName: string;
  threads: readonly FollowedThread[];
  onOpenThread: (channelId: string, rootId: string) => void;
}) {
  const unread = useThreadUnread(session, channelId, threads);
  // Re-render when a thread is renamed here or on its tab.
  useThreadNamesRevision(session.scope);
  const shown = useShownThread(channelId);
  const subnav = useSidebarSubnav();
  const narrow = useNarrowWindow();
  const [popped, setPopped] = useState(false);
  // Not saved: each opening starts with every thread.
  const [unreadOnly, setUnreadOnly] = useState(false);
  const seeAll = useRef<HTMLDivElement>(null);
  const card = `threads:${channelId}`;
  const { listed, hidden, hiddenUnread, firstHiddenUnread } = useMemo(
    () => listedThreads(threads, unread, shown),
    [threads, unread, shown],
  );
  // The full list opens at the newest unread thread the nav couldn't fit.
  const revealHidden = useCallback((row: HTMLLIElement | null) => {
    row?.scrollIntoView({ block: "nearest" });
  }, []);
  if (!threads.length) return null;
  // A click in the nav always goes to that thread, even when it is the one
  // already shown.
  const openListed = (rootId: string) => onOpenThread(channelId, rootId);
  const title = `Threads in ${channelName}`;
  const anyUnread = threads.some((thread) => unread.get(thread.rootId)?.unread);
  const filtered =
    unreadOnly && anyUnread
      ? threads.filter((thread) => unread.get(thread.rootId)?.unread)
      : threads;
  const all = (data: string, close?: () => void) => (
    <ul
      className={`${styles.threads} ${activityStyles.activityList}`}
      data-threads-all={data}
    >
      <EnsureStarters session={session} threads={threads} />
      {filtered.map((thread) => (
        <li
          key={thread.rootId}
          ref={thread.rootId === firstHiddenUnread ? revealHidden : undefined}
        >
          <ThreadListRow
            session={session}
            thread={thread}
            state={unread.get(thread.rootId) ?? READ}
            selected={thread.rootId === shown}
            onOpen={() => {
              close?.();
              openListed(thread.rootId);
            }}
          />
        </li>
      ))}
    </ul>
  );
  const unreadOnlyToggle = anyUnread && (
    <span className={styles.threadsUnreadOnly}>
      <Switch
        label="Unread only"
        checked={unreadOnly}
        onCheckedChange={setUnreadOnly}
      />
    </span>
  );
  const popOut = !narrow || !subnav;
  return (
    <>
      <ul className={styles.threads} data-threads={channelId}>
        {listed.map((thread) => (
          <li key={thread.rootId}>
            <ThreadRow
              scope={session.scope}
              thread={thread}
              state={unread.get(thread.rootId) ?? READ}
              selected={thread.rootId === shown}
              onOpen={() => openListed(thread.rootId)}
            />
          </li>
        ))}
        {hidden > 0 && (
          <li>
            <div ref={seeAll} className={styles.row} data-thread-see-all="">
              <div className={styles.select}>
                <SidebarMoreRow
                  type="button"
                  variant="row"
                  icon={
                    <span className={styles.iconSpace} aria-hidden="true" />
                  }
                  unread={hiddenUnread}
                  label={channelName}
                  more="See more"
                  moreLabel={`See ${hidden} more in ${channelName}`}
                  aria-haspopup={popOut ? "dialog" : undefined}
                  aria-expanded={popOut ? popped : undefined}
                  onClick={(event) =>
                    popOut
                      ? setPopped((open) => !open)
                      : subnav?.show(card, event.currentTarget)
                  }
                />
              </div>
            </div>
          </li>
        )}
      </ul>
      {/* Wide: a column beside the nav. Narrow: a page that replaces it. */}
      {popOut ? (
        <PopoverRoot
          open={popped}
          onOpenChange={(open) => {
            setPopped(open);
            if (!open) setUnreadOnly(false);
          }}
        >
          <PopoverPopup
            anchor={seeAll}
            side="right"
            align="start"
            sideOffset={6}
            size="wide"
            padding="list"
            aria-label={title}
            data-threads-popover={channelId}
          >
            <div className={styles.threadsHeading}>
              <PopoverTitle>{title}</PopoverTitle>
              {unreadOnlyToggle}
            </div>
            {all(channelId, () => setPopped(false))}
          </PopoverPopup>
        </PopoverRoot>
      ) : (
        subnav && (
          <SidebarSectionSubnav
            card={card}
            title={title}
            label={title}
            actions={unreadOnlyToggle || null}
          >
            {all(channelId)}
          </SidebarSectionSubnav>
        )
      )}
    </>
  );
}

/** One thread in the nav. Double-click renames it, for this viewer on this
 * device, as a thread row renames. */
export function ThreadRow({
  scope,
  thread,
  state,
  selected,
  onOpen,
}: {
  scope: string;
  thread: FollowedThread;
  state: ThreadUnread;
  selected: boolean;
  onOpen: () => void;
}) {
  const name = threadName(scope, thread);
  const [renaming, setRenaming] = useState(false);
  return (
    <div
      className={styles.row}
      data-thread-row={thread.rootId}
      data-ordinary={state.unread || undefined}
      data-selected={selected || undefined}
    >
      <div className={styles.select}>
        {renaming ? (
          <ThreadNameEditor
            name={name}
            done={(next) => {
              setRenaming(false);
              if (next !== undefined && next !== name)
                saveThreadName(
                  scope,
                  threadNameKey(thread.channelId, thread.rootId),
                  next,
                );
            }}
          />
        ) : (
          <NavigationItem
            type="button"
            variant="row"
            selected={selected}
            icon={<span className={styles.iconSpace} aria-hidden="true" />}
            label={<FadingLabel className={styles.label}>{name}</FadingLabel>}
            onClick={(event) => {
              if (event.detail < 2) onOpen();
            }}
            onDoubleClick={() => setRenaming(true)}
            onKeyDown={(event) => {
              if (event.key === "F2") {
                event.preventDefault();
                setRenaming(true);
              }
            }}
          />
        )}
      </div>
    </div>
  );
}

const NO_AGENTS: readonly string[] = Object.freeze([]);

/** Fetches the thread starters' profiles while a full list is shown, wide or
 * narrow, so its rows show names rather than key prefixes. */
function EnsureStarters({
  session,
  threads,
}: {
  session: RelaySession;
  threads: readonly FollowedThread[];
}) {
  const authors = [...new Set(threads.map((thread) => thread.authorId))]
    .sort()
    .join(",");
  useEffect(() => {
    if (!authors) return;
    void session.profiles
      .ensure(authors.split(","), "background")
      .catch(() => {});
  }, [session, authors]);
  return null;
}

/** One thread in the full list, as Activity lists a conversation's threads:
 * who started it, when it was last active, and its name in up to two lines.
 * Rename lives on the nav's rows. */
function ThreadListRow({
  session,
  thread,
  state,
  selected,
  onOpen,
}: {
  session: RelaySession;
  thread: FollowedThread;
  state: ThreadUnread;
  selected: boolean;
  onOpen: () => void;
}) {
  const { name, avatar } = useActivityAuthor(
    session,
    thread.channelId,
    thread.authorId,
    undefined,
    NO_AGENTS,
  );
  const { latestId } = state;
  return (
    <ActivityItemRow
      avatar={avatar}
      name={name}
      time={thread.lastActiveAt}
      text={threadName(session.scope, thread)}
      unread={state.unread}
      selected={selected}
      openLabel={`Open ${state.unread ? "unread " : ""}thread from ${name}`}
      noun="thread"
      onOpen={onOpen}
      read={
        latestId
          ? () =>
              session.unread.markThrough(
                {
                  kind: "thread",
                  channelId: thread.channelId,
                  rootId: thread.rootId,
                },
                latestId,
              )
          : undefined
      }
    />
  );
}

/** The inline name field: Enter or leaving saves, Escape cancels. An empty
 * name goes back to the root's first line. */
function ThreadNameEditor({
  name,
  done,
}: {
  name: string;
  done: (name: string | undefined) => void;
}) {
  const [value, setValue] = useState(name);
  const finished = useRef(false);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    done(save ? value.trim() : undefined);
  };
  return (
    <form
      aria-label={`Rename ${name}`}
      onSubmit={(event) => {
        event.preventDefault();
        finish(true);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          finish(false);
        }
      }}
    >
      <Field label="Thread name" labelVisibility="hidden">
        <Input
          controlSize="sm"
          value={value}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setValue(event.currentTarget.value)}
          onBlur={() => finish(true)}
        />
      </Field>
    </form>
  );
}
