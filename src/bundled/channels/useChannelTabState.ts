import type { Navigation } from "../../features/navigation/controller";
import { retainTabVisits } from "../../features/messages/tab-visit-lifetime";
import { threadTabPane } from "../../features/messages/thread-preferences";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { RelaySession } from "../../features/relay/session";
import {
  readView,
  viewScopePurgeToken,
  writeView,
} from "../../shared/view-state";
import type { PanelOpening } from "../../features/panels/service";
import type { ChannelDrawerOpening } from "./useChannelPanels";
import {
  profileActivityViewKey,
  profileHistoryActive,
  profileHistoryBase,
  profilePanelKey,
} from "../../features/profiles/target";

export type ConversationTab =
  | {
      id: string;
      kind: "conversation";
      channelId: string;
      /** The message the tab opens at, revealed once per `revealRequest`. */
      messageId?: string | undefined;
      revealRequest?: number | undefined;
      /** False: seeing messages here marks none read; the opener decides. */
      markRead?: false | undefined;
      /** Each new value focuses the composer. */
      focusRequest?: number | undefined;
    }
  | {
      id: string;
      kind: "thread";
      channelId: string;
      messageId: string;
      replyRequest?: number | undefined;
      /** Each new value focuses the reply box, keeping its target. */
      focusRequest?: number | undefined;
      /** Each new value reveals `messageId` again; set only by openings at it. */
      revealRequest?: number | undefined;
      /** Counts the tab's reveals and never resets, so each one is new. */
      revealSequence?: number | undefined;
      /** Transient visual cue when an opening reuses this tab. */
      attentionRequest?: number | undefined;
      /** Each opening that names a read time asks for its divider anew. */
      unreadRequest?: { readThrough: number } | undefined;
      /** Threads live in the side pane unless moved or opened into main. */
      pane?: TabPane | undefined;
      /** The reader's verified root, which may differ from a link's hint. */
      rootId?: string | undefined;
      /** A name given to the tab, shown instead of its root's text. */
      name?: string | undefined;
      /** A saved coordinate, not evidence that the viewer can read its channel. */
      fromLayout?: true | undefined;
    };
export type TabPane = "main" | "side";
export const tabPane = (tab: ConversationTab): TabPane =>
  tab.kind === "thread" && tab.pane === "main" ? "main" : "side";
type VisitSelection = {
  selected: string;
  mainSelected?: string | undefined;
  paneOpen: boolean;
};
type State = {
  entries: PanelOpening[];
  /** Panel tabs moved to the main pane, by tab id; the rest are in the side. */
  mainEntries?: string[] | undefined;
  tabs: ConversationTab[];
  selected: string;
  /** Selected main-pane tab; undefined is the channel conversation. */
  mainSelected?: string | undefined;
  /** Addressed thread visits, separate from the bounded layout snapshots. */
  routedVisits?:
    | Record<string, { channelId: string; messageId: string; rootId: string }>
    | undefined;
  /** The last history visit applied, so remounting never reapplies it. */
  visit?: string | undefined;
  /** Selection each recent visit had when it was left. */
  visits?: Record<string, VisitSelection> | undefined;
  /** Content visits remain identifiable after old layout snapshots are evicted. */
  detailVisits?:
    | Record<string, { channelId: string; target: string }>
    | undefined;
  /** The current visit's selection was already captured as it was left. */
  left?: boolean;
  paneOpen: boolean;
  thread: { channelId: string; messageId: string } | undefined;
  settings:
    | { id: string; channelId: string | undefined; focusRequest?: string }
    | undefined;
  /** A launcher's side panel shows in the pane; the page owns that panel. */
  sidePanel?: boolean;
  /** The launcher side panel left open here, shown again on return until closed. */
  sideDrawer?: ChannelDrawerOpening | undefined;
};
// History belongs to the actions, which read it directly from the store.
// Keep it out of the React snapshot so no caller can see stale visit data.
function paneState({
  visit: _visit,
  visits: _visits,
  left: _left,
  routedVisits: _routedVisits,
  detailVisits: _detailVisits,
  ...panes
}: State) {
  return panes;
}
// Apply one history visit once. Leaving a visit remembers its selection, so
// Back/Forward restore which tabs were selected and never close any.
const snapshotOf = (state: State): VisitSelection => ({
  selected: state.selected,
  mainSelected: state.mainSelected,
  // An empty pane is not visible, even if its preferred open flag is true.
  // Restoring it after a new thread arrived must not reveal that later thread.
  paneOpen:
    state.paneOpen &&
    !!(
      state.tabs.some((tab) => tabPane(tab) === "side") ||
      sideEntries(state).length ||
      state.settings ||
      state.thread ||
      state.sideDrawer
    ),
});
const remember = (state: State) => {
  if (!state.visit) return state.visits;
  const visits = { ...state.visits, [state.visit]: snapshotOf(state) };
  const keys = Object.keys(visits);
  for (const key of keys.slice(0, Math.max(0, keys.length - 50)))
    delete visits[key];
  return visits;
};

const empty: State = {
  entries: [],
  tabs: [],
  selected: "thread",
  paneOpen: true,
  thread: undefined,
  settings: undefined,
};
/** Specialized readers opt into native profile history without changing catch-all panels. */
export const profileContentPanel = (entry: PanelOpening) =>
  entry.panel.key === "buzz.profiles/profile" ||
  ((
    entry.panel.component as typeof entry.panel.component & {
      profileHistory?: boolean;
    }
  )?.profileHistory === true &&
    !!(profilePanelKey(entry.target) ?? profileActivityViewKey(entry.target)));

/** A version inspector changes the address within one profile, not its tab. */
export const panelContentTarget = (entry: PanelOpening) =>
  profileContentPanel(entry) &&
  profileHistoryActive(entry.target) &&
  profilePanelKey(entry.target)
    ? (entry.target.split("#")[0] as string)
    : entry.target;
export const panelTabId = (entry: PanelOpening) =>
  `${entry.panel.key}:${panelContentTarget(entry)}`;
/** Which pane a panel tab is in, given its state's main-pane ids. */
export const entryPane = (
  mainEntries: readonly string[] | undefined,
  entry: PanelOpening,
): TabPane => (mainEntries?.includes(panelTabId(entry)) ? "main" : "side");
const sideEntries = (state: State) =>
  state.entries.filter(
    (entry) => entryPane(state.mainEntries, entry) === "side",
  );
// A side pane with nothing in it stays closed when a tab lands there unasked;
// its toggle offers the new tab.
const sideEmpty = (state: State) =>
  !state.sidePanel &&
  !state.sideDrawer &&
  !state.settings &&
  !sideEntries(state).length &&
  !state.tabs.some((tab) => tabPane(tab) === "side");
/** What the person has chosen to see in a channel's panes. */
export type TabSelection = Readonly<{
  side: string;
  /** The side tab shown, which may stand in for a selection that is gone. */
  sideShown: string;
  main: string | undefined;
  /** Whether the side pane shows anything: open, and with something in it. */
  paneShown: boolean;
  sidePanel: boolean;
  sideDrawer: ChannelDrawerOpening | undefined;
}>;
const selectionOf = (state: State): TabSelection => ({
  side: state.selected,
  sideShown: sideSelection(state) || state.selected,
  main: state.mainSelected,
  paneShown: state.paneOpen && !sideEmpty(state),
  sidePanel: !!state.sidePanel,
  sideDrawer: state.sideDrawer,
});
/** Whether the person chose something else to see since `from`: another
 * tab, the side pane shown or hidden, or a side launcher. A selection that
 * settles on the tab already shown in its place, as when a tab opens into a
 * pane whose selection was gone, is no choice. */
