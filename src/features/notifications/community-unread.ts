import type { Communities } from "../communities/service";
import { communityDestination } from "../communities/destination";
import type { RelayData } from "../relay/service";
import type { ChannelSummary } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { viewerMember } from "../relay/membership";
import { rowAttention, rowUnread } from "../relay/unread";
import type { ReadTarget } from "../relay/read-state-model";
import type { OpenTarget } from "../navigation/targets";
import type { ActivityState } from "../relay/activity-store";
import type { ActivityTarget, ActivityTotals } from "../relay/activity-api";

/** Notification gates: only conversations they allow count as unread. */
export type UnreadGates = Readonly<{
  allows(target: OpenTarget): boolean;
  subscribe(listener: () => void): () => void;
}>;

/** One community's unread, as its sidebar rows show it. `attention` counts
 * the rows' mentions, DMs and followed-thread replies. */
export type CommunityUnread = Readonly<{ unread: boolean; attention: number }>;

/** Where the relay's mention total stops counting. */
const MENTION_TOTAL_MAX = 99;

const LOADED = new Set<ActivityState["status"]>(["ready", "stale"]);

/** A community's unread from the relay's `/buzz/v1` totals, once its list has
 * loaded: attention is DMs, solo chats, thread rows and mentions summed, and
 * channels alone only make it unread. */
export function relayCommunityUnread(
  state: ActivityState,
): CommunityUnread | undefined {
  const { totals } = state;
  if (!totals || !LOADED.has(state.status)) return;
  const attention = totals.dm + totals.solo + totals.thread + totals.mention;
  return { unread: attention + totals.channel > 0, attention };
}

/** Whether an unread DM, solo chat or thread row counts a mention. A read row
 * does not: its mention can be newer than what was read. */
function rowCounts(
  rows: ActivityState["rows"],
  { channelId, rootId }: ActivityTarget,
) {
  // A solo chat made into a channel can leave its old row beside the new one.
  if (!rootId && rows.has(`channel:${channelId}`)) return false;
  const row = rootId
    ? rows.get(`thread:${rootId}`)
    : (rows.get(`dm:${channelId}`) ?? rows.get(`solo:${channelId}`));
  return !!row?.unread;
}

/** The mentions that count besides the rows. Without a gate that is the
 * relay's total less the ones a row counts, so one whose message is not held
 * still counts. With a gate only the ones known to be in `channelIds` do. Ones
 * in `unplaced` channels are treated as if their message were not held. */
function mentionsBeside(
  rows: ActivityState["rows"],
  scopes: readonly (ActivityTarget | undefined)[],
  channelIds: ReadonlyMap<string, unknown>,
  unplaced: ReadonlySet<string>,
  total: number,
  gated: boolean,
): number {
  let inRows = 0;
  let beside = 0;
  for (const scope of scopes) {
    if (!scope || !channelIds.has(scope.channelId)) continue;
    if (unplaced.has(scope.channelId)) continue;
    if (rowCounts(rows, scope)) inRows++;
    else beside++;
  }
  // Past where the total stops, only mentions known to count add to it.
  const most =
    total < MENTION_TOTAL_MAX ? total : Math.max(total, inRows + beside);
  return gated ? Math.min(beside, most) : Math.max(0, most - inRows);
}

/** The relay's totals for `channelIds` alone, counted from its rows. Its
 * mention total names no conversation, so it is left out. */
function totalsWithin(
  rows: ActivityState["rows"],
  channelIds: ReadonlyMap<string, unknown>,
  hidden: ReadonlySet<string>,
  limit: ActivityTotals,
): ActivityTotals {
  const totals = { channel: 0, dm: 0, solo: 0, thread: 0, mention: 0 };
  // Hidden DMs retain unread rows. Before visibility arrives, the relay's
  // whole-list totals still bound how many rows of each kind can count.
  for (const { unread, channelId, kind } of rows.values())
    if (
      unread &&
      channelIds.has(channelId) &&
      !hidden.has(channelId) &&
      totals[kind] < limit[kind]
    )
      totals[kind]++;
  return totals;
}

/** What the relay's totals publish while its list has loaded, or `undefined`
 * to leave it to the NIP-RS count. A stale list an observer waits on
 * (`known`) publishes unknown instead of a count that may be old. `count`
 * reads the unread from the list's state. */
