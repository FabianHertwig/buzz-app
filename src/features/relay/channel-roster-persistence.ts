import { runtimePerformance } from "../developer/runtime-performance";
import { byteSize } from "./budget";
import { createCacheDatabase } from "./cache-idb";
import { eventDto, newer, tag, type RelayEvent } from "./events";

const CHANNELS = "channels";
const MANIFEST = "manifest";
const OBSERVED = "observed";
const REMOVED = "removed";
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_AGE = 24 * 60 * 60 * 1000;

type SavedDiscovery = {
  savedAt: number;
  relayAuthor: string;
  events: unknown[];
};

export type LegacyRoster = {
  discovery?: SavedDiscovery;
  rosterEpoch?: string;
};

type Source = Pick<SavedDiscovery, "savedAt" | "relayAuthor">;
type Manifest = Source & {
  scope: string;
  epoch: string;
  bytes: number;
  count: number;
  checkedAt?: number;
  /** One complete scan renews the retained rows without rewriting them. */
  confirmedAt?: number;
  sweptAt?: number;
  disabled?: true;
};

type Version = Pick<RelayEvent, "id" | "created_at">;
type SignedRemoval = { version: Version; observedAt: number };
type SignedRemovalKey = [] | [number, string, number];

function signedRemoval(
  key: SignedRemovalKey | undefined,
): SignedRemoval | undefined {
  if (!key?.length) return;
  const [created_at, id, observedAt] = key;
  return { version: { id, created_at }, observedAt };
}

function signedRemovalKey(
  removal: SignedRemoval | undefined,
): SignedRemovalKey {
  return removal
    ? [removal.version.created_at, removal.version.id, removal.observedAt]
    : [];
}
export type ConfirmedRoster = {
  events: readonly RelayEvent[];
  observedAt: number;
};
export type RosterRemoval = {
  observedAt: number;
  version?: Version;
  /** An independent denial coalesced with a signed removal. */
  through?: number;
};
export type CompleteRoster = { ids: ReadonlySet<string>; startedAt: number };

type Channel = ConfirmedRoster & {
  scope: string;
  channelId: string;
  bytes: number;
  version: Version;
  signedRemoval: SignedRemovalKey;
};
// An omission rejects observations through the scan start. It can accept the
// same signed member list when the relay confirms it later. A signed removal
// also fences older grants after a rejoin, independently of scan timestamps.
type RemovalFence = {
  version?: Version;
  through?: number;
  acceptSame?: true;
  signed?: SignedRemoval;
};
type Tombstone = Pick<Channel, "scope" | "channelId" | "bytes"> & {
  removed: RemovalFence;
  removedAt: number;
};
type Row = Channel | Tombstone;

function fresh(savedAt: number, now: number) {
  return Number.isFinite(savedAt) && savedAt <= now && now - savedAt <= MAX_AGE;
}

function usable(saved: Manifest | undefined, now: number): saved is Manifest {
  return (
    !!saved &&
    !saved.disabled &&
    typeof saved.relayAuthor === "string" &&
    fresh(saved.savedAt, now) &&
    Number.isSafeInteger(saved.bytes) &&
    saved.bytes >= 0 &&
    saved.bytes <= MAX_BYTES &&
    Number.isSafeInteger(saved.count) &&
    saved.count >= 0
  );
}

function legacyChannels(saved: SavedDiscovery) {
  const channels = new Map<string, RelayEvent[]>();
  if (!Array.isArray(saved.events) || byteSize(saved) > MAX_BYTES)
    return new Map<string, ConfirmedRoster>();
  for (const value of saved.events) {
    const event = value as RelayEvent;
    if (!Array.isArray(event?.tags)) continue;
    if (event.kind !== 9007 && event.pubkey !== saved.relayAuthor) continue;
    const coordinate = event.kind === 9007 ? "h" : "d";
    const id = event.tags.find(
      (entry) => Array.isArray(entry) && entry[0] === coordinate,
    )?.[1];
    if (typeof id !== "string" || !id) continue;
    const events = channels.get(id);
    if (event.kind === 39002) channels.set(id, [event]);
    else if (event.kind === 39000 || event.kind === 9007) events?.push(event);
  }
  // Restore still verifies every record before it can authorize a cache hit.
  return new Map(
    [...channels].map(([id, events]) => [
      id,
      { events, observedAt: saved.savedAt },
    ]),
  );
}

