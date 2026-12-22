import { HEAD_MAX_AGE } from "./head-age";
import { createCacheDatabase, type CacheThen } from "./cache-idb";
import { byteSize, cachedByteSize } from "./budget";
import {
  createChannelRosterPersistence,
  type LegacyRoster,
} from "./channel-roster-persistence";
import type { SidebarPreferences } from "./sidebar-preferences";
/** Device-local resume data, never proof of current access or permission to write. */
export type SavedStartup = LegacyRoster & {
  /** The verified-profile authority last observed, `null` once disabled, so
   * a cached session can show saved verified names before discovery. */
  verifiedProfiles?: unknown;
  /** Whether the relay last advertised NIP-MA (`membershipAuthority`), so a
   * cached session can show channels whose roster a membership authority
   * signs before it connects. */
  membershipAuthority?: boolean;
  preferences?: SavedPreferences;
};
type SavedPreferences = { savedAt: number; data: SidebarPreferences };
/** Signed wire records only. The owner re-verifies before displaying cached history.
 * A cache hit is never authority for current membership or freshness. No keys/tokens are persisted. */
export type SavedHead = {
  channelId: string;
  savedAt: number;
  events: unknown[];
  /** Membership notices among the events, read apart from them. */
  notices?: unknown[];
  profiles: unknown[];
};
export interface HeadPersistence {
  read(): Promise<SavedHead[]>;
  /** Changes when this cache starts a clear, before later saves can use it. */
  readonly startupCacheGeneration?: number;
  readStartup?(): Promise<SavedStartup | undefined>;
  writeStartup?(patch: SavedStartup): Promise<void>;
  restoreMissingPreferences?(preferences: SavedPreferences): Promise<void>;
  roster?: Pick<
    ReturnType<typeof createChannelRosterPersistence>,
    "author" | "read" | "write" | "forgetBaseline"
  >;
  /** Signed kind 0 and verified-profile (30382) events mirrored from the profile directory. */
  readProfiles?(): Promise<unknown[]>;
  readProfilesSnapshot?(): Promise<{
    events: unknown[];
    savedAt?: number;
    refreshedAt?: number;
  }>;
  /** Saves `events`, then the `optional` events that fit in the room the
   * startup store leaves, whole and in order; the earliest give way first. */
  writeProfiles?(
    events: readonly unknown[],
    optional?: readonly unknown[],
    options?: { refreshedAt?: number },
  ): Promise<void>;
  write(head: SavedHead): Promise<void>;
  remove(channelId: string): Promise<void>;
  retain(channelIds: readonly string[]): Promise<void>;
  clear(): Promise<void>;
  /** Bytes saved for this viewer and relay, as recorded when each was written. */
  usage?(): Promise<number>;
  close(): void;
}
const DB = "buzz-channel-heads-v1";
const STORE = "heads";
const STARTUP = "startup";
const MIRROR = ":profiles";
const STARTUP_BUDGET = `!budget${MIRROR}`;
type StartupRow = {
  key: string;
  bytes: number;
  savedAt: number;
  hasPreferences?: true;
};
type StartupBudget = { rows?: StartupRow[] };
/** Optional profile mirrors give way before any saved roster. */
const mirror = (row: { key: string }) => Number(row.key.endsWith(MIRROR));
/** The largest row saved; a larger one is not written at all. */
export const MAX_BYTES = 8 * 1024 * 1024;
const MAX_HEADS = 64;
type HeadMeta = { key: string; bytes: number; savedAt: number };
type Record = SavedHead & HeadMeta & { scope: string };
type ScopedRow = Pick<Record, "scope" | "channelId"> & { key: IDBValidKey };

// History keys are strings. Array keys let us load the metadata on its own
// without changing the database version that older builds open.
const historyKeys = () => IDBKeyRange.upperBound([], true);
const metadataKeys = () => IDBKeyRange.lowerBound([]);

