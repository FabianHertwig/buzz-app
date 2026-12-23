import { relayOrigin } from "../communities/destination";
import { createCacheDatabase } from "../relay/cache-idb";
import { relayPartition } from "../relay/partition";
import type { AgentKey } from "./membership";
import type { Agent, SessionUsage, UsageObservation } from "./service";

/** `session` with its revision: a digest of all it reports, so two reads that
 * saw the same usage get the same one. */
export async function withRevision(
  session: Omit<SessionUsage, "revision">,
): Promise<SessionUsage> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(session)),
  );
  const revision = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { ...session, revision };
}

type UsageListener = (agent: AgentKey, request: UsageObservation) => void;
const usageListeners = new Set<UsageListener>();
/** Tells of a model request as an agent's running harness reports it, before
 * its type's `usage` can read it. That read is the record: this is only what
 * to show until then, so a harness may report less here, never more. */
export function reportUsage(agent: AgentKey, request: UsageObservation) {
  for (const listener of usageListeners) listener(agent, request);
}
export function onUsageReport(listener: UsageListener) {
  usageListeners.add(listener);
  return () => {
    usageListeners.delete(listener);
  };
}

type Kept<T> = Readonly<{ inputs: readonly unknown[]; value: Promise<T> }>;
/** A store of what `make` gave for an object, by slot, while its inputs are
 * the same objects: a read that finds a session unchanged hands it on as it
 * is, rather than taking a revision of all its usage again. */
export function revisions<T>() {
  const kept = new WeakMap<object, Map<string, Kept<T>>>();
  return (
    owner: object,
    slot: string,
    inputs: readonly unknown[],
    make: () => Promise<T>,
  ): Promise<T> => {
    const slots = kept.get(owner) ?? new Map<string, Kept<T>>();
    kept.set(owner, slots);
    const found = slots.get(slot);
    if (
      found?.inputs.length === inputs.length &&
      found.inputs.every((input, index) => input === inputs[index])
    )
      return found.value;
    const value = make();
    const entry = { inputs, value };
    slots.set(slot, entry);
    // A failed one is made again next time.
    value.catch(() => {
      if (slots.get(slot) === entry) slots.delete(slot);
    });
    return value;
  };
}

const withField = revisions<SessionUsage>();
/** `session` with `field` set to `value` and its revision taken again. */
const revisedWith = (
  session: SessionUsage,
  field: "wake" | "launcherSessionId",
  value: string,
) =>
  withField(session, field, [value], () => {
    const { revision: _revision, ...usage } = session;
    return withRevision({
      ...usage,
      ...(field === "wake" ? { wake: value } : { launcherSessionId: value }),
    });
  });

/** Runs each `work` once one of `places` is free. */
export function limited(places: number) {
  let busy = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>) => {
    if (busy >= places)
      await new Promise<void>((resolve) => waiting.push(resolve));
    else busy += 1;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else busy -= 1;
    }
  };
}

/** `sessions` with each one's `wake` filled in from `starts`, the saved
 * starts of the harness's sessions, and its revision taken again to cover it.
 * A session with no saved wake, or none saved at all, is returned as it is. */
export function withWakes(
  sessions: readonly SessionUsage[],
  starts: readonly Readonly<{ id: string; wake?: string }>[],
): Promise<SessionUsage[]> {
  const wakes = new Map(
    starts.flatMap(({ id, wake }) => (wake ? [[id, wake] as const] : [])),
  );
  return Promise.all(
    sessions.map((session) => {
      const wake = wakes.get(session.id);
      return wake ? revisedWith(session, "wake", wake) : session;
    }),
  );
}

/** `sessions` with each one's `launcherSessionId` filled in from `ids`,
 * keyed by harness session id, and its revision taken again to cover it.
 * Sessions with no saved id are returned as they are. */
export function withLauncherSessionIds(
  sessions: readonly SessionUsage[],
  ids: ReadonlyMap<string, string>,
): Promise<SessionUsage[]> {
  if (!ids.size) return Promise.resolve([...sessions]);
  return Promise.all(
    sessions.map((session) => {
      const launcherSessionId = ids.get(session.id);
      return launcherSessionId
        ? revisedWith(session, "launcherSessionId", launcherSessionId)
        : session;
    }),
  );
}

/** What a usage read kept for one key, and the stamp of the source it was
 * read from: it holds while the source's stamp is the same. */
export type Saved<T> = Readonly<{ stamp: string; value: T }>;
/** What usage reads keep across restarts, for one community and viewer. A
 * cache: reads that cannot reach it read their sources instead. */
export type UsageCache = Readonly<{
  /** The kept entries whose keys start with `prefix`. */
  load<T>(harness: string, prefix: string): Promise<Map<string, Saved<T>>>;
  save(harness: string, key: string, stamp: string, value: unknown): void;
  /** Made after its scope was purged: what memory held before is not its. */
  purged?: boolean;
}>;

