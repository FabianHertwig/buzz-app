import {
  type ReactNode,
  useCallback,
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
import { CountBadge } from "../../shared/design-system/ui/CountBadge";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { FadingLabel } from "./FadingLabel";
import { SidebarSectionSubnav, useSidebarSubnav } from "./SidebarSectionSubnav";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { shortRelativeTimestamp } from "../../shared/relative-timestamp";
import { formatFullTimestamp } from "../../shared/datetime";
import { useShownThread } from "../../features/channel-navigation/nav-thread";
import {
  readThreadName,
  saveThreadName,
  threadNameKey,
  useThreadNamesRevision,
} from "./thread-names";
import styles from "./ChannelSidebarRow.module.css";

/** How many threads a channel lists before "See all", besides its unread
 * threads and the one that's open. */
export const THREADS_RECENT = 4;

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

type ThreadUnread = Readonly<{ unread: boolean; needsYou: number }>;
const READ: ThreadUnread = Object.freeze({ unread: false, needsYou: 0 });

/** Each thread's unread state: bold for anything new, and a count for what
 * needs the viewer, as channel rows show. */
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
        const needsYou = snapshot.attentionCount ?? 0;
        return [
          rootId,
          count > 0 || snapshot.manual !== "none"
            ? { unread: true, needsYou }
            : READ,
        ] as const;
      });
    const key = entries
      .map(([id, state]) => `${id}:${state.unread}:${state.needsYou}`)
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

/** The threads a channel lists: the most recent few, every unread one and
 * the open one, newest first. */
export function listedThreads(
  threads: readonly FollowedThread[],
  unread: ReadonlyMap<string, ThreadUnread>,
  shown: string | undefined,
) {
  return threads.filter(
    (thread, index) =>
      index < THREADS_RECENT ||
      unread.get(thread.rootId)?.unread ||
      thread.rootId === shown,
  );
}

/** A thread's name in the nav: the viewer's local name for it, otherwise the
 * first line of its root. */
export function threadName(scope: string, thread: FollowedThread) {
  return (
    readThreadName(scope, threadNameKey(thread.channelId, thread.rootId)) ||
    thread.preview.split("\n", 1)[0]?.trim() ||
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
  const seeAll = useRef<HTMLDivElement>(null);
  const card = `threads:${channelId}`;
  const listed = useMemo(
    () => listedThreads(threads, unread, shown),
    [threads, unread, shown],
  );
  if (!threads.length) return null;
  // A click in the nav always goes to that thread, even when it is the one
  // already shown.
  const openListed = (rootId: string) => onOpenThread(channelId, rootId);
  const title = `Your threads in ${channelName}`;
  const all = (data: string, close?: () => void) => (
    <ul className={styles.threads} data-threads-all={data}>
      {threads.map((thread) => (
        <li key={thread.rootId}>
          <ThreadRow
            scope={session.scope}
            thread={thread}
            state={unread.get(thread.rootId) ?? READ}
            selected={thread.rootId === shown}
            trailing={
              <time
                className={styles.threadTime}
                dateTime={new Date(thread.lastActiveAt * 1000).toISOString()}
                title={formatFullTimestamp(thread.lastActiveAt)}
              >
                {shortRelativeTimestamp(thread.lastActiveAt)}
              </time>
            }
            onOpen={() => {
              close?.();
              openListed(thread.rootId);
            }}
          />
        </li>
      ))}
    </ul>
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
        {listed.length < threads.length && (
          <li>
            <div ref={seeAll} className={styles.row} data-thread-see-all="">
              <div className={styles.select}>
                <NavigationItem
                  type="button"
                  variant="row"
                  icon={
                    <span className={styles.iconSpace} aria-hidden="true" />
                  }
                  label={
                    <FadingLabel className={styles.label}>See all</FadingLabel>
                  }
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
        <PopoverRoot open={popped} onOpenChange={setPopped}>
          <PopoverPopup
            anchor={seeAll}
            side="right"
            align="start"
            sideOffset={6}
            padding="list"
            aria-label={title}
            data-threads-popover={channelId}
          >
            <div className={styles.threadsHeading}>
              <PopoverTitle>{title}</PopoverTitle>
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
            actions={null}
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
  trailing,
  onOpen,
}: {
  scope: string;
  thread: FollowedThread;
  state: ThreadUnread;
  selected: boolean;
  trailing?: ReactNode;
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
            trailing={
              (state.needsYou > 0 || trailing) && (
                <span className={styles.badges}>
                  <CountBadge
                    count={state.needsYou}
                    label={`${state.needsYou} unread`}
                  />
                  {trailing}
                </span>
              )
            }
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
