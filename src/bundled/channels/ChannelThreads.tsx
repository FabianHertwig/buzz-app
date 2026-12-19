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
  PopoverTrigger,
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
import { plainText } from "../../features/markdown/plain-text";
import { useShownThread } from "../../features/channel-navigation/nav-thread";
import {
  readThreadName,
  saveThreadName,
  threadNameKey,
  useThreadNamesRevision,
} from "./thread-names";
import styles from "./ChannelSidebarRow.module.css";
import frameStyles from "../../features/channel-navigation/SidebarFrame.module.css";
import { SidebarNavigation } from "../../shared/design-system/ui/SidebarNavigation";

/** How many threads a conversation lists under its row at most. The rest
 * are counted on the last row and live in the full list. */
export const THREADS_SHOWN = 4;

const NONE: readonly FollowedThread[] = Object.freeze([]);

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

type ThreadUnread = Readonly<{ unread: boolean }>;
const READ: ThreadUnread = Object.freeze({ unread: false });
const UNREAD: ThreadUnread = Object.freeze({ unread: true });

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
        return [
          rootId,
          count > 0 || snapshot.manual !== "none" ? UNREAD : READ,
        ] as const;
      });
    const key = entries.map(([id, state]) => `${id}:${state.unread}`).join("|");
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

/** The threads listed under an expanded channel row, on the name's edge.
 * Resting on the last row pops the whole list out beside it, as more of the
 * nav: the conversation's own row (`head`), then every thread. Clicking the
 * last row opens the list as the sidebar's subnav, as a card's See all does. */
/** An agent DM's rows beyond its chats: which chats have unread answers,
 * and the top-level messages that aren't chats. */
export type AgentDmRows = Readonly<{
  unread: ReadonlySet<string>;
  /** Other messages' ids, oldest first. */
  other: readonly string[];
  otherUnread: boolean;
}>;

export function ChannelThreadRows({
  session,
  channelId,
  channelName,
  threads,
  head,
  onOpenThread,
  agent,
}: {
  agent?: AgentDmRows | undefined;
  session: RelaySession;
  channelId: string;
  channelName: string;
  threads: readonly FollowedThread[];
  /** The conversation's nav row, heading the popped-out list. `close` closes
   * the pop-out after the row opens the conversation. */
  head?: ((close: () => void) => ReactNode) | undefined;
  onOpenThread: (channelId: string, rootId: string) => void;
}) {
  const threadUnread = useThreadUnread(session, channelId, threads);
  // An agent's grouped answer counts as a reply to its chat.
  const unread = useMemo(() => {
    if (!agent?.unread.size) return threadUnread;
    const merged = new Map(threadUnread);
    for (const root of agent.unread) merged.set(root, UNREAD);
    return merged;
  }, [threadUnread, agent]);
  // Re-render when a thread is renamed here or on its tab.
  useThreadNamesRevision(session.scope);
  const shown = useShownThread(channelId);
  const subnav = useSidebarSubnav();
  const [popped, setPopped] = useState(false);
  // Without a subnav, a click pins the pop-out so leaving the row keeps it.
  const pinned = useRef(false);
  const card = `threads:${channelId}`;
  const { listed, hidden, hiddenUnread, firstHiddenUnread } = useMemo(
    () => listedThreads(threads, unread, shown),
    [threads, unread, shown],
  );
  // The full list opens at the newest unread thread the nav couldn't fit.
  const revealHidden = useCallback((row: HTMLLIElement | null) => {
    row?.scrollIntoView({ block: "nearest" });
  }, []);
  const otherIds = agent?.other ?? [];
  if (!threads.length && !otherIds.length) return null;
  // Other messages opens at its newest message, the address the page reads.
  const otherRow = otherIds.length > 0 && (
    <li>
      <OtherMessagesRow
        unread={!!agent?.otherUnread}
        selected={shown !== undefined && otherIds.includes(shown)}
        onOpen={() => onOpenThread(channelId, otherIds.at(-1) ?? "")}
      />
    </li>
  );
  // A click in the nav always goes to that thread, even when it is the one
  // already shown.
  const openListed = (rootId: string) => onOpenThread(channelId, rootId);
  const label = `Threads in ${channelName}`;
  const close = () => {
    pinned.current = false;
    setPopped(false);
  };
  const rows = (data: string, close?: () => void) =>
    threads.map((thread) => (
      <li
        key={thread.rootId}
        data-threads-all={data}
        ref={thread.rootId === firstHiddenUnread ? revealHidden : undefined}
      >
        <ThreadRow
          scope={session.scope}
          thread={thread}
          state={unread.get(thread.rootId) ?? READ}
          selected={thread.rootId === shown}
          onOpen={() => {
            close?.();
            openListed(thread.rootId);
          }}
        />
      </li>
    ));
  const more = (
    <SidebarMoreRow
      type="button"
      variant="row"
      icon={<span className={styles.iconSpace} aria-hidden="true" />}
      unread={hiddenUnread}
      label={channelName}
      more="See more"
      moreLabel={`See ${hidden} more in ${channelName}`}
      aria-haspopup={subnav ? undefined : "dialog"}
      aria-expanded={subnav ? undefined : popped}
      onClick={(event) => {
        if (subnav) {
          close();
          subnav.show(card, event.currentTarget);
          return;
        }
        pinned.current = true;
        setPopped(true);
      }}
    />
  );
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
            <div className={styles.row} data-thread-see-all="">
              <div className={styles.select}>
                <PopoverRoot
                  modal={false}
                  open={popped}
                  onOpenChange={(next, details) => {
                    // A press opens the subnav (or pins), never toggles.
                    if (details.reason === "trigger-press")
                      return details.cancel();
                    if (
                      !next &&
                      details.reason === "trigger-hover" &&
                      pinned.current
                    )
                      return details.cancel();
                    if (!next) pinned.current = false;
                    setPopped(next);
                  }}
                >
                  <PopoverTrigger render={more} openOnHover="preview" />
                  <PopoverPopup
                    side="right"
                    align="start"
                    sideOffset={6}
                    surface="navigation"
                    aria-label={label}
                    data-threads-popover={channelId}
                  >
                    {/* The nav's own scopes: its type, ink and row
                        states, and its row geometry. */}
                    <SidebarNavigation>
                      <ul
                        className={`${styles.threads} ${frameStyles.sidebarRows}`}
                      >
                        {head && <li>{head(close)}</li>}
                        {rows(channelId, close)}
                      </ul>
                    </SidebarNavigation>
                  </PopoverPopup>
                </PopoverRoot>
              </div>
            </div>
          </li>
        )}
        {otherRow}
      </ul>
      {hidden > 0 && subnav && (
        <SidebarSectionSubnav
          card={card}
          title={label}
          label={label}
          actions={null}
        >
          <ul className={styles.threads}>{rows(channelId)}</ul>
        </SidebarSectionSubnav>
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

/** An agent DM's top-level messages that aren't chats, in one row last
 * under it, outside the thread cap. */
function OtherMessagesRow({
  unread,
  selected,
  onOpen,
}: {
  unread: boolean;
  selected: boolean;
  onOpen: () => void;
}) {
  return (
    <div
      className={styles.row}
      data-other-messages=""
      data-ordinary={unread || undefined}
      data-selected={selected || undefined}
    >
      <div className={styles.select}>
        <NavigationItem
          type="button"
          variant="row"
          selected={selected}
          icon={<span className={styles.iconSpace} aria-hidden="true" />}
          label={
            <FadingLabel className={styles.label}>Other messages</FadingLabel>
          }
          onClick={onOpen}
        />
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