function relayPublication(
  session: RelaySession,
  known: boolean,
  count: (state: ActivityState) => CommunityUnread | undefined,
): { value: CommunityUnread | undefined } | undefined {
  if (session.relayActivity?.mode !== "on") return;
  if (session.relayActivity.carried === false) return;
  const state = session.relayActivity.snapshot();
  const counted = count(state);
  return (
    counted && {
      value: known && state.status === "stale" ? undefined : counted,
    }
  );
}

/** Observes one community session's existing unread evidence, never a new read
 * owner. `publish` gets `undefined` until confirmed mutes are known, so an
 * unknown community never reads as all read. With `known`, it also gets
 * `undefined` while the session's live connection is not up (HTTP reads can
 * still succeed without it), while its unread is stale (its connection dropped
 * and no fresh evidence has arrived since, which the reconnect's read or a newly
 * arrived event provides) or no counted channel has observed evidence; channels without it are left out of the count.
 * Its second argument says whether a repair has sampled every counted channel
 * with evidence, so nothing older is still on its way. */
export function observeCommunityUnread(
  session: RelaySession,
  viewer: string,
  communityOrigin: string,
  publish: (state: CommunityUnread | undefined, sampled?: boolean) => void,
  gates?: UnreadGates,
  {
    known = false,
    excludeMuted = false,
  }: Readonly<{
    known?: boolean;
    /** The Dock dot excludes muted rows, even those marked unread. */
    excludeMuted?: boolean;
  }> = {},
) {
  let closed = false;
  type Watch = {
    id: string;
    stop: () => void;
    target: ReadTarget;
    unread: boolean;
    attention: number;
    observed: boolean;
    unsampled: boolean;
    stale: boolean;
  };
  const channels = new Map<string, Watch>();
  let watches: Watch[] = [];
  const dms = new Set<string>();
  const solos = new Set<string>();
  const scope = { viewer, communityOrigin };
  let mutedList: readonly string[] | undefined;
  let muted: ReadonlySet<string> = new Set();
  // Each watch holds its own contribution, so one channel's change adjusts the
  // totals instead of walking every channel. `current` is false while a watch's
  // contribution may predate a change that notified no channel (mutes, DMs,
  // connection state); the next full pass settles it.
  let unreadCount = 0;
  let attentionTotal = 0;
  let observedCount = 0;
  let unsampledCount = 0;
  let staleCount = 0;
  let current = false;
  // Whether a gate leaves out a conversation the relay's totals include.
  let gated = false;
  // Every watch hears each relay change, so one count serves them all. Reset
  // when `gated`, `dms` or `hidden` changes.
  let relayCount:
    | {
        state: ActivityState;
        watches: Watch[];
        /** A mention's message can arrive without a new state. */
        revision: number | undefined;
        value: CommunityUnread | undefined;
      }
    | undefined;
  const visibility =
    gates && session.relayActivity?.mode === "on"
      ? session.channelLifecycle
      : undefined;
  let hidden = new Set(visibility?.snapshot().hidden);
  const countRelay = (state: ActivityState) => {
    const { totals, mentions } = state;
    if (!totals) return;
    const revision = mentions?.length
      ? session.relayActivity?.eventsRevision()
      : undefined;
    if (
      relayCount?.state !== state ||
      relayCount.watches !== watches ||
      relayCount.revision !== revision
    ) {
      const scopes = (mentions ?? []).map((id) =>
        session.relayActivity?.messageScope(id),
      );
      const inHidden = scopes.filter(
        (scope) => scope && hidden.has(scope.channelId),
      ).length;
      // The relay names mentions in hidden DMs but leaves them out of its total.
      // A difference the known hidden DMs don't explain could be any DM.
      const unplaced =
        scopes.length - inHidden === totals.mention ? hidden : dms;
      const mention = mentionsBeside(
        state.rows,
        scopes,
        channels,
        unplaced,
        totals.mention,
        gated,
      );
      const within = gated
        ? totalsWithin(state.rows, channels, hidden, totals)
        : totals;
      relayCount = {
        state,
        watches,
        revision,
        value: relayCommunityUnread({
          ...state,
          totals: { ...within, mention },
        }),
      };
    }
    return relayCount.value;
  };
  const recount = (watch: Watch) => {
    const snapshot = session.unread.snapshot(watch.target);
    const stale = known && snapshot.freshness === "stale";
    const counted = !stale && (!known || snapshot.coverage === "observed");
    const isMuted = muted.has(watch.id);
    const unread =
      counted &&
      !(excludeMuted && isMuted) &&
      rowUnread(snapshot, dms.has(watch.id), isMuted);
    const attention = counted
      ? rowAttention(
          snapshot,
          dms.has(watch.id) || solos.has(watch.id),
          isMuted,
        )
      : 0;
    const observed = known && counted;
    const unsampled = observed && !snapshot.sampled;
    if (watch.unread !== unread) unreadCount += unread ? 1 : -1;
    attentionTotal += attention - watch.attention;
    if (watch.observed !== observed) observedCount += observed ? 1 : -1;
    if (watch.unsampled !== unsampled) unsampledCount += unsampled ? 1 : -1;
    if (watch.stale !== stale) staleCount += stale ? 1 : -1;
    watch.unread = unread;
    watch.attention = attention;
    watch.observed = observed;
    watch.unsampled = unsampled;
    watch.stale = stale;
  };
  const uncount = (watch: Watch) => {
    if (watch.unread) unreadCount--;
    attentionTotal -= watch.attention;
    if (watch.observed) observedCount--;
    if (watch.unsampled) unsampledCount--;
    if (watch.stale) staleCount--;
  };
  const unavailable = (status: string) =>
    (status !== "ready" && status !== "unsupported") ||
    (known && session.live.snapshot().status !== "connected");
  const emit = () => {
    if (known && (staleCount || !observedCount)) return publish(undefined);
    publish(
      { unread: unreadCount > 0, attention: attentionTotal },
      known && !unsampledCount,
    );
  };
  const changed = () => {
    if (closed) return;
    const preferences = session.sidebarPreferences.snapshot();
    if (unavailable(preferences.status)) {
      current = false;
      return publish(undefined);
    }
    // The relay's totals decide while its list has loaded. The watches'
    // contributions aren't kept then, so `current` stays false and every
    // channel's change comes back here.
    const relay = relayPublication(session, known, countRelay);
    if (relay) {
      current = false;
      return publish(relay.value, known);
    }
    if (preferences.data?.muted !== mutedList) {
      mutedList = preferences.data?.muted;
      muted = new Set(mutedList ?? []);
    }
    for (let i = 0; i < watches.length; i++) recount(watches[i] as Watch);
    current = true;
    emit();
  };
  const channelChanged = (watch: Watch) => {
    if (closed || channels.get(watch.id) !== watch) return;
    const preferences = session.sidebarPreferences.snapshot();
    if (
      !current ||
      unavailable(preferences.status) ||
      preferences.data?.muted !== mutedList
    )
      return changed();
    recount(watch);
    emit();
  };
  // A roster publishes on every message, but only the changed row is a new
  // object, so the rest keep their row checks. Plugin gates are live
  // callbacks, so they are asked on every pass.
  const rowEligibility = new WeakMap<ChannelSummary, boolean>();
  const eligible = (channel: ChannelSummary) => {
    let row = rowEligibility.get(channel);
    if (row === undefined) {
      row =
        !channel.huddle &&
        !channel.metadataPending &&
        !channel.archived &&
        (channel.channelType === "dm" || !channel.hidden) &&
        viewerMember(channel, viewer);
      rowEligibility.set(channel, row);
    }
    return row;
  };
  const allowed = (channelId: string) =>
    !gates ||
    gates.allows({ version: 1, kind: "conversation", scope, channelId });
  const roster = () => {
    if (closed) return;
    const ids = new Set<string>();
    let typesChanged = false;
    const wasGated = gated;
    gated = false;
    for (const channel of session.channels.list().channels) {
      if (!eligible(channel)) continue;
      if (!allowed(channel.id)) {
        gated = true;
        continue;
      }
      if (channel.channelType === "dm") {
        if (!dms.has(channel.id)) {
          dms.add(channel.id);
          typesChanged = true;
        }
      } else if (dms.delete(channel.id)) typesChanged = true;
      if (channel.channelType === "solo") {
        if (!solos.has(channel.id)) {
          solos.add(channel.id);
          typesChanged = true;
        }
      } else if (solos.delete(channel.id)) typesChanged = true;
      ids.add(channel.id);
    }
    let membership = false;
    for (const [id, watch] of channels) {
      if (ids.has(id)) continue;
      watch.stop();
      uncount(watch);
      channels.delete(id);
      dms.delete(id);
      solos.delete(id);
      membership = true;
    }
    for (const channelId of ids)
      if (!channels.has(channelId)) {
        const target: ReadTarget = { kind: "channel", channelId };
        const watch: Watch = {
          id: channelId,
          stop: () => {},
          target,
          unread: false,
          attention: 0,
          observed: false,
          unsampled: false,
          stale: false,
        };
        watch.stop = session.unread.subscribe(target, () =>
          channelChanged(watch),
        );
        channels.set(channelId, watch);
        membership = true;
      }
    if (membership) watches = [...channels.values()];
    if (typesChanged || gated !== wasGated) relayCount = undefined;
    if (membership || typesChanged || gated !== wasGated || !current) changed();
  };
  const stopVisibility = visibility?.subscribe(() => {
    const ids = visibility.snapshot().hidden;
    if (ids.length === hidden.size && ids.every((id) => hidden.has(id))) return;
    hidden = new Set(ids);
    relayCount = undefined;
    if (!current) changed();
  });
  const stopPreferences = session.sidebarPreferences.subscribe(changed);
  const stopRoster = session.channels.subscribeList(roster, { traffic: false });
  const stopGates = gates?.subscribe(roster) ?? (() => {});
  const stopLive = known ? session.live.subscribe(changed) : () => {};
  const stopRelay =
    session.relayActivity?.mode === "on"
      ? session.relayActivity.subscribe(changed)
      : () => {};
  roster();
  return () => {
    if (closed) return;
    closed = true;
    stopVisibility?.();
    stopPreferences();
    stopRoster();
    stopGates();
    stopLive();
    stopRelay();
    for (const { stop } of channels.values()) stop();
    channels.clear();
    watches = [];
  };
}

