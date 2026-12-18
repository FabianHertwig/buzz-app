// Today's spend in the composer: the same session reads and estimates as
// the Usage page, from local midnight. One store per plugin, so every open
// composer shares one read. Reads are local files; nothing goes to a relay.
import { relayOrigin } from "../../features/communities/destination";
import { ownerUsage } from "../../features/agents/owner-view";
import { ownerReads } from "../../features/agents/reads";
import type { Agent, Agents } from "../../features/agents/service";
import { usageCacheGeneration } from "../../features/agents/session-usage";
import { relayPartition } from "../../features/relay/partition";
import { loadPrices } from "./pricing";
import {
  type AgentUsage,
  dayStart,
  lastDays,
  merge,
  type Stats,
  stats,
} from "./stats";

/** How long a read stands before a composer showing the total or its card
 * opening reads again. */
export const FRESH_MS = 60_000;
/** How long a read stands before the window coming back reads again: every
 * read starts the harnesses' readers, so glancing away and back costs none. */
export const AMBIENT_MS = 5 * 60_000;
/** How long after a turn ends before reading: the harness has written it. */
export const SETTLE_MS = 300;
/** The least time between reads that turns ending start, however many agents
 * are working. */
export const TURN_GAP_MS = 10_000;
/** How often to read while an agent here is working, so a long turn's cost
 * climbs as it runs: harnesses record each model request as it returns. */
export const WORKING_MS = 10_000;

export type Today = Readonly<{
  /** When the shown usage was read. */
  now: number;
  /** Agents here whose type reads usage, whether or not they ran today. */
  agents: number;
  usage: readonly AgentUsage[];
  result: Stats;
  /** Whether the price data failed to load, so costs are not estimated. */
  unpriced: boolean;
}>;
export type TodayStore = ReturnType<typeof todayStore>;

/** Each membership's own: the same agent in another community reads apart. */
type SessionReport = Readonly<{
  at?: number | undefined;
  status?: string | undefined;
}>;
const keyOf = (agent: Agent) => `${agent.key}:${agent.type}`;
/** What a read depends on, as on the Usage page: which agents, the names the
 * card shows, and the configuration their readers use. */
const readKey = (targets: readonly Agent[]) =>
  JSON.stringify(
    targets.map((agent) => [keyOf(agent), agent.name, agent.config]),
  );
/** The first moment of the day after the one `at` is in. Days run 23 to 25
 * hours, so a day and a half after its start always lands in the next. */
const nextDay = (at: number) => dayStart(dayStart(at) + 36 * 3_600_000);
/** The community whose usage cache an agent's sessions are read through. */
const scopeOf = (agent: Agent) =>
  relayPartition(relayOrigin(agent.relay), agent.owner);

/** `days` widens the window to that many local days ending today, as the
 * thread budget's read does; the composer total reads only today. */
