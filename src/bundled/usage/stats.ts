// What Usage shows, from the session snapshots each agent's type reports: the
// period's cost, tokens and sessions, and the previous period's cost. A count
// the harness did not record is unknown, never zero: totals add what is known
// and say when something went uncounted.
import type {
  Agent,
  SessionUsage,
  UsageObservation,
} from "../../features/agents/service";
import { claudeModel, estimateCost } from "./pricing";

/** One agent's sessions, as its type's `usage` read them. */
export type AgentUsage = Readonly<{
  agent: Agent;
  /** The agent type's key. */
  harness: string;
  sessions: readonly SessionUsage[];
}>;
/** The sum of the known values: `partial` when some went uncounted, without
 * a `value` when none was known. */
export type Total = Readonly<{ value?: number; partial: boolean }>;
export type Day = Readonly<{
  start: number;
  /** Known cost by harness. */
  costs: ReadonlyMap<string, Total>;
}>;
export type Stats = Readonly<{
  cost: Total;
  /** The cost of as many days just before the period. */
  previousCost: Total;
  /** Input, output and cache tokens together. */
  tokens: Total;
  output: Total;
  /** Cache reads as a share of the prompt tokens; undefined before any. */
  cacheHit?: Total;
  /** Sessions active in the period, whether or not they recorded usage. */
  sessions: number;
  /** Cost by day, or by week from the period's start when it is longer
   * than `WEEKLY_AFTER` days. */
  days: readonly Day[];
  weekly: boolean;
  /** Agents with sessions in the period, costliest first. */
  agents: readonly Readonly<{
    agent: Agent;
    harness: string;
    /** The model most of its known cost went to. */
    model?: string;
    cost: Total;
    sessions: number;
  }>[];
  /** The period's cost by the agent and the timer or watch of its that
   * started each session, costliest first; the sessions that none started or
   * whose harness does not say last, with no `agent` or `wake`. Empty when no
   * session says. */
  routines: readonly Readonly<{
    agent?: Agent;
    wake?: string;
    cost: Total;
    sessions: number;
  }>[];
  /** The period's costliest sessions. */
  costliest: readonly Readonly<{
    agent: Agent;
    harness: string;
    session: SessionUsage;
    cost: Total;
    tokens: number;
  }>[];
}>;

const COSTLIEST = 5;
const KINDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** A `Total` being added up. */
class Sum {
  value = 0;
  known = false;
  partial = false;
  add(value: number | undefined, partial = false) {
    if (value === undefined) this.partial = true;
    else {
      this.value += value;
      this.known = true;
      this.partial ||= partial;
    }
  }
  /** Adds another sum as it stands, its unknowns too. */
  include(other: Sum) {
    this.value += other.value;
    this.known ||= other.known;
    this.partial ||= other.partial;
  }
  total(): Total {
    return this.known || !this.partial
      ? { value: this.value, partial: this.partial }
      : { partial: true };
  }
}
const known = (total: Total) => total.value ?? 0;

/** The totals added up, unknown when none was known. */
export function sum(totals: Iterable<Total>): Total {
  const result = new Sum();
  for (const total of totals) result.add(total.value, total.partial);
  return result.total();
}

type Price = ReturnType<typeof estimateCost>;
/** Each observation's price, worked out once for every period it shows in. */
const prices = new WeakMap<UsageObservation, Price>();
/** The request's cost as the harness recorded it, else as estimated. */
function price(observation: UsageObservation): Price {
  if (prices.has(observation)) return prices.get(observation);
  const spent = observation.cost
    ? { usd: observation.cost.usd, partial: false }
    : estimateCost(observation.model, observation.tokens);
  // Without price data yet, it is unknown and tried again later.
  if (spent) prices.set(observation, spent);
  return spent;
}

/** Local midnight `days` days before `at`'s. */
export function dayStart(at: number, days = 0) {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - days);
  return date.getTime();
}

/** Local days from `start` to `end`, each midnight, `end` excluded. */
export type Period = Readonly<{ start: number; end: number }>;
/** Periods longer than this many days chart by week. */
const WEEKLY_AFTER = 31;
/** The period's days, counted by midnights so a daylight saving change
 * makes no day short or long. */
export const dayCount = ({ start, end }: Period) => {
  let days = 0;
  while (dayStart(start, -days) < end) days += 1;
  return days;
};
/** The `days` days ending with `now`'s. */
export const lastDays = (now: number, days: number): Period => ({
  start: dayStart(now, days - 1),
  end: dayStart(now, -1),
});
/** Where Usage's reads start unless another period is chosen. */
export const DEFAULT_DAYS = 30;
/** Where reads start: the period before `period`, of as many days. */
export const since = (period: Period) =>
  dayStart(period.start, dayCount(period));