/** Starts `session`'s unread repair once its roster has loaded or failed, or
 * already lists a fresh channel `viewer` belongs to: repair reads only those,
 * and the roster's later channels start another itself. */
function repairOnRoster(
  session: RelaySession,
  viewer: string,
  repaired: () => void,
) {
  const settled = () => {
    const { status, channels } = session.channels.list();
    return (
      status === "ready" ||
      status === "error" ||
      channels.some(
        (channel) => !channel.cached && viewerMember(channel, viewer),
      )
    );
  };
  let stop = () => {};
  const check = () => {
    if (!settled()) return;
    stop();
    void session.unread
      .ensure()
      .catch(() => {})
      .then(repaired);
  };
  stop = session.channels.subscribeList(check, { traffic: false });
  check();
  return () => stop();
}

/** Background sessions opened for unread. The native host refuses a 33rd
 * relay socket (`socket.rs`), and each session holds one; the remainder keeps
 * room for the selected community, agents' communities and visits. */
export const BACKGROUND_UNREAD_LIMIT = 24;

/** Background sessions open at a random point in this window, so a fleet of
 * clients restarting together doesn't connect every community in one tick. */
export const BACKGROUND_JITTER_MS = 3000;

/** Unread for joined communities, keyed by community id. It opens the first
 * `BACKGROUND_UNREAD_LIMIT` in the background, plus every community selected
 * this launch, and starts each one's unread repair once, as visiting it would.
 * Each background community opens after its own random delay of up to
 * `BACKGROUND_JITTER_MS`; the selected community opens at once.
 * Communities without a ready session, or whose unread is stale or
 * unobserved, are absent. */
