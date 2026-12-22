/** A small in-memory IndexedDB, only as much as the device caches use: object
 * stores with key paths, indexes on key paths (a row missing any is left out),
 * ranges, key cursors and auto-committing transactions. Test-only. Databases
 * live as long as the fake, so a second open of the same name (a restart) sees
 * what the first saved. */
type Key = number | string | Key[];
type Row = Record<string, unknown>;
type Range = { lower: Key; upper: Key };
const rank = (key: Key) =>
  typeof key === "number" ? 0 : typeof key === "string" ? 1 : 2;
function compare(a: Key, b: Key): number {
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      const order = compare(a[index] as Key, b[index] as Key);
      if (order) return order;
    }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}
const pick = (row: Row, path: string) =>
  path.split(".").reduce<unknown>((value, name) => (value as Row)?.[name], row);
function keyAt(row: Row, path: string | string[]): Key | undefined {
  if (Array.isArray(path)) {
    const key = path.map((entry) => pick(row, entry));
    return key.some((part) => part === undefined) ? undefined : (key as Key[]);
  }
  return pick(row, path) as Key | undefined;
}
const within = (key: Key, range?: Range) =>
  !range || (compare(key, range.lower) >= 0 && compare(key, range.upper) <= 0);
const isRange = (target: Key | Range): target is Range =>
  typeof target === "object" && !Array.isArray(target) && "lower" in target;

class StoreData {
  rows = new Map<string, { key: Key; row: Row }>();
  indexes = new Map<string, string | string[]>();
  constructor(readonly keyPath: string | string[]) {}
  entries(range?: Range) {
    return [...this.rows.values()]
      .filter(({ key }) => within(key, range))
      .sort((a, b) => compare(a.key, b.key));
  }
  indexed(name: string, range?: Range) {
    const path = this.indexes.get(name) as string | string[];
    return [...this.rows.values()]
      .flatMap(({ key, row }) => {
        const indexed = keyAt(row, path);
        return indexed !== undefined && within(indexed, range)
          ? [{ key: indexed, primaryKey: key, row }]
          : [];
      })
      .sort(
        (a, b) => compare(a.key, b.key) || compare(a.primaryKey, b.primaryKey),
      );
  }
}
type Database = { stores: Map<string, StoreData>; version: number };
type Pending<T = unknown> = {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
};

export function installFakeIndexedDb(
  stub: (name: string, value: unknown) => void,
) {
  const databases = new Map<string, Database>();
  stub("IDBKeyRange", {
    bound: (lower: Key, upper: Key): Range => ({ lower, upper }),
  });
  stub("indexedDB", {
    open(name: string, version: number) {
      const request = {
        result: undefined as unknown,
        error: null,
        onsuccess: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        let database = databases.get(name);
        const upgrade = !database || database.version < version;
        if (!database) {
          database = { stores: new Map(), version };
          databases.set(name, database);
        }
        const open = database;
        request.result = {
          onversionchange: null,
          close() {},
          objectStoreNames: {
            contains: (store: string) => open.stores.has(store),
          },
          deleteObjectStore: (store: string) => open.stores.delete(store),
          createObjectStore(
            store: string,
            options: { keyPath: string | string[] },
          ) {
            const data = new StoreData(options.keyPath);
            open.stores.set(store, data);
            return {
              createIndex: (index: string, path: string | string[]) =>
                data.indexes.set(index, path),
            };
          },
          transaction(names: string | string[]) {
            const involved = Array.isArray(names) ? names : [names];
            return transaction(open, involved);
          },
        };
        if (upgrade) {
          open.version = version;
          request.onupgradeneeded?.();
        }
        request.onsuccess?.();
      });
      return request;
    },
  });
}

function transaction(database: Database, involved: string[]) {
  let outstanding = 0;
  let finished = false;
  const tx = {
    oncomplete: null as (() => void) | null,
    onabort: null as (() => void) | null,
    onerror: null as (() => void) | null,
    error: null,
    abort() {
      finished = true;
      tx.onabort?.();
    },
    objectStore(name: string) {
      const data = database.stores.get(name);
      if (!data || !involved.includes(name))
        throw new Error("No such store in transaction");
      return view(data);
    },
  };
  /** A request that fires once, after the handler is attached. */
  const once = <T>(result: T): Pending<T> => {
    const pending: Pending<T> = { result, error: null, onsuccess: null };
    outstanding++;
    queueMicrotask(() => {
      pending.onsuccess?.();
      outstanding--;
    });
    return pending;
  };
  const view = (data: StoreData) => ({
    get: (key: Key) =>
      once(structuredClone(data.rows.get(JSON.stringify(key))?.row)),
    put(row: Row) {
      const key = keyAt(row, data.keyPath) as Key;
      data.rows.set(JSON.stringify(key), { key, row: structuredClone(row) });
      return once(key);
    },
    delete(target: Key | Range) {
      if (isRange(target))
        for (const { key } of data.entries(target))
          data.rows.delete(JSON.stringify(key));
      else data.rows.delete(JSON.stringify(target));
      return once(undefined);
    },
    getAll: (range?: Range) =>
      once(data.entries(range).map(({ row }) => structuredClone(row))),
    index: (name: string) => ({
      getAll: (range?: Range) =>
        once(data.indexed(name, range).map(({ row }) => structuredClone(row))),
      getAllKeys: (range?: Range) =>
        once(data.indexed(name, range).map(({ primaryKey }) => primaryKey)),
      openKeyCursor(range?: Range) {
        const found = data.indexed(name, range);
        let at = 0;
        const pending: Pending = { result: null, error: null, onsuccess: null };
        outstanding++;
        const deliver = () =>
          queueMicrotask(() => {
            const entry = found[at];
            pending.result = entry
              ? {
                  key: entry.key,
                  primaryKey: entry.primaryKey,
                  continue: () => {
                    at++;
                    deliver();
                  },
                }
              : null;
            pending.onsuccess?.();
            if (!entry) outstanding--;
          });
        deliver();
        return pending;
      },
    }),
  });
  const settle = () =>
    setTimeout(() => {
      if (finished) return;
      if (outstanding > 0) {
        settle();
        return;
      }
      finished = true;
      tx.oncomplete?.();
    }, 0);
  settle();
  return tx;
}
