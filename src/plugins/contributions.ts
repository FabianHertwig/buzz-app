import type { Context } from "@deepseek-ai/cordis";
import type {} from "./status";
import type {} from "./api";
import {
  bundledContribution,
  isBundledOwner,
  isIssuedOwner,
  issuedContribution,
} from "./provenance";

export type Contribution<T> = Readonly<
  T & { key: string; pluginId: string; revision: string }
>;
/** How strongly a contribution claims a target: lower wins, default 0. Bands by
 * convention: -10 specialises a known plugin, 0 default/specific, 100 catch-all. */
export type MatchOrder<Target = string> = number | ((target: Target) => number);
/** Among active matches, the lowest order for this target wins; ties fall to the
 * contribution key so activation or re-enable order never decides. A throwing
 * matcher is skipped; a throwing or non-finite order counts as the default. */
export function resolveMatch<
  T extends {
    matches(target: Target): boolean;
    order?: MatchOrder<Target> | undefined;
  },
  Target = string,
>(entries: readonly Contribution<T>[], target: Target) {
  const orderOf = (entry: T) => {
    try {
      const order =
        typeof entry.order === "function" ? entry.order(target) : entry.order;
      return Number.isFinite(order) ? (order as number) : 0;
    } catch {
      return 0;
    }
  };
  let winner: Contribution<T> | undefined;
  let best = 0;
  for (const entry of entries) {
    try {
      if (!entry.matches(target)) continue;
    } catch {
      continue;
    }
    const order = orderOf(entry);
    if (!winner || order < best || (order === best && entry.key < winner.key)) {
      winner = entry;
      best = order;
    }
  }
  return winner;
}
// Pages and panels share these ownership rules: namespace IDs by plugin, expose
// only active revisions, and remove registrations when their Cordis scope ends.
export function createContributions<T extends { id: string }>(root: Context) {
  let entries: readonly Contribution<T>[] = [];
  let ready: readonly Contribution<T>[] = [];
  const listeners = new Set<() => void>();
  const publish = () => {
    const next = entries.filter((entry) =>
      root.pluginStatus.isActive(entry.pluginId, entry.revision),
    );
    if (
      next.length === ready.length &&
      next.every((entry, i) => entry === ready[i])
    )
      return;
    ready = Object.freeze(next);
    // A copy: a listener that subscribes again mid-dispatch hears the next
    // change, not this one over and over. One unsubscribed mid-dispatch is
    // not called.
    for (const listener of [...listeners])
      if (listeners.has(listener)) listener();
  };
  root.effect(() => root.pluginStatus.subscribe(publish));
  return {
    snapshot: () => ready,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Returns a function that removes it before its scope ends. */
    register(ctx: Context, value: T): () => void {
      const owner = ctx.pluginOwner;
      if (!owner)
        throw new Error(
          "Contributions must be registered by an installed plugin",
        );
      const key = `${owner.id}/${value.id}`;
      // An older revision can stay loaded while it drains (runtime.ts); only
      // the active revision's entry is ever in the snapshot.
      if (
        entries.some(
          (entry) => entry.key === key && entry.revision === owner.revision,
        )
      )
        throw new Error(`Contribution already registered: ${key}`);
      const entry = Object.freeze({
        ...value,
        key,
        pluginId: owner.id,
        revision: owner.revision,
      });
      if (isIssuedOwner(owner)) issuedContribution(entry);
      if (isBundledOwner(owner)) bundledContribution(entry);
      const remove = ctx.effect(() => {
        entries = [...entries, entry];
        publish();
        return () => {
          entries = entries.filter((item) => item !== entry);
          publish();
        };
      }, key);
      return () => void remove();
    },
  };
}

/** Names held from registration until the registering scope ends. An older
 * revision of a plugin can stay loaded while it drains (runtime.ts), so only
 * another plugin, or the same revision again, holds a name against it. */
export function createReservations() {
  const holders = new Map<string, readonly Holder[]>();
  const holderOf = (ctx: Context): Holder => ({
    id: ctx.pluginOwner?.id ?? "",
    revision: ctx.pluginOwner?.revision ?? "",
  });
  return {
    /** Whether `name` is held against `ctx`'s plugin revision. */
    held(ctx: Context, name: string) {
      const { id, revision } = holderOf(ctx);
      return (holders.get(name) ?? []).some(
        (other) => other.id !== id || other.revision === revision,
      );
    },
    /** Holds `name` until the scope ends or the returned function is called. */
    reserve(ctx: Context, name: string): () => void {
      const holder = holderOf(ctx);
      const release = ctx.effect(() => {
        holders.set(name, [...(holders.get(name) ?? []), holder]);
        return () => {
          const rest = (holders.get(name) ?? []).filter(
            (other) => other !== holder,
          );
          if (rest.length) holders.set(name, rest);
          else holders.delete(name);
        };
      });
      return () => void release();
    },
  };
}
type Holder = Readonly<{ id: string; revision: string }>;

type Registrations<T> = Readonly<{
  snapshot(): readonly Contribution<T>[];
  subscribe(listener: () => void): () => void;
}>;
type ContributionUse<T, R> = Readonly<{
  eligible(entry: Contribution<T>, active: readonly Contribution<T>[]): boolean;
  start(entry: Contribution<T>): Promise<void>;
  call(entry: Contribution<T>): Promise<R>;
}>;
/** A new plugin instance starts only after the old one's cleanup and a module load. */
export const REPLACEMENT_WAIT_MS = 10_000;

/** The next registration under an inactive entry's key, if it starts and can serve the request. */
function startedReplacement<T, R>(
  registrations: Registrations<T>,
  entry: Contribution<T>,
  use: ContributionUse<T, R>,
  signal: AbortSignal,
) {
  type Replacement = readonly [Contribution<T>, readonly Contribution<T>[]];
  return new Promise<Replacement | undefined>((resolve) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    let finished = false;
    const done = (next?: Replacement) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener("abort", giveUp);
      resolve(next);
    };
    const giveUp = () => done();
    let found: Contribution<T> | undefined;
    const look = () => {
      if (found) return;
      found = registrations
        .snapshot()
        .find((item) => item.key === entry.key && item !== entry);
      const next = found;
      if (!next) return;
      const start = async () => {
        await use.start(next);
        if (finished || signal.aborted) return;
        const active = registrations.snapshot();
        if (active.includes(next) && use.eligible(next, active))
          return [next, active] as const;
      };
      void start().then(done, giveUp);
    };
    const timer = setTimeout(giveUp, REPLACEMENT_WAIT_MS);
    const unsubscribe = registrations.subscribe(look);
    signal.addEventListener("abort", giveUp);
    look();
  });
}

/** Calls a started entry. When the call fails after a plugin update replaced
 * or removed the entry, a replacement that starts and is eligible gets the
 * call once. Use it only for a call that is safe to repeat. */
export async function callAcrossUpdate<T, R>(
  registrations: Registrations<T>,
  entry: Contribution<T>,
  signal: AbortSignal,
  use: ContributionUse<T, R>,
): Promise<readonly [Contribution<T>, R]> {
  try {
    return [entry, await use.call(entry)];
  } catch (error) {
    if (registrations.snapshot().includes(entry)) throw error;
    const replacement = await startedReplacement(
      registrations,
      entry,
      use,
      signal,
    );
    signal.throwIfAborted();
    if (!replacement) throw error;
    const [next, active] = replacement;
    // A registry change can invalidate the instance or the selection after readiness.
    if (registrations.snapshot() !== active) throw error;
    return [next, await use.call(next)];
  }
}