/** The events saved for a channel: the incoming ones, each replaced by its
 * newer saved version when one exists, whoever signed it. Only a roster a
 * chain took is ever saved, and along a chain each signed step is newer than
 * the last, so a newer saved roster from another signer is a later step that
 * a lagging window's older one must not roll back. Metadata, which the relay
 * can name an authority in ahead of the chain, never decides this. */
export function mergeEvents(
  events: readonly RelayEvent[],
  old: Channel | undefined,
  relayAuthor: string,
) {
  if (!Array.isArray(old?.events)) return events;
  const byKind = new Map(events.map((event) => [event.kind, event]));
  for (const event of old.events as readonly RelayEvent[]) {
    if (!event) continue;
    const incoming = byKind.get(event.kind);
    if (incoming?.id === event.id) continue;
    if (!incoming || newer(incoming, event) === event) {
      try {
        const verified = eventDto(event);
        if (
          verified.kind === 9007
            ? tag(verified, "h") === old.channelId
            : (verified.kind === 39002 ||
                (verified.kind === 39000 && verified.pubkey === relayAuthor)) &&
              // Without an incoming roster, only the relay's own stands.
              (verified.kind !== 39002 ||
                incoming ||
                verified.pubkey === relayAuthor) &&
              tag(verified, "d") === old.channelId
        )
          byKind.set(event.kind, verified);
      } catch {
        // Invalid disk data cannot win against a verified live event.
      }
    }
  }
  return [...byKind.values()];
}

