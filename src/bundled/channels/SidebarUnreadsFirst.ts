import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import {
  type InboxSnapshot,
  mutedNeedsYouChannels,
  needsYouChannels,
} from "../../features/relay/inbox";
import type { RelaySession } from "../../features/relay/session";
import {
  readView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";

const unreadsFirstKey = "sidebar:unreads-first";
const noSubscription = () => () => {};
const EMPTY_SET: ReadonlySet<string> = new Set();

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/** Cards where unreads stay in place; every other card shows them first. */
function savedOff(scope: string): Record<string, false> {
  const saved = readView<unknown>(scope, unreadsFirstKey, {});
  return saved && typeof saved === "object" && !Array.isArray(saved)
    ? Object.fromEntries(
        Object.entries(saved).filter(
          (entry): entry is [string, false] => entry[1] === false,
        ),
      )
    : {};
}

/**
 * Whether each card shows its unreads first, remembered on this device like
 * its height and display. On unless turned off; without a scope, always on.
 */
export function useSidebarUnreadsFirst(scope: string | undefined) {
  const subscribe = useCallback(
    (change: () => void) =>
      scope ? subscribeView(scope, change, unreadsFirstKey) : noSubscription(),
    [scope],
  );
  const get = useCallback(
    () => (scope ? viewRevision(scope, unreadsFirstKey) : undefined),
    [scope],
  );
  const revision = useSyncExternalStore(subscribe, get, get);
  return useMemo(() => {
    const off = scope && revision ? savedOff(scope) : {};
    return (card: string) => off[card] !== false;
  }, [scope, revision]);
}

export function setSidebarUnreadsFirst(
  scope: string,
  card: string,
  on: boolean,
) {
  const { [card]: _, ...rest } = savedOff(scope);
  writeView(scope, unreadsFirstKey, on ? rest : { ...rest, [card]: false });
}

/**
 * Conversations that wait on you move to the top, each group keeping the
 * card's own order. Returns the same rows when nothing moves.
 */
export function unreadsFirst<T>(
  rows: readonly T[],
  waiting: ReadonlySet<string>,
  id: (row: T) => string,
): readonly T[] {
  if (!waiting.size) return rows;
  const first: T[] = [];
  const rest: T[] = [];
  for (const row of rows) (waiting.has(id(row)) ? first : rest).push(row);
  return first.every((row, index) => rows[index] === row)
    ? rows
    : [...first, ...rest];
}

type HeldState = {
  open: string | undefined;
  held: boolean;
  muted: boolean;
};

function activeWaiting(
  inbox: InboxSnapshot,
  quiet: ReadonlySet<string> | undefined,
): Set<string> {
  const raw = needsYouChannels(inbox);
  if (!quiet) return new Set(raw);
  const loud = mutedNeedsYouChannels(inbox);
  const next = new Set<string>();
  for (const id of raw) if (!quiet.has(id) || loud.has(id)) next.add(id);
  return next;
}

function nextHeldState(
  held: HeldState,
  open: string,
  waiting: boolean,
  openMuted: boolean,
): HeldState {
  return held.open === open ? held : { open, held: waiting, muted: openMuted };
}

function applyOpenHold(
  next: Set<string>,
  open: string,
  held: HeldState,
  openMuted: boolean,
): HeldState {
  const nextHeld = nextHeldState(held, open, next.has(open), openMuted);
  const keepsPlace = !openMuted || nextHeld.muted || next.has(open);
  if (nextHeld.held && keepsPlace) next.add(open);
  else next.delete(open);
  return nextHeld;
}

function resolveWaitingChannels(
  inbox: InboxSnapshot,
  muted: readonly string[] | undefined,
  open: string | undefined,
  held: HeldState,
): { waiting: ReadonlySet<string>; held: HeldState } {
  const quiet = muted?.length ? new Set(muted) : undefined;
  const next = activeWaiting(inbox, quiet);
  const nextHeld = open
    ? applyOpenHold(next, open, held, quiet?.has(open) ?? false)
    : { open: undefined, held: false, muted: false };
  return { waiting: next.size ? next : EMPTY_SET, held: nextHeld };
}

/**
 * Conversations that need you (see `needsYou`), including muted channels with
 * unread followed threads or direct mentions. The one you open keeps its place
 * until you leave it: reading it doesn't pull it out from under you, and a
 * message arriving in it doesn't pull it to the top.
 */
export function useWaitingChannels(
  unread: RelaySession["unread"],
  muted: readonly string[] | undefined,
  open: string | undefined,
) {
  const held = useRef<HeldState>({
    open: undefined,
    held: false,
    muted: false,
  });
  const cache = useRef<{
    inbox: InboxSnapshot | undefined;
    muted: readonly string[] | undefined;
    open: string | undefined;
    set: ReadonlySet<string>;
  }>({
    inbox: undefined,
    muted: undefined,
    open: undefined,
    set: EMPTY_SET,
  });
  const getSnapshot = useCallback(() => {
    const inbox = unread.inbox();
    const prev = cache.current;
    if (prev.inbox === inbox && prev.muted === muted && prev.open === open) {
      return prev.set;
    }
    const resolved = resolveWaitingChannels(inbox, muted, open, held.current);
    held.current = resolved.held;
    const stable = sameSet(prev.set, resolved.waiting)
      ? prev.set
      : resolved.waiting;
    cache.current = { inbox, muted, open, set: stable };
    return stable;
  }, [unread, muted, open]);
  return useSyncExternalStore(unread.subscribeInbox, getSnapshot, getSnapshot);
}