/** A new read's snapshots over those kept from earlier, as `SessionUsage`
 * says: a complete snapshot replaces the session's earlier one; an incomplete
 * one leaves it, with the new read's gaps; sessions the read missed stay. */
export function merge(
  kept: readonly SessionUsage[],
  read: readonly SessionUsage[],
): SessionUsage[] {
  const sessions = new Map(kept.map((session) => [session.id, session]));
  for (const session of read) {
    const earlier = sessions.get(session.id);
    sessions.set(
      session.id,
      earlier && session.gaps.length
        ? { ...earlier, gaps: session.gaps }
        : session,
    );
  }
  return [...sessions.values()];
}

/** What sessions that started in one conversation cost from `since`: a
 * thread's, or a channel's top level when `root` is undefined. Partial when
 * a request's cost is unknown or a session's read had gaps. */
export function conversationCost(
  usage: readonly AgentUsage[],
  channelId: string,
  root: string | undefined,
  since: number,
): Total {
  const total = new Sum();
  for (const { sessions } of usage)
    for (const session of sessions) {
      if (session.channelId !== channelId || session.root !== root) continue;
      const gap = session.gaps.length > 0;
      for (const observation of session.observations) {
        if (observation.at < since) continue;
        const spent = price(observation);
        total.add(spent?.usd, spent?.partial || gap);
      }
    }
  return total.total();
}

/** `unread` names the harnesses of agents whose latest read failed, so their
 * usage may be missing. */
