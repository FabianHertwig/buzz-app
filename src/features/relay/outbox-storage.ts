import type { OutboxStorage, OutgoingEvent } from "./outbox";

type Row = { operation: OutgoingEvent };

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("buzz-outbox-v2", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("partitions"))
        db.createObjectStore("partitions");
      if (!db.objectStoreNames.contains("events"))
        db.createObjectStore("events", {
          keyPath: ["scope", "id"],
        }).createIndex("scope", "scope");
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () =>
      reject(new Error("Close other Buzz windows to upgrade the outbox"));
  });
}

/** Drops one partition's journal, including its legacy record, after that
 * community's session is disposed: nothing left there can still be delivered. */
export async function purgeOutboxStorage(scope: string) {
  localStorage.removeItem(`buzz-outbox-v1:${scope}`);
  if (typeof indexedDB === "undefined") return;
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["events", "partitions"], "readwrite", {
        durability: "strict",
      });
      const events = tx.objectStore("events");
      for (const partition of [scope, [scope]]) {
        const keys = events
          .index("scope")
          .getAllKeys(IDBKeyRange.only(partition));
        keys.onsuccess = () => {
          for (const key of keys.result) events.delete(key);
        };
      }
      tx.objectStore("partitions").delete(scope);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Outbox purge aborted"));
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** Incremental asynchronous journal, atomically partitioned by relay and viewer. */
export function browserOutboxStorage(scope: string): OutboxStorage {
  let database: Promise<IDBDatabase> | undefined;
  let persisted = new Map<string, OutgoingEvent>();
  // An array key cannot collide with any community's string partition.
  const spill = [scope];
  let overflow = new Set<string>();
  let legacyIds = new Set<string>();
  let ownershipRevision = 0;
  const forgotten = new Map<string, number>();
  const open = () => (database ??= openDatabase());
  const name = (id: string) => `buzz-outbox:${scope}:${id}`;
  // A window publishing a Canvas or recipe save holds that save's lock, so a
  // held lock means the save is in progress. Resolves to its release.
  const reserve = (id: string) =>
    new Promise<() => void>((resolve, reject) => {
      navigator.locks
        .request(name(id), { ifAvailable: true }, (lock) => {
          if (!lock)
            throw new Error("This save is in progress in another window.");
          return new Promise<void>((release) => resolve(release));
        })
        .catch(reject);
    });
  return {
    async lock(id, run) {
      if (!navigator.locks) throw new Error("Window ownership is unavailable.");
      return navigator.locks.request(name(id), run);
    },
    forget(id) {
      forgotten.set(id, ++ownershipRevision);
      persisted.delete(id);
      legacyIds.delete(id);
    },
    async load(options) {
      const db = await open();
      let migrated = false;
      const spilled = new Set<string>();
      const records = await new Promise<readonly OutgoingEvent[]>(
        (resolve, reject) => {
          const tx = db.transaction(["events", "partitions"]);
          const entries = tx
            .objectStore("events")
            .index("scope")
            .getAll(IDBKeyRange.only(scope));
          const extra = tx
            .objectStore("events")
            .index("scope")
            .getAll(IDBKeyRange.only(spill));
          const legacy = tx.objectStore("partitions").get(scope);
          tx.oncomplete = () => {
            try {
              migrated = legacy.result === true;
              const values = entries.result.map((row: Row) => row.operation);
              for (const row of extra.result as Row[]) {
                spilled.add(row.operation.event.id);
                values.push(row.operation);
              }
              // The marker distinguishes a migrated empty journal from an un-migrated one.
              resolve(
                values.length || legacy.result === true
                  ? values
                  : (legacy.result ??
                      JSON.parse(
                        localStorage.getItem(`buzz-outbox-v1:${scope}`) ?? "[]",
                      )),
              );
            } catch (error) {
              reject(error);
            }
          };
          tx.onabort = () => reject(tx.error);
          tx.onerror = () => reject(tx.error);
        },
      );
      // A first save migrates legacy records into the per-event store.
      if (!options?.readOnly) {
        overflow = spilled;
        persisted = migrated
          ? new Map(records.map((item) => [item.event.id, item]))
          : new Map();
        legacyIds = new Set(
          migrated ? [] : records.map((item) => item.event.id),
        );
      }
      return records;
    },
    async save(operations, options) {
      const revision = ownershipRevision;
      const db = await open();
      const retired = options?.retired ?? [];
      if (retired.length && !navigator.locks)
        throw new Error("Window ownership is unavailable.");
      const releases: (() => void)[] = [];
      const release = () => {
        for (const done of releases) done();
      };
      try {
        for (const id of retired) releases.push(await reserve(id));
      } catch (error) {
        release();
        throw error;
      }
      const next = new Map(operations.map((item) => [item.event.id, item]));
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["events", "partitions"], "readwrite", {
          durability: "strict",
        });
        const events = tx.objectStore("events");
        const partitions = tx.objectStore("partitions");
        const migration = legacyIds.size ? partitions.get(scope) : undefined;
        // Checked before this transaction deletes them.
        let refusal: string | undefined;
        // A concurrent window may have moved a row since load. Test both
        // keys in this transaction before updating or retiring it.
        const lookup = (
          id: string,
          apply: (found: Row | undefined) => void,
        ) => {
          const primary = events.get([scope, id]);
          primary.onsuccess = () => {
            if (primary.result) return apply(primary.result);
            const extra = events.get([spill, id]);
            extra.onsuccess = () => apply(extra.result);
          };
        };
        const remove = (id: string) => {
          events.delete([scope, id]);
          events.delete([spill, id]);
        };
        for (const id of retired) {
          lookup(id, (found) => {
            if (found === undefined) {
              if (legacyIds.has(id) && migration?.result !== true) return;
              refusal = "This save was replaced in another window. Try again.";
            } else if (found.operation.recovery)
              refusal = "This save is in progress in another window.";
            else return remove(id);
            tx.abort();
          });
        }
        for (const [id, operation] of next) {
          const old = persisted.get(id);
          const surplus = options?.overflow?.has(id) ?? false;
          const unchanged =
            id !== options?.force &&
            old &&
            old.delivery === operation.delivery &&
            old.error === operation.error &&
            old.refused === operation.refused &&
            old.acknowledged === operation.acknowledged &&
            old.signed?.id === operation.signed?.id &&
            old.recovery?.key === operation.recovery?.key &&
            old.recovery?.value === operation.recovery?.value &&
            old.guarded === operation.guarded;
          if (unchanged && overflow.has(id) === surplus) continue;
          const put = (current?: Row) => {
            events.delete([surplus ? scope : spill, id]);
            // Moving an otherwise unchanged row must preserve another
            // window's newer receipt or delivery status.
            events.put({
              scope: surplus ? spill : scope,
              id,
              operation: unchanged && current ? current.operation : operation,
            });
          };
          if (id === options?.force || (!old && !legacyIds.has(id))) {
            put();
          } else {
            // Another window may have removed this row. Check in the same
            // transaction as the update, including while migrating legacy rows.
            lookup(id, (row) => {
              if (row || (!old && migration?.result !== true)) put(row);
            });
          }
        }
        for (const id of persisted.keys()) if (!next.has(id)) remove(id);
        for (const id of legacyIds) if (!next.has(id)) remove(id);
        partitions.put(true, scope);
        tx.oncomplete = () => {
          // A read can relinquish an ID while this transaction is pending.
          // Do not let completion reclaim deletion ownership of that ID.
          persisted = new Map(
            [...next].filter(([id]) => (forgotten.get(id) ?? 0) <= revision),
          );
          overflow = new Set(options?.overflow);
          legacyIds.clear();
          resolve();
        };
        tx.onabort = () =>
          reject(
            refusal
              ? new Error(refusal)
              : (tx.error ?? new Error("Outbox transaction aborted")),
          );
        tx.onerror = () => {
          if (!refusal) reject(tx.error);
        };
      }).finally(release);
    },
    close() {
      void database?.then(
        (db) => db.close(),
        () => {},
      );
    },
  };
}