export const choseSince = (from: TabSelection, now: TabSelection) =>
  (now.side !== from.side && now.side !== from.sideShown) ||
  now.main !== from.main ||
  now.paneShown !== from.paneShown ||
  now.sidePanel !== from.sidePanel ||
  now.sideDrawer !== from.sideDrawer;
export const selectedTabId = (selected: string, ids: readonly string[]) =>
  ids.includes(selected) ? selected : (ids[0] ?? "");
const sideSelection = (state: State) =>
  selectedTabId(state.selected, [
    ...(state.settings ? ["settings"] : []),
    ...state.tabs.filter((tab) => tabPane(tab) === "side").map((tab) => tab.id),
    ...sideEntries(state).map(panelTabId),
  ]);

/** A channel's open tab for a thread: by its verified root, or until then by
 * the id it was opened with. */
export const threadTab = (
  tabs: readonly ConversationTab[],
  channelId: string,
  rootId: string,
) =>
  tabs.find(
    (tab) =>
      tab.kind === "thread" &&
      tab.channelId === channelId &&
      (tab.rootId
        ? tab.rootId === rootId
        : tab.id === `thread:${channelId}:${rootId}`),
  );

/** Reply asks for the composer; select keeps the tab's requests; reveal asks
 * the reader to show `messageId` again. */
export type ThreadIntent = "reply" | "select" | "reveal" | "focus";

/** Opening a thread selects its existing tab or adds one in `pane`. */
function withThread(
  state: State,
  channelId: string,
  messageId: string,
  rootId: string,
  intent: ThreadIntent | undefined,
  pane: TabPane,
  attention = false,
  relocate = false,
  unreadSince?: number,
): State {
  const existing = threadTab(state.tabs, channelId, rootId);
  const baseId = `thread:${channelId}:${rootId}`;
  const id =
    existing?.id ??
    (state.tabs.some((tab) => tab.id === baseId)
      ? `${baseId}:${crypto.randomUUID()}`
      : baseId);
  const prior = existing?.kind === "thread" ? existing : undefined;
  const revealSequence =
    intent === "reveal"
      ? Math.max(prior?.revealSequence ?? 0, prior?.revealRequest ?? 0) + 1
      : prior?.revealSequence;
  const next: ConversationTab = {
    id,
    kind: "thread",
    channelId,
    messageId,
    attentionRequest:
      prior && attention
        ? (prior.attentionRequest ?? 0) + 1
        : prior?.attentionRequest,
    replyRequest:
      intent === "reply"
        ? (prior?.replyRequest ?? 0) + 1
        : intent === "select" || intent === "reveal" || intent === "focus"
          ? prior?.replyRequest
          : undefined,
    // Ordinary user openings resume typing too. Passive restoration and tabs
    // opened by an agent do not claim focus.
    focusRequest:
      intent === "focus" || (attention && intent === undefined)
        ? (prior?.focusRequest ?? 0) + 1
        : prior?.focusRequest,
    // An earlier reveal belongs to its message: an opening at another message,
    // or at a read time, does not carry it.
    revealRequest:
      intent === "reveal"
        ? revealSequence
        : unreadSince === undefined && prior?.messageId === messageId
          ? prior?.revealRequest
          : undefined,
    revealSequence,
    // Detail visits need the source thread in the other pane.
    pane: prior && !relocate ? tabPane(prior) : pane,
    rootId: prior?.rootId,
    name: prior?.name,
    fromLayout: prior?.fromLayout,
    unreadRequest:
      unreadSince === undefined ? undefined : { readThrough: unreadSince },
  };
  const tabs = existing
    ? state.tabs.map((tab) => (tab.id === id ? next : tab))
    : [...state.tabs, next];
  return tabPane(next) === "main"
    ? { ...state, tabs, mainSelected: id }
    : { ...state, tabs, selected: id, paneOpen: true };
}

// Pages mount and unmount during navigation; their tab descriptors belong to
// the community session. Weak ownership retires them with that session.
const sessions = new WeakMap<RelaySession, ReturnType<typeof createTabStore>>();
// History outlives a relay session. Keep its dismissal identities separate
// from the durable thread-tab layout; neither retains live view objects.
type Retirement = Pick<State, "routedVisits" | "detailVisits">;
const visitOwners = new Map<string, { channels: Record<string, Retirement> }>();
const forgetVisits = (scope: string) => {
  visitOwners.delete(scope);
};
// A thread tab's name outlasts its tab, across channel switches, restarts and
// closing, unlike the layout: a thread's tab takes its name again when it
// reopens. A tab opened from a link to a reply has only the link's hint of its
// root, which may be another thread's, so it neither takes nor gives a name
// until its reader finds the real one. One record per account/community keeps
// the 256 most recently named or opened names, each up to 512 characters,
// keyed `<channel>:<root>`, "" for a cleared one, oldest first. Past the cap
// the oldest closed thread's name goes first, so an open tab keeps its name.
// The count stays at Stable's 256: Stable trims the shared record to that on
// every rename, so a larger one would lose names there.
// Leaving the community clears it with its other view state.
type ThreadTab = Extract<ConversationTab, { kind: "thread" }>;
const NAMES = "tab-names";
const MAX_NAMES = 256;
const MAX_NAME_LENGTH = 512;
/** A name as it is kept: trimmed, and at most 512 characters. */
const cleanName = (name: string) =>
  [...name.trim()].slice(0, MAX_NAME_LENGTH).join("");
const nameKey = (tab: ThreadTab) => `${tab.channelId}:${rootOfTab(tab)}`;
const savedNames = (scope: string) => {
  const names = readView<unknown>(scope, NAMES, undefined);
  return new Map(
    names && typeof names === "object" && !Array.isArray(names)
      ? Object.entries(names)
      : [],
  );
};
/** A thread's saved name, "" once cleared, or undefined if never named. */
const readThreadTabName = (scope: string, key: string) => {
  const name = savedNames(scope).get(key);
  return typeof name === "string" ? name : undefined;
};
/** Threads this window shows in a tab, in any workspace, by name key. */
type OpenThreads = () => Iterable<string>;
const noOpenThreads: OpenThreads = () => [];
/** Writes the names, dropping the oldest past the cap: closed threads' first,
 * then, if every tab is open, any. A thread is open if this window shows it
 * in any workspace, or a saved Messages layout (every window's) holds it;
 * page workspaces save no layout. False when storage refused the write. */
const writeNames = (
  scope: string,
  names: Map<string, unknown>,
  shown: OpenThreads = noOpenThreads,
) => {
  const excess = names.size - MAX_NAMES;
  if (excess > 0) {
    const open = new Set([
      ...shown(),
      ...[...readLayouts(scope).values()].flatMap((layout) =>
        [...layout.main, ...layout.side].map(
          ([channelId, rootId]) => `${channelId}:${rootId}`,
        ),
      ),
    ]);
    for (const key of [...names.keys()]
      .filter((key) => !open.has(key))
      .slice(0, excess))
      names.delete(key);
  }
  return writeView(
    scope,
    NAMES,
    Object.fromEntries([...names].slice(-MAX_NAMES)),
  );
};
/** Saves a name as the newest; undefined forgets it. False when storage
 * refused the write. */