export function createChannelRosterPersistence(
  scope: string,
  legacy: {
    read(): Promise<LegacyRoster | undefined>;
    mark(previous: LegacyRoster | undefined, epoch: string): Promise<boolean>;
  },
) {
  const database = createCacheDatabase("buzz-channel-roster-v1", 3, (db) => {
    // Earlier formats were never released and lack the full removal fence.
    for (const name of [CHANNELS, MANIFEST])
      if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
    const channels = db.createObjectStore(CHANNELS, {
      keyPath: ["scope", "channelId"],
    });
    // Omission can release the exact bytes without cloning any signed events.
    channels.createIndex(OBSERVED, [
      "scope",
      "observedAt",
      "channelId",
      "bytes",
      "version.created_at",
      "version.id",
      "signedRemoval",
    ]);
    channels.createIndex(REMOVED, ["scope", "removedAt", "channelId", "bytes"]);
    db.createObjectStore(MANIFEST, { keyPath: "scope" });
  });
  // A scalar second key always sorts before an array second key.
  const range = (key: string) => IDBKeyRange.bound([key], [key, []]);
  type State = { epoch: string | undefined; manifest: Manifest | undefined };
  let state: State | undefined;
  type Baseline = { signature: string; observedAt: number };
  let previous: Map<string, Baseline> | undefined;
  let tail = Promise.resolve();
  const signatures = (events: readonly RelayEvent[]) =>
    events.map((event) => event?.id).join();
  function enqueue<T>(work: () => Promise<T>) {
    const result = tail.then(work);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  // The legacy marker and the new records cannot share an IDB transaction.
  // Serialize reconciliation among new builds. The legacy compare in mark()
  // still detects an older build that clears or writes during migration.
  function reconcile<T>(work: () => Promise<T>) {
    return typeof navigator !== "undefined" && navigator.locks
      ? navigator.locks.request(`buzz-channel-roster:${scope}`, work)
      : work();
  }
  function readManifest() {
    return database.transact<Manifest | undefined>(
      "readonly",
      MANIFEST,
      (tx, done, then) => then(tx.objectStore(MANIFEST).get(scope), done),
    );
  }
  function erase() {
    return database.transact<void>("readwrite", [MANIFEST, CHANNELS], (tx) => {
      tx.objectStore(MANIFEST).delete(scope);
      tx.objectStore(CHANNELS).delete(range(scope));
    });
  }

  function commit(
    epoch: string,
    source: Source,
    changes: ReadonlyMap<string, ConfirmedRoster>,
    removals: ReadonlyMap<string, RosterRemoval>,
    {
      expected,
      scan,
      replace = false,
      readConfirmed,
    }: {
      expected?: Manifest | undefined;
      scan?: CompleteRoster | undefined;
      replace?: boolean;
      readConfirmed?:
        | ((ids: Iterable<string>) => ReadonlyMap<string, ConfirmedRoster>)
        | undefined;
    } = {},
  ) {
    return database
      .transact<{
        manifest: Manifest;
        newlyDisabled?: number;
      }>("readwrite", [MANIFEST, CHANNELS], (tx, done, then) => {
        const manifests = tx.objectStore(MANIFEST);
        const channels = tx.objectStore(CHANNELS);
        then(manifests.get(scope), (current: Manifest | undefined) => {
          if (
            !replace &&
            (current
              ? current.epoch !== epoch ||
                (expected && current.relayAuthor !== expected.relayAuthor)
              : expected)
          ) {
            tx.abort();
            return;
          }
          const replaceChannels =
            replace &&
            current?.epoch === epoch &&
            current.relayAuthor === source.relayAuthor;
          const reset =
            !replaceChannels &&
            (replace || current?.relayAuthor !== source.relayAuthor);
          if (reset && current) channels.delete(range(scope));
          let bytes = reset ? 0 : (current?.bytes ?? 0);
          let count = reset ? 0 : (current?.count ?? 0);
          const lastCheck = reset ? undefined : current?.checkedAt;
          // A delayed save from another window must not undo a newer scan.
          const complete =
            scan && scan.startedAt >= (lastCheck ?? 0) ? scan : undefined;
          const checkedAt = Math.max(lastCheck ?? 0, complete?.startedAt ?? 0);
          const lastSweep = reset ? undefined : current?.sweptAt;
          const sweep =
            !reset &&
            lastSweep !== undefined &&
            source.savedAt - lastSweep >= MAX_AGE;
          const sweptAt =
            !lastSweep || sweep || lastSweep > source.savedAt
              ? source.savedAt
              : lastSweep;
          if (!reset && current?.disabled) {
            done({ manifest: current });
            return;
          }
          const confirmedAt =
            complete?.startedAt ??
            (replace || reset ? undefined : current?.confirmedAt);
          const refreshed = new Map<string, ConfirmedRoster>();
          const growth = new Map<
            string,
            { row: Channel; delta: number; added: boolean }
          >();
          const disable = (manifest: Manifest) => {
            channels.delete(range(manifest.scope));
            return { ...manifest, bytes: 0, count: 0, disabled: true } as const;
          };
          const finish = () => {
            // Removals and shrinking rows release room before any growth.
            for (const { row, delta, added } of [...growth.values()].sort(
              (a, b) => Number(a.added) - Number(b.added),
            )) {
              if (bytes + delta > MAX_BYTES) continue;
              channels.put(row);
              bytes += delta;
              if (added) count++;
            }
            const manifest = {
              scope,
              ...source,
              epoch,
              bytes,
              count,
              checkedAt,
              ...(confirmedAt === undefined ? {} : { confirmedAt }),
              sweptAt,
            };
            // A removal cannot be dropped to make room. If fences alone fill
            // the cache, require the relay for this scope until a cache clear.
            const next: Manifest =
              bytes > MAX_BYTES ? disable(manifest) : manifest;
            manifests.put(next);
            if (next.bytes > (current?.bytes ?? 0)) {
              then(manifests.getAll(), (rows: Manifest[]) => {
                let total = rows.reduce((sum, row) => sum + row.bytes, 0);
                let newlyDisabled = 0;
                for (const row of rows.sort((a, b) => a.savedAt - b.savedAt)) {
                  if (total <= MAX_BYTES) break;
                  if (row.scope === scope || row.disabled || row.bytes === 0)
                    continue;
                  // The startup marker can still match a peer window's epoch.
                  // Keep a disabled manifest so it cannot rebuild past lost fences.
                  manifests.put(disable(row));
                  total -= row.bytes;
                  newlyDisabled++;
                }
                done({ manifest: next, newlyDisabled });
              });
              return;
            }
            done({ manifest: next, newlyDisabled: next.disabled ? 1 : 0 });
          };
          const tombstone = (
            channelId: string,
            removed: RemovalFence,
            removedAt: number,
            size: number,
          ) => {
            const data = { scope, channelId, removed, removedAt };
            const row: Tombstone = { ...data, bytes: byteSize(data) };
            channels.put(row);
            bytes += row.bytes - size;
            return row;
          };
          const evict = (skipSigned: boolean) => {
            then(
              channels.index(OBSERVED).openKeyCursor(range(scope)),
              (cursor) => {
                if (!cursor) {
                  if (skipSigned) evict(false);
                  else finish();
                  return;
                }
                const [, , channelId, size, , , signedKey] = cursor.key as [
                  string,
                  number,
                  string,
                  number,
                  number,
                  string,
                  SignedRemovalKey,
                ];
                const signed = signedRemoval(signedKey);
                if (!skipSigned || !signed) {
                  // A pending update was sized against the live row we are evicting.
                  growth.delete(channelId);
                  count--;
                  if (signed)
                    tombstone(
                      channelId,
                      { version: signed.version, signed },
                      signed.observedAt,
                      size,
                    );
                  else {
                    channels.delete(cursor.primaryKey);
                    bytes -= size;
                  }
                  if (bytes <= MAX_BYTES) {
                    finish();
                    return;
                  }
                }
                cursor.continue();
              },
            );
          };
          const finishChanges = () => {
            if (bytes > MAX_BYTES) evict(true);
            else finish();
          };
          const setChannel = (channelId: string, existing: Row | undefined) => {
            let old = existing && "events" in existing ? existing : undefined;
            const prior =
              existing && "removed" in existing ? existing.removed : undefined;
            let removed = prior;
            let size = existing?.bytes ?? 0;
            let removedAt =
              existing && "removedAt" in existing ? existing.removedAt : 0;
            const removal = removals.get(channelId);
            const priorSigned =
              prior?.signed ?? signedRemoval(old?.signedRemoval);
            let signed = priorSigned;
            if (removal?.version) {
              if (newer(signed?.version, removal.version) === removal.version) {
                const { id, created_at } = removal.version;
                signed = {
                  version: { id, created_at },
                  observedAt: removal.observedAt,
                };
              }
              const version = old?.version ?? removed?.version;
              if (newer(version, removal.version) === removal.version) {
                const { id, created_at } = removal.version;
                removed = {
                  version: { id, created_at },
                  ...(removed?.through === undefined
                    ? {}
                    : { through: removed.through }),
                  ...(signed ? { signed } : {}),
                };
                removedAt = Math.max(removedAt, removal.observedAt);
              }
            }
            if (prior && signed && signed !== priorSigned) {
              removed = { ...removed, signed };
              removedAt = Math.max(removedAt, signed.observedAt);
            }
            const denialAt =
              removal?.through ??
              (removal && !removal.version ? removal.observedAt : 0);
            // A complete scan can refresh a retained row without rewriting it.
            // A scan's own omissions still apply against the row's observation.
            const denialThrough = denialAt < (confirmedAt ?? 0) ? 0 : denialAt;
            const omittedAt =
              complete && !complete.ids.has(channelId) ? complete.startedAt : 0;
            const through = Math.max(denialThrough, omittedAt);
            if (
              through > (removed?.through ?? 0) &&
              (!old || old.observedAt < through)
            ) {
              const version = old
                ? newer(removed?.version, old.version)
                : removed?.version;
              const acceptSame =
                !removal?.version &&
                !denialThrough &&
                ((old && version === old.version) || removed?.acceptSame);
              removed = {
                through,
                ...(version ? { version } : {}),
                ...(acceptSame ? { acceptSame: true } : {}),
                ...(signed ? { signed } : {}),
              };
              removedAt = Math.max(removedAt, through);
            }
            if (removed && removed !== prior) {
              size = tombstone(channelId, removed, removedAt, size).bytes;
              if (old) count--;
              old = undefined;
            }
            if (old && signed !== priorSigned) {
              // Keep the removal evidence even if the incoming channel cannot fit.
              const { bytes: oldBytes, ...data } = old;
              const updated = {
                ...data,
                signedRemoval: signedRemovalKey(signed),
              };
              size = byteSize(updated);
              old = { ...updated, bytes: size };
              channels.put(old);
              bytes += size - oldBytes;
            }
            const incoming = changes.get(channelId) ?? refreshed.get(channelId);
            if (!incoming) return;
            const roster = incoming.events[0];
            if (
              !roster ||
              !fresh(incoming.observedAt, source.savedAt) ||
              // An older queued grant may not have been on disk when the scan ran.
              (!old && incoming.observedAt < checkedAt) ||
              (removed?.through !== undefined &&
                incoming.observedAt <= removed.through) ||
              (signed && newer(signed.version, roster) !== roster) ||
              (removed?.version &&
                newer(removed.version, roster) !== roster &&
                !(removed.acceptSame && removed.version.id === roster.id))
            )
              return;
            const events = mergeEvents(
              incoming.events,
              old,
              source.relayAuthor,
            );
            const observedAt =
              events[0]?.id === roster.id
                ? Math.max(
                    incoming.observedAt,
                    old?.version?.id === roster.id &&
                      old.observedAt <= source.savedAt
                      ? old.observedAt
                      : 0,
                  )
                : (old?.observedAt ?? incoming.observedAt);
            const { id, created_at } = events[0] ?? roster;
            const data = {
              scope,
              channelId,
              events,
              observedAt,
              version: { id, created_at },
              signedRemoval: signedRemovalKey(signed),
            };
            const row = { ...data, bytes: byteSize(data) };
            const delta = row.bytes - size;
            if (delta > 0 || !old)
              growth.set(channelId, { row, delta, added: !old });
            else {
              channels.put(row);
              bytes += delta;
            }
          };
          const ids = new Set([...removals.keys(), ...changes.keys()]);
          const writeChanges = (omitted: string[] = []) => {
            for (const id of omitted) ids.add(id);
            if (reset) {
              for (const id of ids) setChannel(id, undefined);
              finishChanges();
              return;
            }
            let pending = ids.size;
            if (!pending) finishChanges();
            for (const id of ids)
              then(channels.get([scope, id]), (old: Row | undefined) => {
                setChannel(id, old);
                if (!--pending) finishChanges();
              });
          };
          const reconcileOmissions = () => {
            if (complete && !reset) {
              // Read only keys. Fetch row bodies for omissions and dirty rows,
              // and repopulate any included channels another window evicted.
              then(
                channels.index(OBSERVED).getAllKeys(range(scope)),
                (keys) => {
                  const present = new Set(
                    (keys as [string, string][]).map(([, id]) => id),
                  );
                  const missing = [...complete.ids].filter(
                    (id) => !present.has(id) && !changes.has(id),
                  );
                  if (missing.length && readConfirmed) {
                    const entries = readConfirmed(missing);
                    for (const id of missing) {
                      const channel = entries.get(id);
                      if (!channel) continue;
                      refreshed.set(id, channel);
                      ids.add(id);
                    }
                  }
                  writeChanges(
                    [...present].filter((id) => !complete.ids.has(id)),
                  );
                },
              );
              return;
            }
            if (!replaceChannels) {
              writeChanges();
              return;
            }
            then(
              channels.index(OBSERVED).openKeyCursor(range(scope)),
              (cursor) => {
                if (!cursor) {
                  writeChanges();
                  return;
                }
                const [, , channelId, size, , , signedKey] = cursor.key as [
                  string,
                  number,
                  string,
                  number,
                  number,
                  string,
                  SignedRemovalKey,
                ];
                const signed = signedRemoval(signedKey);
                count--;
                if (signed)
                  tombstone(
                    channelId,
                    { version: signed.version, signed },
                    signed.observedAt,
                    size,
                  );
                else {
                  channels.delete(cursor.primaryKey);
                  bytes -= size;
                }
                cursor.continue();
              },
            );
          };
          if (!sweep) {
            reconcileOmissions();
            return;
          }
          const expired = IDBKeyRange.bound(
            [scope],
            [scope, source.savedAt - MAX_AGE],
          );
          then(channels.index(REMOVED).openKeyCursor(expired), (cursor) => {
            if (!cursor) {
              reconcileOmissions();
              return;
            }
            const [, , channelId, size] = cursor.key as [
              string,
              number,
              string,
              number,
            ];
            channels.delete([scope, channelId]);
            bytes -= size;
            cursor.continue();
          });
        });
      })
      .then(
        (result) => {
          for (let i = 0; i < (result.newlyDisabled ?? 0); i++)
            runtimePerformance.rosterCache("disabled");
          return result;
        },
        (error) => {
          runtimePerformance.rosterCache("aborted");
          throw error;
        },
      );
  }
  async function prepare(forWrite = false): Promise<State> {
    if (state && !forWrite) return state;
    state = await reconcile(async () => {
      const data = await legacy.read();
      if (
        data?.discovery === undefined &&
        data?.rosterEpoch &&
        state?.epoch === data.rosterEpoch
      )
        return state;
      previous = undefined;
      const current = await readManifest();
      if (data?.discovery !== undefined) {
        const saved = data.discovery;
        const same =
          current?.epoch === data.rosterEpoch &&
          current?.relayAuthor === saved?.relayAuthor
            ? current
            : undefined;
        const epoch = same?.epoch ?? crypto.randomUUID();
        let manifest: Manifest | undefined;
        if (
          saved &&
          typeof saved.relayAuthor === "string" &&
          fresh(saved.savedAt, Date.now())
        ) {
          const channels = legacyChannels(saved);
          ({ manifest } = await commit(
            epoch,
            { relayAuthor: saved.relayAuthor, savedAt: saved.savedAt },
            channels,
            new Map(),
            { expected: same, replace: true },
          ));
        } else if (same) manifest = same;
        else if (current) await erase();
        // A crash before this commit leaves the legacy snapshot authoritative.
        if (!(await legacy.mark(data, epoch)))
          throw new Error("Could not save roster epoch during migration");
        return { epoch, manifest };
      }
      const epoch = data?.rosterEpoch;
      if (current && epoch && current.epoch === epoch)
        return { epoch, manifest: current };
      if (current) await erase();
      if (epoch || !forWrite) return { epoch, manifest: undefined };
      const next = crypto.randomUUID();
      if (!(await legacy.mark(data, next)))
        throw new Error("Could not save roster epoch during initialization");
      return { epoch: next, manifest: undefined };
    });
    return state;
  }
  async function readChannels(epoch: string, relayAuthor: string, now: number) {
    return database.transact<Channel[] | undefined>(
      "readonly",
      [MANIFEST, CHANNELS],
      (tx, done, then) =>
        then(
          tx.objectStore(MANIFEST).get(scope),
          (saved: Manifest | undefined) => {
            if (saved?.epoch !== epoch || saved.relayAuthor !== relayAuthor)
              return;
            if (!usable(saved, now)) return;
            then(
              tx.objectStore(CHANNELS).index(OBSERVED).getAll(range(scope)),
              (rows: Channel[]) => {
                if (
                  rows.length !== saved.count ||
                  rows.some(
                    (row) =>
                      !Array.isArray(row.events) ||
                      row.events[0]?.kind !== 39002 ||
                      row.events[0].id !== row.version?.id,
                  )
                )
                  return;
                const confirmed = fresh(saved.confirmedAt ?? 0, now);
                done(
                  rows.filter(
                    (row) =>
                      Number.isFinite(row.observedAt) &&
                      row.observedAt <= now &&
                      (confirmed || fresh(row.observedAt, now)),
                  ),
                );
              },
            );
          },
        ),
    );
  }
  return {
    author: () =>
      enqueue(async () => {
        const { manifest } = await prepare();
        return usable(manifest, Date.now()) ? manifest.relayAuthor : undefined;
      }),
    read: (relayAuthor: string, now: number) =>
      enqueue<unknown[] | undefined>(async () => {
        // The author preflight may have run before an older build cleared or
        // replaced the legacy row. Check its marker again before using events.
        state = undefined;
        previous = undefined;
        const { epoch, manifest } = await prepare();
        if (
          !epoch ||
          !usable(manifest, now) ||
          manifest.relayAuthor !== relayAuthor
        )
          return;
        const rows = await readChannels(epoch, relayAuthor, now);
        if (!rows) return;
        previous = new Map(
          rows.map(({ channelId, events, observedAt }) => [
            channelId,
            { signature: signatures(events), observedAt },
          ]),
        );
        return rows.flatMap(({ events }) => events);
      }),
    forgetBaseline() {
      previous = undefined;
    },
    write: (
      source: Source,
      snapshot: ReadonlyMap<string, ConfirmedRoster>,
      removals: ReadonlyMap<string, RosterRemoval> = new Map(),
      complete?: CompleteRoster,
      fullSnapshot?: (
        ids?: Iterable<string>,
      ) => ReadonlyMap<string, ConfirmedRoster>,
    ) =>
      enqueue(async () => {
        let writingEpoch: string | undefined;
        try {
          const { epoch, manifest } = await prepare(true);
          writingEpoch = epoch;
          if (!epoch) throw new Error("Missing roster epoch");
          const incremental =
            fullSnapshot !== undefined && previous !== undefined;
          const entries = incremental
            ? snapshot
            : (fullSnapshot?.() ?? snapshot);
          const next = new Map<string, Baseline>();
          const changes = new Map<string, ConfirmedRoster>();
          for (const [id, entry] of entries) {
            // A lazy rebuild can see evidence received after this save began.
            // Let the save that owns that evidence record it in the baseline.
            if (!fresh(entry.observedAt, source.savedAt)) continue;
            const signature = signatures(entry.events);
            const old = previous?.get(id);
            if (
              old?.signature === signature &&
              ((complete?.startedAt === entry.observedAt &&
                complete.ids.has(id)) ||
                old.observedAt === entry.observedAt ||
                (old.observedAt > entry.observedAt &&
                  old.observedAt <= source.savedAt))
            ) {
              next.set(id, old);
              continue;
            }
            next.set(id, { signature, observedAt: entry.observedAt });
            changes.set(id, entry);
          }
          if (!changes.size && !removals.size && !complete && manifest) return;
          const saved = await commit(epoch, source, changes, removals, {
            expected: manifest,
            scan: complete,
            readConfirmed: fullSnapshot,
          });
          // Keep rejected rows in the baseline. New evidence can retry them
          // without probing them on unrelated saves.
          if (incremental && previous) {
            for (const id of removals.keys()) previous.delete(id);
            if (complete && saved.manifest.checkedAt === complete.startedAt)
              for (const [id, entry] of previous)
                if (
                  !complete.ids.has(id) &&
                  entry.observedAt < complete.startedAt
                )
                  previous.delete(id);
            for (const [id, entry] of next) previous.set(id, entry);
          } else previous = next;
          state = { epoch, manifest: saved.manifest };
        } catch (error) {
          state = undefined;
          previous = undefined;
          if (removals.size || complete) {
            // A failed complete scan may have verified omissions from disk.
            // Keep the older roster from authorizing another offline launch.
            await reconcile(async () => {
              const data = await legacy.read();
              if (complete && !removals.size) {
                const manifest = await readManifest().catch(() => undefined);
                if (
                  manifest?.epoch === writingEpoch &&
                  manifest?.checkedAt !== undefined &&
                  manifest.checkedAt >= complete.startedAt
                )
                  return;
              }
              if (
                data?.discovery
                  ? data.discovery.savedAt <= source.savedAt
                  : writingEpoch !== undefined &&
                    data?.rosterEpoch === writingEpoch
              )
                await legacy.mark(data, crypto.randomUUID());
            }).catch(() => {});
          }
          throw error;
        }
      }),
    clear: (clearLegacy: () => Promise<void>) =>
      enqueue(() =>
        reconcile(async () => {
          state = undefined;
          previous = undefined;
          try {
            await clearLegacy();
          } finally {
            await erase();
          }
        }),
      ),
    usage: async () =>
      (await readManifest().catch(() => undefined))?.bytes ?? 0,
    close: database.close,
  };
}