export function stats(
  usage: readonly AgentUsage[],
  period: Period,
  unread: ReadonlySet<string> = new Set(),
  /** By harness, the first day it can still read: what came before is
   * partly gone. */
  readable: ReadonlyMap<string, number> = new Map(),
): Stats {
  const { start, end } = period;
  const days = dayCount(period);
  const previous = since(period);
  const weekly = days > WEEKLY_AFTER;
  const step = weekly ? 7 : 1;
  const dayStarts = Array.from({ length: Math.ceil(days / step) }, (_, index) =>
    dayStart(start, -index * step),
  );
  const dayCosts = dayStarts.map(() => new Map<string, Sum>());
  const dayIndex = (at: number) => {
    let index = dayStarts.length - 1;
    while (index > 0 && (dayStarts[index] ?? 0) > at) index -= 1;
    return index;
  };
  const dayOf = (at: number) => dayCosts[dayIndex(at)];
  /** Marks `harness`'s cost partial on each day from the one `at` is in. */
  const uncertain = (harness: string, at = start) => {
    for (const day of dayCosts.slice(dayIndex(at))) {
      const spent = day.get(harness) ?? new Sum();
      spent.partial = true;
      day.set(harness, spent);
    }
  };
  const cost = new Sum();
  const previousCost = new Sum();
  const tokens = new Sum();
  const output = new Sum();
  const read = new Sum();
  const prompt = new Sum();
  const agents: Stats["agents"][number][] = [];
  const sessions: Stats["costliest"][number][] = [];
  // Keyed by agent and wake: each agent names its own timers and watches.
  const routines = new Map<string, Routine>();
  // Whether some agent's harness has lost sessions of the period.
  let lost = false;
  for (const { agent, harness, sessions: list } of usage) {
    const first = readable.get(harness) ?? -Infinity;
    if (previous < first) previousCost.partial = true;
    // Days before the harness's first are partly gone, from every total.
    const short = start < first;
    lost ||= short;
    if (short) {
      for (const sum of [cost, tokens, output, read]) sum.partial = true;
      dayCosts.forEach((day, index) => {
        if ((dayStarts[index] ?? 0) >= first) return;
        const spent = day.get(harness) ?? new Sum();
        spent.partial = true;
        day.set(harness, spent);
      });
    }
    const models = new Map<string, number>();
    const agentCost = new Sum();
    agentCost.partial = short;
    let agentSessions = 0;
    for (const session of list) {
      const active = session.lastAt >= start && session.startedAt < end;
      const gap = session.gaps.length > 0;
      const sessionCost = new Sum();
      let count = 0;
      for (const observation of session.observations) {
        if (observation.at < previous || observation.at >= end) continue;
        const spent = price(observation);
        if (observation.at < start) {
          previousCost.add(spent?.usd, spent?.partial || gap);
          continue;
        }
        sessionCost.add(spent?.usd, spent?.partial);
        if (spent?.usd !== undefined)
          models.set(
            observation.model,
            (models.get(observation.model) ?? 0) + spent.usd,
          );
        const day = dayOf(observation.at);
        if (day) {
          const spentThatDay = day.get(harness) ?? new Sum();
          spentThatDay.add(spent?.usd, spent?.partial);
          day.set(harness, spentThatDay);
        }
        for (const kind of KINDS) {
          tokens.add(observation.tokens[kind]);
          count += observation.tokens[kind] ?? 0;
        }
        output.add(observation.tokens.output);
        const { input, cacheRead, cacheWrite } = observation.tokens;
        if (
          input === undefined ||
          cacheRead === undefined ||
          cacheWrite === undefined
        ) {
          read.add(undefined);
          continue;
        }
        read.add(cacheRead);
        prompt.add(input + cacheRead + cacheWrite);
      }
      // Or in the period before, when the session began then.
      if (gap && session.startedAt < start && session.lastAt >= previous)
        previousCost.partial = true;
      if (!active) continue;
      if (gap) {
        // What the read missed may be in the period.
        for (const sum of [sessionCost, tokens, output, read])
          sum.partial = true;
        uncertain(harness, session.startedAt);
      }
      agentSessions += 1;
      agentCost.include(sessionCost);
      // A watch's catch-up turn is that watch's work too.
      const wake = session.wake?.replace(/^catch-up\//, "watch/");
      const id = wake === undefined ? "" : JSON.stringify([agent.pubkey, wake]);
      const routine = routines.get(id) ?? {
        ...(wake !== undefined && { agent, wake }),
        cost: new Sum(),
        sessions: 0,
      };
      routine.cost.include(sessionCost);
      routine.cost.partial ||= short;
      routine.sessions += 1;
      routines.set(id, routine);
      sessions.push({
        agent,
        harness,
        session,
        cost: sessionCost.total(),
        tokens: count,
      });
    }
    if (!agentSessions) continue;
    const model = [...models].sort((a, b) => b[1] - a[1])[0]?.[0];
    cost.include(agentCost);
    agents.push({
      agent,
      harness,
      ...(model ? { model } : {}),
      cost: agentCost.total(),
      sessions: agentSessions,
    });
  }
  // What it lost may have been under Other, which every agent shares.
  const other = routines.get("");
  if (lost && other) other.cost.partial = true;
  if (unread.size)
    for (const sum of [
      cost,
      previousCost,
      tokens,
      output,
      read,
      ...[...routines.values()].map((routine) => routine.cost),
    ])
      sum.partial = true;
  for (const harness of unread) uncertain(harness);
  const hit = read.total();
  return {
    cost: cost.total(),
    previousCost: previousCost.total(),
    tokens: tokens.total(),
    output: output.total(),
    // Every prompt token is uncached input, a cache read or a cache write.
    ...(prompt.value
      ? {
          cacheHit: {
            value: known(hit) / prompt.value,
            partial: hit.partial,
          },
        }
      : read.partial
        ? { cacheHit: { partial: true } }
        : {}),
    sessions: sessions.length,
    days: dayStarts.map((day, index) => ({
      start: day,
      costs: new Map(
        [...(dayCosts[index] ?? [])].map(([key, spent]) => [
          key,
          spent.total(),
        ]),
      ),
    })),
    weekly,
    agents: agents.sort(
      (a, b) => known(b.cost) - known(a.cost) || b.sessions - a.sessions,
    ),
    routines: routined(routines),
    costliest: sessions
      .sort((a, b) => known(b.cost) - known(a.cost) || b.tokens - a.tokens)
      .slice(0, COSTLIEST),
  };
}

type Routine = { agent?: Agent; wake?: string; cost: Sum; sessions: number };

/** The routines, those a timer or watch started costliest first, then the
 * rest; none when no session says which started it. */
function routined(routines: ReadonlyMap<string, Routine>): Stats["routines"] {
  if (![...routines.values()].some(({ wake }) => wake !== undefined)) return [];
  return [...routines.values()]
    .map(({ cost, ...routine }) => ({ ...routine, cost: cost.total() }))
    .sort(
      (a, b) =>
        Number(a.wake === undefined) - Number(b.wake === undefined) ||
        known(b.cost) - known(a.cost) ||
        b.sessions - a.sessions,
    );
}

/** A Claude model id as its name, e.g. `claude-opus-5-5` as Claude Opus 5.5;
 * other ids unchanged. */
export function modelName(model: string) {
  const match = /^claude-([a-z]+)-(\d+(?:-\d+)?)$/.exec(claudeModel(model));
  if (!match?.[1] || !match[2]) return model;
  const family = match[1].charAt(0).toUpperCase() + match[1].slice(1);
  return `Claude ${family} ${match[2].replace("-", ".")}`;
}