const saveThreadTabName = (
  scope: string,
  key: string,
  name: string | undefined,
  shown?: OpenThreads,
) => {
  const names = savedNames(scope);
  const existed = names.delete(key);
  if (name !== undefined) names.set(key, name);
  return existed || name !== undefined ? writeNames(scope, names, shown) : true;
};
function withSavedNames(
  scope: string,
  previous: State,
  next: State,
  shown: OpenThreads,
): State {
  if (next.tabs === previous.tabs) return next;
  let restored = false;
  const tabs = next.tabs.map((tab) => {
    if (tab.kind !== "thread") return tab;
    const prior = previous.tabs.find(
      (item): item is ThreadTab => item.kind === "thread" && item.id === tab.id,
    );
    // Reuse or a late merge can leave a name on a still-unverified tab.
    // Drop the display name without writing a clear for the hinted root.
    if (!rootKnown(tab) && tab.name) {
      restored = true;
      return { ...tab, name: undefined };
    }
    const key = nameKey(tab);
    // A link's tab whose reader confirms the link's root takes its name now.
    if (
      prior &&
      nameKey(prior) === key &&
      rootKnown(prior) === rootKnown(tab)
    ) {
      // A cleared name is kept as "" so a stale provisional name cannot
      // replace it later.
      if (prior.name !== tab.name)
        saveThreadTabName(scope, key, tab.name ?? "", shown);
      return tab;
    }
    if (tab.name) {
      // A provisional tab's name moves to the root its reader verified,
      // unless that root has its own name or clear, as when it merges into
      // its tab. Another copy's newer name or clear of the provisional root
      // wins over this tab's.
      if (prior) {
        const saved = readThreadTabName(scope, key);
        const name =
          saved ?? readThreadTabName(scope, nameKey(prior)) ?? tab.name;
        if (saved === undefined) saveThreadTabName(scope, key, name, shown);
        if (name !== tab.name) {
          restored = true;
          return { ...tab, name: name || undefined };
        }
      }
      return tab;
    }
    const name = rootKnown(tab) ? readThreadTabName(scope, key) : undefined;
    if (!name) return tab;
    // Opening a named thread makes its name the newest again.
    saveThreadTabName(scope, key, name, shown);
    restored = true;
    return { ...tab, name };
  });
  return restored ? { ...next, tabs } : next;
}
// Only Messages thread-tab coordinates are saved. The main pane starts on
// the conversation unless a visit addresses a tab. No opening's focus, reveal
// or reply requests are saved. Older readers ignore this separate view key.
const THREAD_LAYOUTS = "thread-tab-layout.v1";
const MAX_LAYOUTS = 32;
const MAX_PANE_THREADS = 32;
const validChannelId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(id);
const validEventId = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{64}$/.test(id);
type ThreadRef = [channelId: string, rootId: string, anchor?: string];
type ThreadLayout = {
  main: ThreadRef[];
  side: ThreadRef[];
  sideSelected: string;
  sideOpen: boolean;
};
const validRef = (ref: unknown): ref is ThreadRef =>
  Array.isArray(ref) &&
  (ref.length === 2 || (ref.length === 3 && validEventId(ref[2]))) &&
  validChannelId(ref[0]) &&
  validEventId(ref[1]);
const threadId = (channelId: string, rootId: string) =>
  `thread:${channelId}:${rootId}`;
const refId = ([channelId, rootId]: ThreadRef) => threadId(channelId, rootId);
const readRefs = (refs: unknown): ThreadRef[] =>
  Array.isArray(refs) ? refs.slice(0, MAX_PANE_THREADS).filter(validRef) : [];
const hasThreads = (layout: ThreadLayout) =>
  layout.main.length > 0 || layout.side.length > 0;
/** A layout's threads by id. */
const layoutRefs = (layout: ThreadLayout | undefined) =>
  new Map(
    (["side", "main"] as const).flatMap((pane) =>
      (layout?.[pane] ?? []).map((ref) => [refId(ref), ref] as const),
    ),
  );
function readLayouts(scope: string) {
  const stored = readView<unknown>(scope, THREAD_LAYOUTS, undefined);
  const layouts = new Map<string, ThreadLayout>();
  if (Array.isArray(stored))
    for (const entry of stored.slice(-2 * MAX_LAYOUTS)) {
      if (!Array.isArray(entry) || !validChannelId(entry[0])) continue;
      const layout = entry[1] as Partial<ThreadLayout> | undefined;
      if (typeof layout?.sideOpen !== "boolean") continue;
      const side = readRefs(layout.side);
      // Empty layouts are read too: they keep closed tabs from coming back.
      layouts.set(entry[0], {
        main: readRefs(layout.main),
        side,
        sideSelected:
          typeof layout.sideSelected === "string" ? layout.sideSelected : "",
        sideOpen: side.length ? layout.sideOpen : empty.paneOpen,
      });
    }
  return layouts;
}
/** Each pane keeps its first threads, and the side pane its selected one. */
function layoutOf(
  main: readonly ThreadRef[],
  side: readonly ThreadRef[],
  selected: string,
  sideOpen: boolean,
): ThreadLayout {
  const kept = side.slice(0, MAX_PANE_THREADS);
  const chosen = side.find((ref) => refId(ref) === selected);
  if (chosen && !kept.includes(chosen)) kept[MAX_PANE_THREADS - 1] = chosen;
  return {
    main: main.slice(0, MAX_PANE_THREADS),
    side: kept,
    sideSelected: selectedTabId(selected, kept.map(refId)),
    sideOpen: kept.length ? sideOpen : empty.paneOpen,
  };
}
function threadLayout(state: State): ThreadLayout | undefined {
  const refs = {
    main: new Map<string, ThreadRef>(),
    side: new Map<string, ThreadRef>(),
  };
  let selected = "";
  for (const tab of state.tabs) {
    if (tab.kind !== "thread") continue;
    const rootId = rootOfTab(tab);
    if (!validChannelId(tab.channelId) || !validEventId(rootId)) continue;
    const id = threadId(tab.channelId, rootId);
    const pane = tabPane(tab);
    // Prefer a side copy if provisional coordinates coincide; a thread is
    // saved only once. The normal reader still verifies provisional roots.
    if (pane === "main" && refs.side.has(id)) continue;
    if (pane === "side") refs.main.delete(id);
    const ref: ThreadRef = [tab.channelId, rootId];
    // Without a verified root, keep the original message for the normal
    // reader to resolve. A verified thread reopens at its root instead.
    if (!tab.rootId && tab.messageId !== rootId && validEventId(tab.messageId))
      ref.push(tab.messageId);
    refs[pane].set(id, ref);
    if (pane === "side" && tab.id === state.selected) selected = id;
  }
  if (!refs.main.size && !refs.side.size) return undefined;
  return layoutOf(
    [...refs.main.values()],
    [...refs.side.values()],
    selected,
    state.paneOpen,
  );
}
/** The threads `after` keeps in `before`'s order: a longest common
 * subsequence, so the others are the ones that moved. */
function inOrder(before: readonly string[], after: readonly string[]) {
  const width = after.length + 1;
  const longest = new Array<number>((before.length + 1) * width).fill(0);
  const at = (i: number, j: number) => longest[i * width + j] ?? 0;
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      longest[i * width + j] =
        before[i] === after[j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
  const kept = new Set<string>();
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length)
    if (before[i] === after[j]) {
      kept.add(after[j] as string);
      i++;
      j++;
    } else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  return kept;
}
/** Applies one window's change, from `base` to `mine`, to the layout saved
 * since, which another window on the profile may have changed. Only the
 * threads the change opened, closed or moved are applied, and the side
 * pane's selection and visibility only if it changed them. */