export function todayStore(
  agents: Agents,
  clock: () => number = Date.now,
  days = 1,
) {
  let today: Today | undefined;
  let reading: Promise<void> | undefined;
  /** A forced read asked for while another ran: it runs when that ends. */
  let again = false;
  let readAt = Number.NEGATIVE_INFINITY;
  let readFor: string | undefined;
  /** The agents `today` was read for. */
  let shownFor: string | undefined;
  /** Stops the running read. */
  let controller: AbortController | undefined;
  let unwatch: (() => void) | undefined;
  /** The session reports heard while watching, by the type's `sessions`. */
  const heard = new Map<object, () => void>();
  let midnight: ReturnType<typeof setTimeout> | undefined;
  let turnRead: ReturnType<typeof setTimeout> | undefined;
  let turnReadAt = Number.NEGATIVE_INFINITY;
  let lastTurn = Number.NEGATIVE_INFINITY;
  let working: ReturnType<typeof setTimeout> | undefined;
  /** Whether a local agent was working, of any kind, when last heard. Heard
   * from the first composer until `dispose`, so a watch's or a timer's turn
   * that runs while no composer shows the total is still heard ending. */
  let busy = false;
  let unwatchWorking: (() => void) | undefined;
  /** A turn ended, or its read was still to come, while no composer showed
   * the total: the next composer reads for it. */
  let missedTurn = false;
  /** How many times each community's usage cache had been cleared when its
   * agents were last read. */
  const generations = new Map<string, number>();
  /** Each session here as its type last reported it. */
  let reported = new Map<string, SessionReport>();
  const kept = new Map<string, AgentUsage>();
  const listeners = new Set<() => void>();

  /** The agents a read covers, or undefined before the agents are known.
   * Only agents here run sessions on this computer, as on the Usage page. */
  function targetsOf() {
    const snapshot = agents.snapshot();
    if (snapshot.status !== "ready") return undefined;
    const types = agents.types();
    return snapshot.agents.filter(
      (agent) =>
        agent.place === "here" &&
        types.some((type) => type.key === agent.type && type.usage),
    );
  }

  /** Whether a community's usage cache was cleared since its agents were
   * read: a clear, as at sign-out, drops what reads kept here too. An agent
   * joining or leaving clears nothing. */
  const purgedIn = (scope: string) => {
    const seen = generations.get(scope);
    return seen !== undefined && seen !== usageCacheGeneration(scope);
  };
  const purged = (targets: readonly Agent[]) =>
    targets.some((agent) => purgedIn(scopeOf(agent)));

  /** Whether the last read was for other agents, such as another
   * community's, on an earlier day, or before the usage cache was cleared. */
  const outdated = (targets: readonly Agent[]) =>
    readKey(targets) !== readFor ||
    dayStart(clock()) !== dayStart(readAt) ||
    purged(targets);

  /** Reads again unless a read is running or the last one, for these agents
   * and today, is under `fresh` old; `force` reads even when fresh, after any
   * running read. A running read for other agents, an earlier day or from
   * before the usage cache was cleared is stopped, and these read at once. */
  function refresh(force = false, fresh = FRESH_MS): Promise<void> | undefined {
    const targets = targetsOf();
    if (reading) {
      if (!targets || !outdated(targets)) {
        again ||= force;
        return reading;
      }
      controller?.abort();
      reading = undefined;
      again = false;
    }
    if (!targets) return undefined;
    if (!force && !outdated(targets) && clock() - readAt < fresh)
      return undefined;
    const types = agents.types();
    const readerOf = (agent: Agent) =>
      types.find((type) => type.key === agent.type)?.usage;
    const now = clock();
    const since = dayStart(now, days - 1);
    controller = new AbortController();
    const { signal } = controller;
    const key = readKey(targets);
    readAt = now;
    readFor = key;
    // This read is the next working one: count the next from it.
    clearTimeout(working);
    working = undefined;
    if (purged(targets)) today = undefined;
    for (const [key, entry] of kept)
      if (purgedIn(scopeOf(entry.agent))) kept.delete(key);
    for (const agent of targets) {
      const scope = scopeOf(agent);
      generations.set(scope, usageCacheGeneration(scope));
    }
    const current = (async () => {
      const unpriced = await loadPrices().then(
        () => false,
        () => true,
      );
      const unread = new Set<string>();
      await Promise.all(
        targets.map(async (agent) => {
          const key = keyOf(agent);
          try {
            const read = await readerOf(agent)?.(agent, { since, signal });
            // A stopped read keeps nothing, even when its reader ignored it.
            if (!read || signal.aborted) return;
            // Its cost is the owner's; where and what a session was about
            // stays only where the owner can read it.
            const sessions = ownerUsage(
              read,
              agents.conversationReads?.(agent.key) ??
                ownerReads(agents.relay?.(agent.key), agent.pubkey),
            );
            const earlier = (kept.get(key)?.sessions ?? []).filter(
              (session) => session.lastAt >= since,
            );
            kept.set(key, {
              agent,
              harness: agent.type,
              sessions: merge(earlier, sessions),
            });
          } catch {
            // What an earlier read found stays, marked as maybe incomplete.
            unread.add(agent.type);
          }
        }),
      );
      if (signal.aborted || purged(targets)) return;
      const wanted = new Set(targets.map(keyOf));
      for (const key of kept.keys()) if (!wanted.has(key)) kept.delete(key);
      const usage = [...kept.values()];
      today = {
        now,
        agents: targets.length,
        usage,
        result: stats(usage, lastDays(now, days), unread),
        unpriced,
      };
      shownFor = key;
      for (const listener of listeners) listener();
    })().finally(() => {
      if (reading !== current) return;
      reading = undefined;
      // A read that outlasted the day read yesterday, and the rollover it
      // held up is replaced below: read today's now.
      if (listeners.size && dayStart(clock()) !== dayStart(now)) again = true;
      armMidnight();
      armWorking();
      if (again) {
        again = false;
        void refresh(true);
      }
    });
    reading = current;
    return current;
  }

  /** "Today" turns over at local midnight even when nothing else happens. */
  function armMidnight() {
    clearTimeout(midnight);
    if (!listeners.size) return;
    midnight = setTimeout(() => {
      // Yesterday's total stops showing now, not once the read ends.
      for (const listener of listeners) listener();
      void refresh(true);
    }, nextDay(clock()) - clock());
  }

  /** Agents loading, being added, removed, renamed or reconfigured, or
   * connecting again after a midnight their read missed: read for them now
   * rather than at the next composer or window change. Listeners hear at once,
   * so a total for other agents stops showing while the read runs. */
  function agentsChanged() {
    if (unwatch) {
      hearSessions();
      armWorking();
    }
    const targets = targetsOf();
    for (const listener of listeners) listener();
    if (targets && outdated(targets)) void refresh(true);
  }
  const windowBack = () => {
    armWorking();
    if (document.visibilityState === "visible") void refresh(false, AMBIENT_MS);
  };

  /** While a turn runs here and the window shows, reads every `WORKING_MS`,
   * counted from the last read of any kind. */
  function armWorking() {
    const running =
      !!listeners.size &&
      (typeof document === "undefined" ||
        document.visibilityState !== "hidden") &&
      [...reported.values()].some((report) => report.status === "Working");
    if (!running) {
      clearTimeout(working);
      working = undefined;
      return;
    }
    if (working !== undefined) return;
    working = setTimeout(
      () => {
        working = undefined;
        if (reading) return;
        void refresh(true);
      },
      Math.max(0, readAt + WORKING_MS - clock()),
    );
  }

  /** Each session of the agents here, by agent and conversation, as their
   * types report it. */
  function sessionsOf() {
    const types = agents.types();
    const next = new Map<string, SessionReport>();
    for (const agent of targetsOf() ?? []) {
      const sessions = types.find((type) => type.key === agent.type)?.sessions;
      for (const { channelId, root, at, status } of sessions?.list(agent.key) ??
        [])
        next.set(`${keyOf(agent)}:${channelId}:${root ?? ""}`, { at, status });
    }
    return next;
  }
  /** A turn here ended: read again soon, at most every `TURN_GAP_MS`, one read
   * covering every turn that ends before it. A session leaving "Working" ended
   * one; without a status, `at` moving is the only sign, though it also moves
   * as a message comes in. */
  function sessionsChanged() {
    const next = sessionsOf();
    const ended = [...next].some(([key, now]) => {
      const before = reported.get(key);
      if (!before) return false;
      if (now.status === undefined) return (now.at ?? 0) > (before.at ?? 0);
      return before.status === "Working" && now.status !== "Working";
    });
    reported = next;
    armWorking();
    if (!ended) return;
    lastTurn = clock();
    scheduleTurnRead();
  }
  /** Local agents stopped working: a turn ended, maybe one no session report
   * shows, such as a watch's or a timer's. With no composer showing the
   * total, the next one reads for it. */
  function workingChanged() {
    const next = agents.isWorking?.() ?? false;
    const ended = busy && !next;
    busy = next;
    if (!ended) return;
    lastTurn = clock();
    if (unwatch) scheduleTurnRead();
    else missedTurn = true;
  }
  function scheduleTurnRead() {
    if (turnRead !== undefined) return;
    const wait = Math.max(SETTLE_MS, turnReadAt + TURN_GAP_MS - clock());
    turnRead = setTimeout(() => {
      turnRead = undefined;
      turnReadAt = clock();
      void refresh(true);
      // A turn that ended just before this read may not be written yet.
      if (turnReadAt - lastTurn < SETTLE_MS) scheduleTurnRead();
    }, wait);
  }

  /** Hears the session reports of each type that reads usage, including one
   * whose plugin activates while watching, and stops hearing a type that
   * leaves. */
  function hearSessions(types = agents.types()) {
    const current = new Set<object>();
    for (const { usage, sessions } of types) {
      if (!usage || !sessions) continue;
      current.add(sessions);
      if (heard.has(sessions)) continue;
      heard.set(sessions, sessions.subscribe(sessionsChanged));
    }
    for (const [sessions, stop] of heard)
      if (!current.has(sessions)) {
        stop();
        heard.delete(sessions);
      }
    // The sessions of the agents here now: a new type's, so a turn already
    // running when it registers is heard ending, and none of an agent that
    // left or of another community's, so their turns keep nothing polling.
    const now = sessionsOf();
    reported = new Map(
      [...now].map(([key, report]) => [key, reported.get(key) ?? report]),
    );
  }

  /** Watches what can make the total out of date while a composer shows it. */
  function watch() {
    const stopAgents = agents.subscribe(agentsChanged);
    if (!unwatchWorking) {
      unwatchWorking = agents.subscribeWorking?.(workingChanged);
      busy = agents.isWorking?.() ?? false;
    }
    // A turn may have ended since the last read, while no composer showed
    // the total: a session working then and not now, or one that took in a
    // message or ended a turn since and is not working.
    const before = reported;
    reported = sessionsOf();
    hearSessions();
    const missed =
      readAt > Number.NEGATIVE_INFINITY &&
      [...reported].some(
        ([key, now]) =>
          now.status !== "Working" &&
          ((now.at ?? 0) > readAt ||
            (now.status !== undefined &&
              before.get(key)?.status === "Working")),
      );
    if (missed || missedTurn) {
      missedTurn = false;
      lastTurn = clock();
      scheduleTurnRead();
    }
    const hasWindow = typeof window !== "undefined";
    if (hasWindow) {
      document.addEventListener("visibilitychange", windowBack);
      window.addEventListener("focus", windowBack);
    }
    armMidnight();
    armWorking();
    return () => {
      stopAgents();
      hearSessions([]);
      // A turn's read still to come is read for when a composer comes back.
      if (turnRead !== undefined) missedTurn = true;
      clearTimeout(turnRead);
      turnRead = undefined;
      clearTimeout(working);
      working = undefined;
      if (hasWindow) {
        document.removeEventListener("visibilitychange", windowBack);
        window.removeEventListener("focus", windowBack);
      }
      clearTimeout(midnight);
      midnight = undefined;
    };
  }

  /** The total, unless it is for other agents than these, an earlier day,
   * or from before the usage cache was cleared. */
  function get() {
    const targets = targetsOf();
    if (!today || !targets || readKey(targets) !== shownFor) return undefined;
    if (dayStart(clock()) !== dayStart(today.now)) return undefined;
    if (purged(targets)) return undefined;
    return today;
  }

  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      unwatch ??= watch();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        unwatch?.();
        unwatch = undefined;
      };
    },
    refresh: () => refresh(),
    /** Stops a running read and what it watches; a later `refresh` reads
     * again. */
    dispose() {
      controller?.abort();
      controller = undefined;
      reading = undefined;
      again = false;
      readAt = Number.NEGATIVE_INFINITY;
      readFor = undefined;
      today = undefined;
      shownFor = undefined;
      unwatch?.();
      unwatch = undefined;
      unwatchWorking?.();
      unwatchWorking = undefined;
      busy = false;
      missedTurn = false;
      listeners.clear();
    },
  };
}