const USAGE_DB = "buzz-usage-v1";
const ENTRIES = "entries";
/** How long an entry outlives its last write: a session whose transcript its
 * harness deleted still counts, for at most this long. */
const KEEP_MS = 365 * 24 * 60 * 60 * 1000;

type Entry = {
  scope: string;
  harness: string;
  key: string;
  stamp: string;
  value: unknown;
  savedAt: number;
};

let usageDb: ReturnType<typeof createCacheDatabase> | undefined;
const usageDatabase = () =>
  (usageDb ??= createCacheDatabase(USAGE_DB, 1, (db) => {
    db.createObjectStore(ENTRIES, { keyPath: ["scope", "harness", "key"] });
  }));

const caches = new Map<string, UsageCache>();
/** The usage cache of the community and viewer `agent` reads for. */
export function usageCache(agent: Pick<Agent, "relay" | "owner">) {
  const scope = relayPartition(relayOrigin(agent.relay), agent.owner);
  const found = caches.get(scope) ?? scopeCache(scope);
  caches.set(scope, found);
  return found;
}

/** Each scope's saves waiting to be written together, the work under way,
 * which reads, writes and purges follow in turn, and how many purges it has
 * had: a cache made before the latest writes nothing. */
type Queue = {
  entries: Entry[];
  timer?: ReturnType<typeof setTimeout> | undefined;
  writing: Promise<void>;
  generation: number;
};
const queues = new Map<string, Queue>();
const queueOf = (scope: string) => {
  const queue = queues.get(scope) ?? {
    entries: [],
    writing: Promise.resolve(),
    generation: 0,
  };
  queues.set(scope, queue);
  return queue;
};
const range = (scope: string, harness?: string, prefix = "") =>
  harness === undefined
    ? IDBKeyRange.bound([scope], [scope, []])
    : IDBKeyRange.bound(
        [scope, harness, prefix],
        [scope, harness, `${prefix}\uffff`],
      );

/** How many times `scope`'s usage cache has been purged. */
export const usageCacheGeneration = (scope: string) =>
  queues.get(scope)?.generation ?? 0;

function scopeCache(scope: string): UsageCache {
  const queue = queueOf(scope);
  const { generation } = queue;
  const current = () => generation === queue.generation;
  const flush = () => {
    queue.timer = undefined;
    const entries = queue.entries;
    queue.entries = [];
    queue.writing = queue.writing.then(() =>
      current()
        ? usageDatabase()
            .transact<void>("readwrite", ENTRIES, (tx) => {
              const store = tx.objectStore(ENTRIES);
              for (const entry of entries) store.put(entry);
            })
            .catch(() => {})
        : undefined,
    );
  };
  return {
    purged: generation > 0,
    load: <T>(harness: string, prefix: string) =>
      queue.writing
        .then(() =>
          usageDatabase().transact<Map<string, Saved<T>>>(
            "readwrite",
            ENTRIES,
            (tx, done, then) => {
              const found = new Map<string, Saved<T>>();
              done(found);
              const expired = Date.now() - KEEP_MS;
              const request = tx
                .objectStore(ENTRIES)
                .openCursor(range(scope, harness, prefix));
              then(request, (cursor: IDBCursorWithValue | null) => {
                if (!cursor) return;
                const entry = cursor.value as Entry;
                if (entry.savedAt < expired) cursor.delete();
                else
                  found.set(entry.key, {
                    stamp: entry.stamp,
                    value: entry.value as T,
                  });
                cursor.continue();
              });
            },
          ),
        )
        .catch(() => new Map<string, Saved<T>>()),
    save(harness, key, stamp, value) {
      if (!current()) return;
      queue.timer ??= setTimeout(flush);
      queue.entries.push({
        scope,
        harness,
        key,
        stamp,
        value,
        savedAt: Date.now(),
      });
    },
  };
}

/** Forgets everything usage reads kept for `scope`, saves not yet written
 * included; reads already under way save nothing more. */
export async function purgeUsageCache(scope: string) {
  const queue = queueOf(scope);
  queue.generation += 1;
  caches.delete(scope);
  clearTimeout(queue.timer);
  queue.timer = undefined;
  queue.entries = [];
  if (typeof indexedDB === "undefined") return;
  const deleted = queue.writing.then(() =>
    usageDatabase().transact<void>("readwrite", ENTRIES, (tx) => {
      tx.objectStore(ENTRIES).delete(range(scope));
    }),
  );
  queue.writing = deleted.catch(() => {});
  await deleted;
}

/** Roughly the bytes usage reads kept for `scope`. */
export async function usageCacheSize(scope: string) {
  if (typeof indexedDB === "undefined") return 0;
  return usageDatabase()
    .transact<number>("readonly", ENTRIES, (tx, done, then) =>
      then(tx.objectStore(ENTRIES).getAll(range(scope)), (entries: Entry[]) =>
        done(
          entries.reduce(
            (total, entry) => total + JSON.stringify(entry).length,
            0,
          ),
        ),
      ),
    )
    .catch(() => 0);
}