function rebased(
  saved: ThreadLayout,
  base: ThreadLayout | undefined,
  mine: ThreadLayout | undefined,
): ThreadLayout {
  const panes = ["side", "main"] as const;
  const was = layoutRefs(base);
  const now = layoutRefs(mine);
  const stored = layoutRefs(saved);
  const placed = new Set<string>();
  for (const pane of panes) {
    // Reordering within a pane must not pull a neighbour back from the
    // other pane. Only an explicit change of pane can do that.
    const before = (base?.[pane] ?? []).map(refId);
    const after = (mine?.[pane] ?? []).map(refId);
    const here = new Set(saved[pane].map(refId));
    const kept = inOrder(
      before.filter((id) => here.has(id)),
      after.filter((id) => here.has(id)),
    );
    for (const id of after) {
      const crossed = !before.includes(id);
      if (
        !was.has(id) ||
        (stored.has(id) && crossed) ||
        (here.has(id) && !kept.has(id))
      )
        placed.add(id);
    }
  }
  // The saved threads stay where they are, without the ones this change
  // closed or will place.
  const result = { side: [] as ThreadRef[], main: [] as ThreadRef[] };
  const seen = new Set<string>();
  for (const pane of panes)
    for (const ref of saved[pane]) {
      const id = refId(ref);
      if (seen.has(id) || placed.has(id) || (was.has(id) && !now.has(id)))
        continue;
      seen.add(id);
      // New coordinates for a kept thread, such as its verified root's.
      const current = now.get(id);
      result[pane].push(
        current && JSON.stringify(current) !== JSON.stringify(was.get(id))
          ? current
          : ref,
      );
    }
  // An opened or moved thread goes before the next thread this window shows
  // after it, or last.
  for (const pane of panes) {
    const order = mine?.[pane] ?? [];
    const ids = order.map(refId);
    order.forEach((ref, index) => {
      if (!placed.has(ids[index] as string)) return;
      const present = result[pane].map(refId);
      const next = ids.slice(index + 1).find((id) => present.includes(id));
      result[pane].splice(
        next ? present.indexOf(next) : present.length,
        0,
        ref,
      );
    });
  }
  const sideIds = result.side.map(refId);
  const picked = mine?.sideSelected ?? "";
  const choice = picked !== (base?.sideSelected ?? "") ? picked : "";
  const shown = (layout: ThreadLayout | undefined) =>
    !!layout?.side.length && layout.sideOpen;
  return layoutOf(
    result.main,
    result.side,
    [choice, saved.sideSelected, picked].find((id) => sideIds.includes(id)) ??
      "",
    !saved.side.length || (!!mine?.side.length && shown(base) !== shown(mine))
      ? (mine?.sideOpen ?? empty.paneOpen)
      : saved.sideOpen,
  );
}
function restoreLayouts(scope: string, channels: Record<string, State>) {
  const layouts = readLayouts(scope);
  if (!layouts.size) return;
  const names = savedNames(scope);
  const opened = new Map<string, string>();
  for (const [channelId, layout] of layouts) {
    if (!hasThreads(layout)) continue;
    const key = keyOf("messages", channelId);
    const unique = new Map<string, ThreadTab>();
    for (const pane of ["side", "main"] as const)
      for (const [target, root, anchor] of layout[pane]) {
        const id = threadId(target, root);
        if (unique.has(id)) continue;
        // A tab saved before its reader found the root holds only a link's
        // hint, which may name another thread, so it waits for its reader.
        const name = anchor ? undefined : names.get(`${target}:${root}`);
        if (typeof name === "string" && name)
          opened.set(`${target}:${root}`, name);
        unique.set(id, {
          id,
          kind: "thread",
          channelId: target,
          messageId: anchor ?? root,
          pane,
          fromLayout: true,
          name: typeof name === "string" && name ? name : undefined,
        });
      }
    const tabs = [...unique.values()];
    const sideIds = tabs
      .filter((tab) => tab.pane === "side")
      .map(({ id }) => id);
    channels[key] = {
      ...(channels[key] ?? empty),
      tabs,
      selected: sideIds.length
        ? selectedTabId(layout.sideSelected, sideIds)
        : empty.selected,
      paneOpen: layout.sideOpen,
    };
  }
  // Restored tabs are open again, so their names become the newest.
  if (opened.size) {
    for (const [key, name] of opened) {
      names.delete(key);
      names.set(key, name);
    }
    writeNames(scope, names);
  }
}
/** Threads this change renamed, as a reader does when it verifies a tab's
 * root: each old thread id, with that thread's new coordinates. A rename
 * replaces a thread this window no longer shows with one it did not show. */