export function createCommunityUnreads(
  communities: Communities,
  gates?: UnreadGates,
) {
  type Entry = {
    relay: RelayData;
    stopRelay: () => void;
    session?: RelaySession | undefined;
    stop?: (() => void) | undefined;
    stopRoster?: (() => void) | undefined;
  };
  const entries = new Map<string, Entry>();
  // Selected communities are retained already; observing them costs no socket.
  const visited = new Set<string>();
  const listeners = new Set<() => void>();
  let states: ReadonlyMap<string, CommunityUnread> = new Map();
  // Communities whose known unread a repair has fully sampled.
  const sampled = new Set<string>();
  let closed = false;
  // Badges wait for the selected community's first repair: they share its
  // host's connections, so loading them alongside would delay its own unread.
  let foreground = false;
  // Background communities whose start delay has elapsed, for `admittedViewer`.
  const admitted = new Set<string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let admittedViewer: string | undefined;
  const cancel = (id: string) => {
    clearTimeout(timers.get(id));
    timers.delete(id);
    admitted.delete(id);
  };
  const yieldDone = () => {
    if (foreground) return;
    foreground = true;
    update();
  };
  const set = (
    id: string,
    state: CommunityUnread | undefined,
    complete = false,
  ) => {
    const previous = states.get(id);
    const completed = !!state && complete;
    if (
      sampled.has(id) === completed &&
      (previous === state ||
        (previous &&
          state &&
          previous.unread === state.unread &&
          previous.attention === state.attention))
    )
      return;
    if (completed) sampled.add(id);
    else sampled.delete(id);
    const next = new Map(states);
    if (state) next.set(id, state);
    else next.delete(id);
    states = next;
    for (const fn of listeners) fn();
  };
  const bind = (id: string, entry: Entry, viewer: string | undefined) => {
    const relay = entry.relay.snapshot();
    const session =
      relay.status === "ready" && viewer && relay.viewer === viewer
        ? relay.session
        : undefined;
    if (session === entry.session) return;
    entry.stop?.();
    entry.stop = undefined;
    entry.stopRoster?.();
    entry.stopRoster = undefined;
    entry.session = session;
    set(id, undefined);
    // Without it, unread holds only messages that arrived since connecting.
    // Repair reads the roster's channels, so it waits for them: one started
    // earlier would settle with no channels read.
    if (session && viewer) {
      entry.stopRoster = repairOnRoster(
        session,
        viewer,
        id === communities.snapshot().selected ? yieldDone : () => {},
      );
      entry.stop = observeCommunityUnread(
        session,
        viewer,
        communityDestination(id).url,
        (state, complete) => set(id, state, complete),
        gates,
        { known: true },
      );
    }
  };
  const drop = (id: string, entry: Entry) => {
    entry.stopRelay();
    entry.stop?.();
    entry.stopRoster?.();
    entries.delete(id);
    set(id, undefined);
  };
  const update = () => {
    if (closed) return;
    const { viewer, memberships, selected, status } = communities.snapshot();
    // Another account's allowances never carry over, even for the same ids.
    if (viewer !== admittedViewer) {
      for (const id of [...timers.keys(), ...admitted]) cancel(id);
      for (const [id, entry] of entries) if (id !== selected) drop(id, entry);
      admittedViewer = viewer;
    }
    if (selected) visited.add(selected);
    // Nothing to yield to when the selected community has no session coming;
    // while restoring, the saved selection is not known yet.
    const relay = selected && communities.relay.snapshot().status;
    if (
      status !== "loading" &&
      (!relay ||
        relay === "error" ||
        relay === "disconnected" ||
        !memberships.some((m) => m.id === selected))
    )
      foreground = true;
    const ids = viewer ? memberships.map((m) => m.id) : [];
    const joined = new Set(
      ids.filter(
        (id, index) => index < BACKGROUND_UNREAD_LIMIT || visited.has(id),
      ),
    );
    for (const id of [...timers.keys(), ...admitted])
      if (!joined.has(id)) cancel(id);
    for (const [id, entry] of entries)
      if (!joined.has(id) || communities.open(id, true) !== entry.relay)
        drop(id, entry);
    for (const id of joined) {
      if (!foreground && id !== selected) continue;
      let entry = entries.get(id);
      if (id === selected) {
        clearTimeout(timers.get(id));
        timers.delete(id);
        admitted.add(id);
      } else if (!entry && !admitted.has(id)) {
        if (!timers.has(id))
          timers.set(
            id,
            setTimeout(() => {
              timers.delete(id);
              if (communities.snapshot().viewer !== viewer) return;
              admitted.add(id);
              update();
            }, Math.random() * BACKGROUND_JITTER_MS),
          );
        continue;
      }
      if (!entry) {
        const relay = communities.open(id, true);
        if (!relay) continue;
        const created: Entry = { relay, stopRelay: () => {} };
        created.stopRelay = relay.subscribe(() =>
          bind(id, created, communities.snapshot().viewer),
        );
        entries.set(id, created);
        entry = created;
      }
      bind(id, entry, viewer);
    }
  };
  const stopCommunities = communities.subscribe(update);
  const stopRelay = communities.relay.subscribe(update);
  update();
  return {
    snapshot: () => states,
    /** The session behind a community's known, fully sampled unread, for
     * acting on it without selecting it; absent whenever `snapshot` has no
     * entry for it or a repair may still deliver older unread. */
    session: (id: string) =>
      states.has(id) && sampled.has(id) ? entries.get(id)?.session : undefined,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (closed) return;
      closed = true;
      stopCommunities();
      stopRelay();
      for (const [id, entry] of entries) drop(id, entry);
      for (const id of [...timers.keys()]) cancel(id);
      listeners.clear();
    },
  };
}

export type CommunityUnreads = ReturnType<typeof createCommunityUnreads>;