function putHeadMeta(
  store: IDBObjectStore,
  { key, bytes, savedAt, scope, channelId }: Record,
) {
  store.put({
    key: [key],
    scope,
    channelId,
    // Older builds can clear these rows by scope. Their writes expire every
    // metadata row, so an older same-key write also invalidates the budget.
    savedAt: Number.NEGATIVE_INFINITY,
    bytes: 0,
    head: { key, bytes, savedAt } satisfies HeadMeta,
  });
}

function deleteHead(store: IDBObjectStore, key: string) {
  store.delete(key);
  store.delete([key]);
}

function writeStartupBudget(store: IDBObjectStore, rows: StartupRow[]) {
  // Version 2 writers see an oversized mirror at the end of their eviction
  // order. They remove it without charging other rows for its bytes.
  store.put({
    key: STARTUP_BUDGET,
    bytes: MAX_BYTES + 1,
    savedAt: Number.NEGATIVE_INFINITY,
    data: {},
    rows,
  });
}

function readStartupBudget(
  store: IDBObjectStore,
  then: CacheThen,
  key: string,
  updated: StartupRow | undefined,
  ready: (rows: StartupRow[]) => void,
) {
  const budget: IDBRequest<StartupBudget | undefined> =
    store.get(STARTUP_BUDGET);
  then(store.getAllKeys(), (keys) => {
    const rows = budget.result?.rows;
    const known = new Map<string, StartupRow>();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (
          typeof row?.key !== "string" ||
          !Number.isFinite(row.bytes) ||
          row.bytes < 0 ||
          !Number.isFinite(row.savedAt)
        ) {
          known.clear();
          break;
        }
        known.set(row.key, row);
      }
    }
    if (updated) known.set(key, updated);
    // A version 2 clear can remove a data row without updating the budget.
    const liveKeys = keys.filter(
      (rowKey): rowKey is string =>
        typeof rowKey === "string" &&
        rowKey !== STARTUP_BUDGET &&
        (rowKey !== key || updated !== undefined),
    );
    if (updated && !liveKeys.includes(key)) {
      liveKeys.push(key);
      liveKeys.sort();
    }
    const finish = () =>
      ready(liveKeys.flatMap((rowKey) => known.get(rowKey) ?? []));
    const missing = liveKeys.filter((rowKey) => !known.has(rowKey));
    let pending = missing.length;
    if (!pending) finish();
    // Read legacy values once. Keep key order so equal timestamps evict
    // the same rows as a full store read.
    for (const rowKey of missing)
      then(
        store.get(rowKey),
        ({ bytes, savedAt, data }: StartupRow & { data?: SavedStartup }) => {
          const metadata: StartupRow = {
            key: rowKey,
            bytes,
            savedAt,
          };
          if (data?.preferences) metadata.hasPreferences = true;
          known.set(rowKey, metadata);
          if (--pending === 0) finish();
        },
      );
  });
}

/** `byteSize`, cached for objects: saved events are frozen. */
const memberSize = (value: unknown) =>
  typeof value === "object" && value !== null
    ? cachedByteSize(value)
    : byteSize(value);