function verifiedRoots(
  previous: State,
  next: State,
  base: ThreadLayout | undefined,
  mine: ThreadLayout | undefined,
) {
  const was = layoutRefs(base);
  const now = layoutRefs(mine);
  const tabs = new Map(previous.tabs.map((tab) => [tab.id, tab] as const));
  const renames = new Map<string, ThreadRef>();
  for (const tab of next.tabs) {
    const prior = tabs.get(tab.id);
    if (tab.kind !== "thread" || prior?.kind !== "thread") continue;
    const from = threadId(prior.channelId, rootOfTab(prior));
    const to = now.get(threadId(tab.channelId, rootOfTab(tab)));
    if (to && was.has(from) && !now.has(from) && !was.has(refId(to)))
      renames.set(from, to);
  }
  return renames;
}
/** `layout` with each renamed thread at its new coordinates, in its place. */
function renamed(
  layout: ThreadLayout,
  renames: ReadonlyMap<string, ThreadRef>,
): ThreadLayout {
  if (!renames.size) return layout;
  const rename = (ref: ThreadRef) => renames.get(refId(ref)) ?? ref;
  const selected = renames.get(layout.sideSelected);
  return {
    ...layout,
    main: layout.main.map(rename),
    side: layout.side.map(rename),
    sideSelected: selected ? refId(selected) : layout.sideSelected,
  };
}
function saveLayout(scope: string, key: string, previous: State, next: State) {
  if (
    previous.tabs === next.tabs &&
    previous.selected === next.selected &&
    previous.paneOpen === next.paneOpen
  )
    return;
  const [page, channelId] = JSON.parse(key) as [string, string];
  if (page !== "messages" || !validChannelId(channelId)) return;
  const base = threadLayout(previous);
  const mine = threadLayout(next);
  if (JSON.stringify(mine) === JSON.stringify(base)) return;
  const layouts = readLayouts(scope);
  const saved = layouts.get(channelId);
  // Other windows on the profile save here too, so apply only this change.
  // With no saved layout (never saved, or dropped for newer conversations),
  // save this window's. A verified root renames a thread rather than opening
  // one, so it never reopens, moves or selects a tab another window changed.
  const renames = verifiedRoots(previous, next, base, mine);
  const layout = saved
    ? rebased(renamed(saved, renames), base && renamed(base, renames), mine)
    : (mine ?? layoutOf([], [], "", empty.paneOpen));
  layouts.delete(channelId);
  layouts.set(channelId, layout);
  // Empty layouts keep closed tabs closed without pushing out saved tabs.
  const records = [...layouts];
  writeView(scope, THREAD_LAYOUTS, [
    ...records.filter(([, record]) => !hasThreads(record)).slice(-MAX_LAYOUTS),
    ...records.filter(([, record]) => hasThreads(record)).slice(-MAX_LAYOUTS),
  ]);
}
function createTabStore(scope?: string) {
  const owner = { channels: (scope && visitOwners.get(scope)?.channels) || {} };
  const purge = scope ? viewScopePurgeToken(scope) : undefined;
  // A replaced session may still change its own in-memory store. It cannot
  // write view state after replacement or a scope purge, including a leave
  // in another window that cannot reach this window's owner map.
  const currentScope = () =>
    scope && visitOwners.get(scope) === owner ? scope : undefined;
  const durableScope = () => {
    const current = currentScope();
    return current &&
      purge !== undefined &&
      viewScopePurgeToken(current) === purge
      ? current
      : undefined;
  };
  let channels: Record<string, State> = Object.fromEntries(
    Object.entries(owner.channels).map(([key, visits]) => [
      key,
      { ...empty, ...visits },
    ]),
  );
  if (scope) {
    // Restore before the page applies its first visit. A routed or later
    // deliberate selection always wins over a saved one.
    if (purge !== undefined) restoreLayouts(scope, channels);
    visitOwners.set(scope, owner);
    retainTabVisits(scope, forgetVisits);
  }
  const listeners = new Set<() => void>();
  const mounts = new Map<string, number>();
  const shown: OpenThreads = () =>
    Object.values(channels).flatMap((state) =>
      state.tabs.flatMap((tab) =>
        tab.kind === "thread" && rootKnown(tab) ? [nameKey(tab)] : [],
      ),
    );
  return {
    visible: (key: string) => mounts.has(key),
    mount(key: string) {
      mounts.set(key, (mounts.get(key) ?? 0) + 1);
      return () => {
        const remaining = (mounts.get(key) ?? 1) - 1;
        if (remaining) mounts.set(key, remaining);
        else mounts.delete(key);
      };
    },
    prune(ids: ReadonlySet<string>) {
      for (const [key, state] of Object.entries(channels)) {
        const filter = <T>(
          records: Record<string, T> | undefined,
          layout = false,
        ) => {
          if (!records) return records;
          const kept = Object.entries(records).filter(([id]) =>
            ids.has(layout ? id.slice(0, id.lastIndexOf(":")) : id),
          );
          return kept.length === Object.keys(records).length
            ? records
            : Object.fromEntries(kept);
        };
        const routedVisits = filter(state.routedVisits);
        const detailVisits = filter(state.detailVisits);
        const visits = filter(state.visits, true);
        if (
          routedVisits !== state.routedVisits ||
          detailVisits !== state.detailVisits ||
          visits !== state.visits
        )
          this.update(key, (current) => ({
            ...current,
            routedVisits,
            detailVisits,
            visits,
          }));
      }
    },
    /** A thread's saved name, "" once cleared, or undefined if never named. */
    savedName: (tab: ThreadTab) =>
      scope ? readThreadTabName(scope, nameKey(tab)) : undefined,
    /** Saves a name the viewer or an agent gave a verified thread, "" for a
     * clear. A copy that never showed another copy's name changes nothing on
     * screen when cleared, so the change alone can't carry the clear. False
     * when a viewer's name can't be saved: storage refused it, or this store
     * may no longer write. The caller then leaves the tab as it was, so a name
     * never shows that won't come back. */
    saveName(tab: ConversationTab, name: string) {
      if (!scope || tab.kind !== "thread" || !rootKnown(tab)) return true;
      const durable = durableScope();
      return (
        !!durable &&
        saveThreadTabName(durable, nameKey(tab), cleanName(name), shown)
      );
    },
    snapshot: () => channels,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Changes one page's channel workspace. */
    update(key: string, change: (previous: State) => State) {
      const previous = channels[key] ?? empty;
      const changed = change(previous);
      if (changed === previous) return;
      const current = currentScope();
      const durable = durableScope();
      const next = durable
        ? withSavedNames(durable, previous, changed, shown)
        : changed;
      channels = { ...channels, [key]: next };
      if (current)
        owner.channels = {
          ...owner.channels,
          [key]: {
            routedVisits: next.routedVisits,
            detailVisits: next.detailVisits,
          },
        };
      if (durable) saveLayout(durable, key, previous, next);
      for (const listener of listeners) listener();
    },
  };
}
const keyOf = (page: string, channelId: string) =>
  JSON.stringify([page, channelId]);
function storeOf(session: RelaySession) {
  let store = sessions.get(session);
  if (!store) {
    store = createTabStore(session.viewer ? session.scope : undefined);
    sessions.set(session, store);
  }
  return store;
}

/** A blank name restores the tab's automatic title. A tab whose root is not
 * known yet keeps none. */
const named = (tab: ConversationTab, name: string): ConversationTab =>
  tab.kind === "thread" && rootKnown(tab)
    ? { ...tab, name: cleanName(name) || undefined }
    : tab;
/** Whether `tab` shows the thread its id names: its reader found the root, or
 * it opened at the root rather than at a reply a link only placed there. */
export const rootKnown = (tab: Extract<ConversationTab, { kind: "thread" }>) =>
  tab.rootId !== undefined || tab.messageId === rootOfTab(tab);
/** Whether the viewer may rename `tab`: its reader has loaded the thread. A
 * link that names only a reply opens a tab that looks rooted at that reply, so
 * a name given before the load could go to the wrong thread, then lose to the
 * real thread's saved name. Saved names still show before the load, and an
 * agent names a root it read itself, so it needn't wait. */
export const threadLoaded = (
  tab: Extract<ConversationTab, { kind: "thread" }>,
) => tab.rootId !== undefined;
// Until its reader verifies the root, a tab's id holds the root it was opened
// with, before any disambiguating suffix.
export const rootOfTab = (tab: Extract<ConversationTab, { kind: "thread" }>) =>
  tab.rootId ??
  (tab.id.slice(`thread:${tab.channelId}:`.length).split(":")[0] as string);
/** A channel's own thread tabs in its workspace, changed from outside the
 * page. Tabs the viewer opened for other channels' threads are left alone.
 * Opening never moves the viewer's selection or focus, and closing refuses
 * the tab the viewer sees, so no selection needs repair. */
export function channelTabs(session: RelaySession, navigation?: Navigation) {
  const store = storeOf(session);
  const stateOf = (channelId: string) =>
    store.snapshot()[keyOf("messages", channelId)] ?? empty;
  const threads = (channelId: string) => {
    const state = stateOf(channelId);
    const visible = store.visible(keyOf("messages", channelId));
    const tabs = state.tabs.filter(
      (tab) =>
        tab.kind !== "thread" ||
        !tab.fromLayout ||
        (!session.channels.revoked?.(tab.channelId) &&
          session.channels
            .list()
            .channels.some(
              (channel) => channel.id === tab.channelId && !channel.cached,
            )),
    );
    const selected = sideSelection({ ...state, tabs });
    return tabs.flatMap((tab) =>
      tab.kind === "thread" && tab.channelId === channelId
        ? [
            {
              tab,
              root: rootOfTab(tab),
              pane: tabPane(tab),
              name: tab.name,
              shown:
                visible &&
                (tabPane(tab) === "main"
                  ? state.mainSelected === tab.id
                  : state.paneOpen && selected === tab.id),
            },
          ]
        : [],
    );
  };
  return {
    list: (channelId: string) =>
      threads(channelId).map(({ tab: _, ...thread }) => thread),
    /** The channel's existing details tab, opened after navigation permits entry. */
    openSettings(channelId: string, focusRequest: string) {
      store.update(keyOf("messages", channelId), (state) => ({
        ...state,
        settings: {
          ...(state.settings ?? { id: crypto.randomUUID(), channelId }),
          focusRequest,
        },
        selected: "settings",
        paneOpen: true,
      }));
    },
    /** Opens thread `rootId` of `channelId` in its workspace; false when it
     * already has a tab there. */
    open(channelId: string, rootId: string) {
      const channel = session.channels
        .list()
        .channels.find((item) => item.id === channelId);
      if (
        !channel ||
        (channel.readOnly && channel.viewerRole !== "guest") ||
        channel.archived ||
        channel.cached
      )
        throw new Error("Your owner cannot open threads in this channel.");
      if (threads(channelId).some((thread) => thread.root === rootId))
        return false;
      store.update(keyOf("messages", channelId), (state) => {
        // Solo chats have no main tab workspace.
        const pane = channel.channelType === "solo" ? "side" : threadTabPane();
        const opened = withThread(
          state,
          channelId,
          rootId,
          rootId,
          undefined,
          pane,
        );
        return {
          ...opened,
          selected: sideSelection(state) || state.selected,
          mainSelected: state.mainSelected,
          paneOpen:
            pane === "side" && sideEmpty(state) ? false : state.paneOpen,
        };
      });
      return true;
    },
    close(channelId: string, rootId: string): "closed" | "missing" | "shown" {
      const thread = threads(channelId).find((item) => item.root === rootId);
      if (!thread) return "missing";
      if (thread.shown) return "shown";
      const visits = Object.entries(
        stateOf(channelId).routedVisits ?? {},
      ).flatMap(([id, visit]) =>
        visit.channelId === channelId && visit.rootId === rootId ? [id] : [],
      );
      store.update(keyOf("messages", channelId), (state) => ({
        ...state,
        tabs: state.tabs.filter((tab) => tab !== thread.tab),
      }));
      // Exact session-owned visit IDs cannot retire a different scope. Inactive
      // close preserves the current destination and its presentation authority.
      if (navigation) {
        navigation.dismiss(visits, navigation.snapshot().entry.target);
        const retained = navigation.snapshot().retainedVisits;
        if (retained) store.prune(new Set(retained));
      }
      return "closed";
    },
    /** Names thread `rootId`'s tab; an empty name restores its automatic
     * title. A link's tab whose reader hasn't found its root yet is
     * "loading" and takes no name; one that can't be saved is "unsaved" and
     * keeps the name it had. */
    rename(
      channelId: string,
      rootId: string,
      name: string,
    ): "renamed" | "missing" | "loading" | "unsaved" {
      const matches = threads(channelId).filter((item) => item.root === rootId);
      const thread = matches.find((item) => rootKnown(item.tab));
      if (!thread) return matches.length > 0 ? "loading" : "missing";
      if (!store.saveName(thread.tab, name)) return "unsaved";
      store.update(keyOf("messages", channelId), (state) => ({
        ...state,
        tabs: state.tabs.map((tab) =>
          tab === thread.tab ? named(tab, name) : tab,
        ),
      }));
      return "renamed";
    },
  };
}