export function createHeadPersistence(
  viewer: string,
  relay: string,
): HeadPersistence {
  const scope = `${viewer}:${relay}`;
  const scopePrefix = `${scope}:`;
  const profiles = `${scope}${MIRROR}`;
  const startupLock = `buzz-channel-startup:${scope}`;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  let startupCacheGeneration = 0;
  let pendingStartupClear: Promise<void> | undefined;
  const database = createCacheDatabase(DB, 2, (db) => {
    for (const name of [STORE, STARTUP])
      if (!db.objectStoreNames.contains(name))
        db.createObjectStore(name, { keyPath: "key" });
  });
  function scopedKeyString(rawKey: IDBValidKey): string | undefined {
    if (typeof rawKey === "string") return rawKey;
    if (
      Array.isArray(rawKey) &&
      rawKey.length === 1 &&
      typeof rawKey[0] === "string"
    )
      return rawKey[0];
    return undefined;
  }
  function pruneHeadKeys(
    store: IDBObjectStore,
    then: CacheThen,
    done: (value: undefined) => void,
    allowed?: ReadonlySet<string>,
  ) {
    then(store.getAllKeys(), (keys) => {
      for (const rawKey of keys) {
        const keyString = scopedKeyString(rawKey);
        if (!keyString?.startsWith(scopePrefix)) continue;
        const suffix = keyString.slice(scopePrefix.length);
        if (!suffix.includes(":")) {
          if (!allowed?.has(suffix)) store.delete(rawKey);
          continue;
        }
        // A suffix containing ":" could belong to another relay origin with a
        // port suffix (for example https://example.org:8443). Confirm scope on that key.
        then(store.get(rawKey), (row: ScopedRow | undefined) => {
          if (row?.scope === scope && !allowed?.has(row.channelId))
            store.delete(rawKey);
        });
      }
      done(undefined);
    });
  }
  /** Keep the startup store, across identities, within its byte budget. */
  function evict(
    store: IDBObjectStore,
    rows: StartupRow[],
    required?: StartupRow,
  ) {
    let total = 0;
    const kept: StartupRow[] = [];
    const dropped: StartupRow[] = [];
    for (const row of rows.sort(
      (a, b) => mirror(a) - mirror(b) || b.savedAt - a.savedAt,
    )) {
      total += row.bytes;
      (total > MAX_BYTES ? dropped : kept).push(row);
    }
    if (required && !kept.includes(required)) return false;
    for (const row of dropped) store.delete(row.key);
    writeStartupBudget(store, kept);
    return true;
  }
  function saveStartup(
    store: IDBObjectStore,
    then: CacheThen,
    data: SavedStartup,
  ) {
    const bytes = byteSize(data);
    if (bytes > MAX_BYTES) return;
    const updated: StartupRow = { key: scope, bytes, savedAt: Date.now() };
    store.put({ ...updated, data });
    if (data.preferences) updated.hasPreferences = true;
    readStartupBudget(store, then, scope, updated, (rows) =>
      evict(store, rows),
    );
  }
  function transact<T>(
    mode: IDBTransactionMode,
    work: (
      store: IDBObjectStore,
      done: (value: T) => void,
      then: CacheThen,
    ) => void,
    name = STORE,
  ) {
    return database.transact<T>(mode, name, (tx, done, then) =>
      work(tx.objectStore(name), done, then),
    );
  }
  function writeStartupTransaction(
    work: (
      store: IDBObjectStore,
      done: (value: undefined) => void,
      then: CacheThen,
    ) => void,
  ) {
    const write = () => transact<undefined>("readwrite", work, STARTUP);
    // Queue behind clears from other connections while the roster lock is busy.
    // Roster reconciliation uses raw transactions so it can finish under a clear.
    return locks
      ? locks.request(startupLock, { mode: "shared" }, write)
      : pendingStartupClear
        ? pendingStartupClear.then(write)
        : write();
  }
  const readStartup = () =>
    transact<SavedStartup | undefined>(
      "readonly",
      (store, done, then) => then(store.get(scope), (row) => done(row?.data)),
      STARTUP,
    );
  const roster = createChannelRosterPersistence(scope, {
    read: readStartup,
    mark: (previous, rosterEpoch) =>
      transact<boolean>(
        "readwrite",
        (store, done, then) =>
          then(store.get(scope), (row) => {
            const current: SavedStartup | undefined = row?.data;
            if (
              current?.rosterEpoch !== previous?.rosterEpoch ||
              JSON.stringify(current?.discovery) !==
                JSON.stringify(previous?.discovery)
            ) {
              done(false);
              return;
            }
            const { discovery: _legacy, ...remaining } = current ?? {};
            const data = { ...remaining, rosterEpoch };
            const updated: StartupRow = {
              key: scope,
              bytes: byteSize(data),
              savedAt: row?.savedAt ?? Date.now(),
            };
            if (data.preferences) updated.hasPreferences = true;
            readStartupBudget(store, then, scope, updated, (rows) => {
              // Keep the existing preferences if their row cannot fit the marker.
              const fits = evict(store, rows, updated);
              if (fits) store.put({ ...updated, data });
              done(fits);
            });
          }),
        STARTUP,
      ),
  });
  return {
    get startupCacheGeneration() {
      return startupCacheGeneration;
    },
    readStartup,
    roster,
    writeStartup: (patch) =>
      writeStartupTransaction((store, done, then) =>
        then(store.get(scope), (row) => {
          saveStartup(store, then, { ...row?.data, ...patch });
          done(undefined);
        }),
      ),
    restoreMissingPreferences: (preferences) =>
      writeStartupTransaction((store, done, then) => {
        const key = store.getKey(scope);
        then(store.get(STARTUP_BUDGET), (budget: StartupBudget | undefined) => {
          if (key.result === undefined) {
            saveStartup(store, then, { preferences });
            done(undefined);
            return;
          }
          if (
            Array.isArray(budget?.rows) &&
            budget.rows.some(
              (row) => row?.key === scope && row.hasPreferences === true,
            )
          ) {
            done(undefined);
            return;
          }
          // An older writer discards the budget. Check only this scope.
          then(store.get(scope), (row: { data?: SavedStartup }) => {
            if (!row.data?.preferences)
              saveStartup(store, then, { ...row.data, preferences });
            done(undefined);
          });
        });
      }),
    readProfiles: () =>
      transact(
        "readonly",
        (store, done, then) =>
          then(store.get(profiles), (row) => done(row?.data ?? [])),
        STARTUP,
      ),
    readProfilesSnapshot: () =>
      transact(
        "readonly",
        (store, done, then) =>
          then(
            store.get(profiles),
            (
              row:
                | { data?: unknown[]; savedAt?: number; refreshedAt?: number }
                | undefined,
            ) =>
              done({
                events: row?.data ?? [],
                ...(typeof row?.savedAt === "number"
                  ? { savedAt: row.savedAt }
                  : {}),
                ...(typeof row?.refreshedAt === "number"
                  ? { refreshedAt: row.refreshedAt }
                  : {}),
              }),
          ),
        STARTUP,
      ),
    writeProfiles: (events, optional = [], options) =>
      writeStartupTransaction((store, done, then) =>
        readStartupBudget(store, then, profiles, undefined, (others) => {
          // Rows outranking this newest mirror in `evict` keep their room.
          const room =
            MAX_BYTES -
            others.reduce(
              (sum, row) => (mirror(row) ? sum : sum + row.bytes),
              0,
            );
          // Signed events never change, so each is serialized once, not on
          // every rewrite of the mirror.
          let bytes = events.reduce<number>(
            (sum, event, i) => sum + memberSize(event) + (i > 0 ? 1 : 0),
            2,
          );
          const kept: unknown[] = [];
          for (const event of [...optional].reverse()) {
            // Its bytes, plus a comma once the list holds any.
            const size = memberSize(event) + (bytes > 2 ? 1 : 0);
            if (bytes + size > room) continue;
            bytes += size;
            kept.push(event);
          }
          if (bytes <= MAX_BYTES) {
            const row = { key: profiles, bytes, savedAt: Date.now() };
            store.put({
              ...row,
              data: [...events, ...kept.reverse()],
              ...(typeof options?.refreshedAt === "number"
                ? { refreshedAt: options.refreshedAt }
                : {}),
            });
            evict(store, [...others, row]);
          }
          done(undefined);
        }),
      ),
    read: () =>
      transact("readonly", (store, done, then) =>
        then(store.getAll(historyKeys()), (rows: Record[]) =>
          done(
            rows
              .filter(
                (row) =>
                  row.scope === scope &&
                  Date.now() - row.savedAt < HEAD_MAX_AGE,
              )
              .sort((a, b) => b.savedAt - a.savedAt)
              .slice(0, MAX_HEADS),
          ),
        ),
      ),
    write: (head) =>
      transact("readwrite", (store, done, then) => {
        const bytes = byteSize(head);
        if (bytes > MAX_BYTES) {
          done(undefined);
          return;
        }
        const row: Record = {
          ...head,
          scope,
          key: `${scope}:${head.channelId}`,
          bytes,
        };
        store.put(row);
        putHeadMeta(store, row);
        const size = store.count();
        const pruneHeads = (rows: HeadMeta[]) => {
          // Global disk budget across identities; scope is still required for every read.
          let total = 0,
            count = 0;
          for (const entry of rows.sort((a, b) => b.savedAt - a.savedAt)) {
            total += entry.bytes;
            count++;
            if (
              total > MAX_BYTES ||
              count > MAX_HEADS ||
              Date.now() - entry.savedAt >= HEAD_MAX_AGE
            )
              deleteHead(store, entry.key);
          }
          done(undefined);
        };
        const metadata = metadataKeys();
        then(store.getAll(metadata), (rows: { head: HeadMeta }[]) => {
          // New writes keep one metadata row per head. An older writer drops
          // all metadata, and an older point delete can leave an extra row.
          if (size.result === 2 * rows.length) {
            pruneHeads(rows.map((row) => row.head));
            return;
          }
          then(store.getAll(historyKeys()), (heads: Record[]) => {
            store.delete(metadata);
            for (const head of heads) putHeadMeta(store, head);
            pruneHeads(heads);
          });
        });
      }),
    remove: (channelId) =>
      transact("readwrite", (store, done) => {
        deleteHead(store, `${scope}:${channelId}`);
        done(undefined);
      }),
    retain: (ids) =>
      transact("readwrite", (store, done, then) =>
        pruneHeadKeys(store, then, done, new Set(ids)),
      ),
    clear: async () => {
      startupCacheGeneration++;
      const clearStartup = () =>
        roster.clear(() =>
          transact(
            "readwrite",
            (store, done, then) => {
              store.delete(scope);
              store.delete(profiles);
              then(
                store.get(STARTUP_BUDGET),
                (budget: StartupBudget | undefined) => {
                  if (Array.isArray(budget?.rows))
                    writeStartupBudget(
                      store,
                      budget.rows.filter(
                        (row) => row?.key !== scope && row?.key !== profiles,
                      ),
                    );
                  done(undefined);
                },
              );
            },
            STARTUP,
          ),
        );
      const clearing = locks
        ? locks.request(startupLock, clearStartup)
        : clearStartup();
      // A roster failure must reach the clear caller without blocking later saves.
      const settled = locks ? undefined : clearing.catch(() => {});
      pendingStartupClear = settled;
      try {
        await clearing;
      } finally {
        if (pendingStartupClear === settled) pendingStartupClear = undefined;
        await transact("readwrite", (store, done, then) =>
          pruneHeadKeys(store, then, done),
        );
      }
    },
    usage: async () => {
      type Sized = { bytes: number } | undefined;
      const startup = await transact<number>(
        "readonly",
        (store, done, then) =>
          then(store.get(scope), (saved: Sized) =>
            then(store.get(profiles), (mirror: Sized) =>
              done((saved?.bytes ?? 0) + (mirror?.bytes ?? 0)),
            ),
          ),
        STARTUP,
      );
      // Metadata rows carry each head's size without loading its events.
      const heads = await transact<number>("readonly", (store, done, then) =>
        then(
          store.getAll(metadataKeys()),
          (rows: { scope: string; head: HeadMeta }[]) =>
            done(
              rows.reduce(
                (total, row) =>
                  row.scope === scope ? total + row.head.bytes : total,
                0,
              ),
            ),
        ),
      );
      return startup + heads + (await roster.usage());
    },
    close() {
      roster.close();
      database.close();
    },
  };
}