/** No credentials, page callbacks, or DOM elements are retained. */
export function useChannelTabState(
  session: RelaySession,
  channelId: string | undefined,
  page = "messages",
  navigation?: Navigation,
  cached = false,
) {
  const store = storeOf(session);
  const key = keyOf(page, channelId ?? "");
  // Entering a visit records navigation history even when the panes do
  // not change. Only subscribe the workspace to what it displays. Actions
  // still read the latest visits directly from the store.
  const readTabs = useMemo(() => {
    let previous: ReturnType<typeof paneState> | undefined;
    return () => {
      const next = store.snapshot()[key] ?? empty;
      if (
        previous &&
        previous.entries === next.entries &&
        previous.mainEntries === next.mainEntries &&
        previous.tabs === next.tabs &&
        previous.selected === next.selected &&
        previous.mainSelected === next.mainSelected &&
        previous.paneOpen === next.paneOpen &&
        previous.thread === next.thread &&
        previous.settings === next.settings &&
        previous.sidePanel === next.sidePanel &&
        previous.sideDrawer === next.sideDrawer
      )
        return previous;
      previous = paneState(next);
      return previous;
    };
  }, [store, key]);
  const state = useSyncExternalStore(store.subscribe, readTabs);
  useLayoutEffect(() => {
    if (!navigation?.snapshot().retainedVisits) return;
    const prune = () => {
      const retained = navigation.snapshot().retainedVisits;
      if (retained) store.prune(new Set(retained));
    };
    prune();
    return navigation.subscribe(prune);
  }, [navigation, store]);
  const snapshot = store.snapshot;
  const presented = useRef<{
    session: RelaySession;
    cached: boolean;
    key: string;
  }>(undefined);
  useLayoutEffect(() => {
    const previous = presented.current;
    presented.current = { session, cached, key };
    // The workspace stays mounted during cached-to-live hydration, but data
    // sessions (and their callbacks/editors) do not. Reopen only declarative
    // Settings intent against the live session, never across an account,
    // community, channel or deliberate workspace reset.
    if (
      !previous?.cached ||
      cached ||
      previous.session === session ||
      previous.key !== key ||
      !session.viewer ||
      !session.scope ||
      previous.session.viewer !== session.viewer ||
      previous.session.scope !== session.scope
    )
      return;
    const prior = storeOf(previous.session).snapshot()[key];
    const settings = prior?.settings;
    if (!settings) return;
    store.update(key, (state) =>
      state.settings
        ? state
        : {
            ...state,
            settings: {
              id: crypto.randomUUID(),
              channelId: settings.channelId,
            },
            ...(prior.selected === "settings"
              ? { selected: "settings", paneOpen: prior.paneOpen }
              : // Settings retained behind a hidden pane must not become
                // the only tab of a pane that opens over the conversation.
                !prior.paneOpen && sideEmpty(state)
                ? { paneOpen: false }
                : {}),
          },
    );
  }, [session, store, key, cached]);
  // Retain descriptors across navigation, but protect only a mounted workspace.
  useLayoutEffect(() => store.mount(key), [key, store]);
  const update = useCallback(
    (change: (previous: State) => State) => store.update(key, change),
    [key, store],
  );
  const setEntries = useCallback(
    (entries: PanelOpening[]) =>
      update((s) => {
        // A closed panel tab forgets its pane.
        const ids = new Set(entries.map(panelTabId));
        const mainEntries = s.mainEntries?.filter((id) => ids.has(id));
        return {
          ...s,
          entries,
          mainEntries: mainEntries?.length ? mainEntries : undefined,
        };
      }),
    [update],
  );
  const setTabs = useCallback(
    (change: (tabs: ConversationTab[]) => ConversationTab[]) =>
      update((s) => ({ ...s, tabs: change(s.tabs) })),
    [update],
  );
  // Opening and selection are one channel-store update. The caller owns
  // current access/visit checks; no navigation request is retained here.
  const openThreadTab = useCallback(
    (
      channelId: string,
      messageId: string,
      rootId: string,
      intent?: ThreadIntent,
      pane: TabPane = threadTabPane(),
      unreadSince?: number,
    ) =>
      update((state) =>
        withThread(
          state,
          channelId,
          messageId,
          rootId,
          intent,
          pane,
          true,
          false,
          unreadSince,
        ),
      ),
    [update],
  );
  // An action that starts a new visit (opening a thread) captures the current
  // one first, before it changes any selection.
  const leaveVisit = useCallback(
    () =>
      update((state) =>
        state.visit && !state.left
          ? { ...state, visits: remember(state), left: true }
          : state,
      ),
    [update],
  );
  // A hint addressed an existing tab, but its verified reader rejected that
  // ancestry. Preserve its editor and let a provisional tab resolve the link.
  const divertThread = useCallback(
    (id: string, requested: string, kept: string) =>
      update((state) => {
        const tab = state.tabs.find((item) => item.id === id);
        if (tab?.kind !== "thread" || tab.messageId !== requested) return state;
        const visible =
          tabPane(tab) === "main"
            ? state.mainSelected === id
            : state.selected === id && state.paneOpen;
        const restored = {
          ...state,
          tabs: state.tabs.map((item) =>
            item === tab ? { ...tab, messageId: kept } : item,
          ),
        };
        const next = withThread(
          restored,
          tab.channelId,
          requested,
          requested,
          "select",
          tabPane(tab),
        );
        return visible
          ? next
          : { ...next, ...snapshotOf(state), paneOpen: state.paneOpen };
      }),
    [update],
  );
  // Apply one history visit once. Thread visits select their thread; other
  // visits restore the tabs they last had. Nothing is ever closed. A layer
  // read over a thread tab the visit doesn't name selects that `host` last,
  // in the pane it is in, reopening it if gone. The host is never recorded
  // as the visit's thread, so closing its tab retires no visit.
  const enterVisit = useCallback(
    (
      visit: string,
      routed?: {
        channelId: string;
        messageId: string;
        rootId: string;
        pane?: TabPane | undefined;
        /** Open its tab behind the selection the person has since chosen. */
        behind?: boolean | undefined;
      },
      /** A new visit keeps the current selection instead of the conversation. */
      keep = false,
      detail?: { channelId: string; target: string },
      host?: { channelId: string; messageId: string; rootId: string },
    ) =>
      update((state) => {
        if (state.visit === visit) return state;
        const retained =
          state.routedVisits?.[visit.slice(0, -":thread".length)];
        // Reconstruct the same address without downgrading its verified root
        // to the route hint while the successor reader is still resolving.
        const thread =
          routed &&
          retained?.channelId === routed.channelId &&
          retained.messageId === routed.messageId
            ? { ...routed, rootId: retained.rootId }
            : routed;
        const visits = state.left ? state.visits : remember(state);
        const next: State = {
          ...state,
          visit,
          visits,
          left: false,
          detailVisits: detail
            ? {
                ...state.detailVisits,
                [visit.slice(0, -":detail".length)]: detail,
              }
            : state.detailVisits,
          routedVisits:
            thread && visit.endsWith(":thread")
              ? {
                  ...state.routedVisits,
                  [visit.slice(0, -":thread".length)]: {
                    channelId: thread.channelId,
                    messageId: thread.messageId,
                    rootId: thread.rootId,
                  },
                }
              : state.routedVisits,
        };
        const saved = visits?.[visit];
        const entered = thread
          ? withThread(
              next,
              thread.channelId,
              thread.messageId,
              thread.rootId,
              "select",
              thread.pane ?? threadTabPane(),
              false,
              !!detail && thread.pane === "main",
            )
          : saved
            ? { ...next, ...saved }
            : keep || host
              ? next
              : { ...next, mainSelected: undefined };
        if (routed?.behind)
          return {
            ...entered,
            // The side tab shown now, which may be a fallback for a selection
            // that is gone.
            selected: sideSelection(state) || state.selected,
            mainSelected: state.mainSelected,
            paneOpen:
              (thread?.pane ?? threadTabPane()) === "side" && sideEmpty(state)
                ? false
                : state.paneOpen,
          };
        return host
          ? withThread(
              entered,
              host.channelId,
              host.messageId,
              host.rootId,
              "select",
              threadTabPane(),
            )
          : entered;
      }),
    [update],
  );
  // Relocate one tab to a position within a pane's own order. The tab's
  // identity and mounted content are unchanged; only placement moves.
  const moveTab = useCallback(
    (id: string, pane: TabPane, index: number) =>
      update((state) => {
        const moving = state.tabs.find((tab) => tab.id === id);
        if (moving?.kind !== "thread") return state;
        const rest = state.tabs.filter((tab) => tab.id !== id);
        const inPane = rest.filter((tab) => tabPane(tab) === pane);
        const before = inPane[Math.max(0, index)];
        const placed = { ...moving, pane };
        const at = before ? rest.indexOf(before) : rest.length;
        const tabs = [...rest.slice(0, at), placed, ...rest.slice(at)];
        const left = tabPane(moving) !== pane;
        return {
          ...state,
          tabs,
          ...(pane === "main"
            ? {
                mainSelected: id,
                ...(left && state.selected === id ? { selected: "" } : {}),
              }
            : {
                selected: id,
                paneOpen: true,
                ...(left && state.mainSelected === id
                  ? { mainSelected: undefined }
                  : {}),
              }),
        };
      }),
    [update],
  );
  // A panel tab keeps its place in the entry list; only its pane changes.
  const moveEntry = useCallback(
    (id: string, pane: TabPane) =>
      update((state) => {
        const entry = state.entries.find((item) => panelTabId(item) === id);
        if (!entry) return state;
        const left = entryPane(state.mainEntries, entry) !== pane;
        const others = (state.mainEntries ?? []).filter((item) => item !== id);
        const placed = pane === "main" ? [...others, id] : others;
        const mainEntries = placed.length ? placed : undefined;
        return {
          ...state,
          mainEntries,
          ...(pane === "main"
            ? {
                mainSelected: id,
                // The side pane shows its next tab instead.
                ...(left && state.selected === id
                  ? { selected: sideSelection({ ...state, mainEntries }) }
                  : {}),
              }
            : {
                selected: id,
                paneOpen: true,
                ...(left && state.mainSelected === id
                  ? { mainSelected: undefined }
                  : {}),
              }),
        };
      }),
    [update],
  );
  // Once a reader verifies its root, a tab opened from a wrong hint merges
  // into the tab already holding that thread instead of duplicating it.
  const resolveThreadRoot = useCallback(
    (id: string, rootId: string) =>
      update((previous) => {
        let state = previous;
        const tab = state.tabs.find((item) => item.id === id);
        if (tab?.kind !== "thread") return state;
        // A link's root is a hint. Retire visits under the verified thread,
        // without also retiring visits to a different thread named by that hint.
        if (
          Object.values(state.routedVisits ?? {}).some(
            (visit) =>
              visit.channelId === tab.channelId &&
              visit.messageId === tab.messageId &&
              visit.rootId !== rootId,
          )
        ) {
          state = {
            ...state,
            routedVisits: Object.fromEntries(
              Object.entries(state.routedVisits ?? {}).map(([id, visit]) => [
                id,
                visit.channelId === tab.channelId &&
                visit.messageId === tab.messageId
                  ? { ...visit, rootId }
                  : visit,
              ]),
            ),
          };
        }
        if (tab.rootId === rootId) return state;
        const owner = state.tabs.find(
          (item) =>
            item.kind === "thread" &&
            item !== tab &&
            item.channelId === tab.channelId &&
            (item.rootId
              ? item.rootId === rootId
              : item.id === `thread:${tab.channelId}:${rootId}`),
        );
        if (owner?.kind !== "thread")
          return {
            ...state,
            tabs: state.tabs.map((item) =>
              item === tab ? { ...tab, rootId } : item,
            ),
          };
        const selected =
          tabPane(tab) === "main"
            ? state.mainSelected === tab.id
            : state.selected === tab.id;
        // Late identity evidence deduplicates, never overrides newer selection
        // or retargets another reader after the user has left this provisional tab.
        const foreground =
          selected && (tabPane(tab) === "main" || state.paneOpen);
        // A name given to the tab, or saved for it since by another copy,
        // survives an owner never named. A link's hint has none to give.
        // withSavedNames already drops a name from an unverified tab; this
        // keeps a background merge from reading one in the first place.
        const saved =
          foreground || rootKnown(owner) ? store.savedName(owner) : undefined;
        const name =
          owner.name ??
          ((saved ??
            (rootKnown(tab)
              ? (store.savedName(tab) ?? tab.name)
              : undefined)) ||
            undefined);
        const merged = foreground
          ? { ...owner, messageId: tab.messageId, rootId, name }
          : { ...owner, name };
        const tabs = state.tabs
          .filter((item) => item !== tab)
          .map((item) => (item === owner ? merged : item));
        if (!foreground)
          return {
            ...state,
            tabs,
            ...(selected
              ? { selected: tabPane(owner) === "side" ? owner.id : "" }
              : {}),
          };
        return tabPane(merged) === "main"
          ? {
              ...state,
              tabs,
              mainSelected: merged.id,
              ...(state.selected === tab.id ? { selected: "" } : {}),
            }
          : {
              ...state,
              tabs,
              selected: merged.id,
              paneOpen: true,
              ...(state.mainSelected === tab.id
                ? { mainSelected: undefined }
                : {}),
            };
      }),
    [store, update],
  );
  const selectMain = useCallback(
    (mainSelected: string | undefined) =>
      update((s) =>
        s.mainSelected === mainSelected ? s : { ...s, mainSelected },
      ),
    [update],
  );
  const select = useCallback(
    (selected: string) =>
      update((s) => ({
        ...s,
        selected,
        ...(selected ? { paneOpen: true } : {}),
      })),
    [update],
  );
  const setThread = useCallback(
    (thread: State["thread"]) =>
      update((s) =>
        s.thread?.channelId === thread?.channelId &&
        s.thread?.messageId === thread?.messageId
          ? s
          : { ...s, thread },
      ),
    [update],
  );
  const setSettings = useCallback(
    (settings: { channelId: string | undefined } | undefined) =>
      update((s) => ({
        ...s,
        settings: settings
          ? s.settings && s.settings.channelId === settings.channelId
            ? s.settings
            : { ...settings, id: crypto.randomUUID() }
          : undefined,
        ...(settings ? { selected: "settings", paneOpen: true } : {}),
      })),
    [update],
  );
  /** Closes this channel's tabs in both panes, except `keep` if given, which
   * stays open and selected. */
  const closeTabs = useCallback(
    (keep?: string) =>
      update((s) => {
        const tab = s.tabs.find((item) => item.id === keep);
        const entry = s.entries.find((item) => panelTabId(item) === keep);
        const settings = keep === "settings" ? s.settings : undefined;
        const main =
          (!!tab && tabPane(tab) === "main") ||
          (!!entry && entryPane(s.mainEntries, entry) === "main");
        // The channel conversation is not stored: keeping it closes them all.
        const side = !main && !!(tab || entry || settings);
        return {
          ...s,
          entries: entry ? [entry] : [],
          mainEntries: entry && main ? [panelTabId(entry)] : undefined,
          tabs: tab ? [tab] : [],
          selected: (side && keep) || "",
          mainSelected: main ? keep : undefined,
          // A launcher's side panel is not a tab, so a pane showing one stays.
          paneOpen: side || (s.paneOpen && !!s.sidePanel),
          thread: undefined,
          settings,
        };
      }),
    [update],
  );
  const setPaneOpen = useCallback(
    (paneOpen: boolean) => update((s) => ({ ...s, paneOpen })),
    [update],
  );
  // Select an open thread's tab in the pane it is in, asking nothing of it.
  const selectThread = useCallback(
    (channelId: string, rootId: string) =>
      update((s) => {
        const tab = threadTab(s.tabs, channelId, rootId);
        if (!tab) return s;
        return tabPane(tab) === "main"
          ? { ...s, mainSelected: tab.id }
          : { ...s, selected: tab.id, paneOpen: true };
      }),
    [update],
  );
  // Only visits whose address selected this thread are retired. A channel
  // visit that happened to keep its tab visible remains a real destination.
  const threadVisits = useCallback(
    (channelId: string, rootId: string) => {
      const state = snapshot()[key] ?? empty;
      return Object.entries(state.routedVisits ?? {}).flatMap(
        ([visit, thread]) =>
          thread.channelId === channelId && thread.rootId === rootId
            ? [visit]
            : [],
      );
    },
    [key, snapshot],
  );
  const detailVisits = useCallback(
    (channelId: string, target: string) => {
      const profile = profilePanelKey(target) ?? profileActivityViewKey(target);
      const address = profile ? profileHistoryBase(target) : target;
      return Object.entries(snapshot()[key]?.detailVisits ?? {}).flatMap(
        ([id, detail]) =>
          detail.channelId === channelId &&
          (profile ? profileHistoryBase(detail.target) : detail.target) ===
            address
            ? [id]
            : [],
      );
    },
    [key, snapshot],
  );
  /** False when the name can't be saved, leaving the tab as it was. */
  const renameTab = useCallback(
    (id: string, name: string) => {
      const tab = store.snapshot()[key]?.tabs.find((item) => item.id === id);
      if (!tab || !store.saveName(tab, name)) return false;
      update((s) => ({
        ...s,
        tabs: s.tabs.map((item) => (item.id === id ? named(item, name) : item)),
      }));
      return true;
    },
    [key, store, update],
  );
  const setSidePanel = useCallback(
    (sidePanel: boolean) =>
      update((s) => (!!s.sidePanel === sidePanel ? s : { ...s, sidePanel })),
    [update],
  );
  const setSideDrawer = useCallback(
    (sideDrawer: ChannelDrawerOpening | undefined) =>
      update((s) => (s.sideDrawer === sideDrawer ? s : { ...s, sideDrawer })),
    [update],
  );
  const getEntries = useCallback(
    () => snapshot()[key]?.entries ?? empty.entries,
    [key, snapshot],
  );
  // Selection reads stay synchronous and stable for navigation handoff effects.
  const getSelected = useCallback(
    () => snapshot()[key]?.selected ?? empty.selected,
    [key, snapshot],
  );
  const getMainSelected = useCallback(
    () => snapshot()[key]?.mainSelected,
    [key, snapshot],
  );
  const getSelection = useCallback(
    () => selectionOf(snapshot()[key] ?? empty),
    [key, snapshot],
  );
  // Workspace callbacks list this object as a dependency; a fresh object per
  // render would recreate them and re-render every memoized message row.
  return useMemo(
    () => ({
      ...state,
      storeKey: key,
      selection: selectionOf(state),
      // Synchronous actions need the selection before React rerenders.
      getEntries,
      getSelected,
      getMainSelected,
      getSelection,
      threadVisits,
      detailVisits,
      setEntries,
      setTabs,
      openThreadTab,
      moveTab,
      moveEntry,
      resolveThreadRoot,
      divertThread,
      enterVisit,
      leaveVisit,
      selectMain,
      select,
      setThread,
      setSettings,
      setPaneOpen,
      selectThread,
      setSidePanel,
      setSideDrawer,
      renameTab,
      closeTabs,
    }),
    [
      state,
      getEntries,
      key,
      getSelected,
      getMainSelected,
      getSelection,
      threadVisits,
      detailVisits,
      setEntries,
      setTabs,
      openThreadTab,
      moveTab,
      moveEntry,
      resolveThreadRoot,
      divertThread,
      enterVisit,
      leaveVisit,
      selectMain,
      select,
      setThread,
      setSettings,
      setPaneOpen,
      selectThread,
      setSidePanel,
      setSideDrawer,
      renameTab,
      closeTabs,
    ],
  );
}
