import { afterEach, expect, it, vi } from "vitest";
import { byteSize } from "./budget";
import { createHeadPersistence, type HeadPersistence } from "./persistence";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Store = Partial<IDBObjectStore>;
function transaction(
  abort: () => void,
  run: (cache: HeadPersistence) => Promise<unknown> = (cache) =>
    cache.remove("channel"),
  store: Store = { delete: vi.fn() },
) {
  const tx = {
    abort: vi.fn(abort),
    error: null,
    oncomplete: () => {},
    onabort: () => {},
    onerror: () => {},
    objectStore: () => store,
  };
  const request = {
    onsuccess: () => {},
    result: { transaction: () => tx, close: vi.fn() },
  };
  vi.stubGlobal("indexedDB", { open: () => request });
  const cache = createHeadPersistence("viewer", "relay");
  const result = run(cache);
  request.onsuccess();
  return { tx, result };
}

it("waits for completion when a timeout races an already-finished transaction", async () => {
  vi.useFakeTimers();
  const { tx, result } = transaction(() => {
    throw new DOMException("The transaction has finished", "InvalidStateError");
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(tx.abort).toHaveBeenCalledOnce();
  tx.oncomplete();
  await expect(result).resolves.toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("still aborts and rejects a genuinely stalled transaction", async () => {
  vi.useFakeTimers();
  const { tx, result } = transaction(() => tx.onabort());
  const rejected = expect(result).rejects.toThrow("Cache transaction aborted");
  await vi.advanceTimersByTimeAsync(2000);
  await rejected;
  expect(tx.abort).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects unexpected abort errors instead of leaving the operation pending", async () => {
  vi.useFakeTimers();
  const failure = new Error("Unexpected abort failure");
  const { result } = transaction(() => {
    throw failure;
  });
  const rejected = expect(result).rejects.toBe(failure);
  await vi.advanceTimersByTimeAsync(2000);
  await rejected;
});

function inactivating() {
  const state = { active: true };
  const get = { onsuccess: () => {}, result: undefined };
  const store: Store = {
    get: vi.fn(() => get as unknown as IDBRequest),
    getAll: vi.fn(),
    put: vi.fn(() => {
      if (state.active) return {} as IDBRequest<IDBValidKey>;
      throw new DOMException(
        "Failed to store record in an IDBObjectStore: The transaction is inactive or finished.",
        "TransactionInactiveError",
      );
    }),
  };
  return { state, get, store };
}
const writeStartup = (cache: HeadPersistence) =>
  cache.writeStartup?.({}) ?? Promise.reject();

it("ignores a request result delivered after the timeout aborted its transaction", async () => {
  vi.useFakeTimers();
  const { state, get, store } = inactivating();
  const { tx, result } = transaction(
    () => {
      state.active = false;
    },
    writeStartup,
    store,
  );
  const rejected = expect(result).rejects.toThrow("Cache transaction aborted");
  await vi.advanceTimersByTimeAsync(2000);
  expect(tx.abort).toHaveBeenCalledOnce();
  expect(() => get.onsuccess()).not.toThrow();
  expect(store.put).not.toHaveBeenCalled();
  tx.onabort();
  await rejected;
  expect(vi.getTimerCount()).toBe(0);
});

it("swallows a follow-up request thrown by a browser-initiated abort", async () => {
  vi.useFakeTimers();
  const { state, get, store } = inactivating();
  const { tx, result } = transaction(() => {}, writeStartup, store);
  const rejected = expect(result).rejects.toThrow("Cache transaction aborted");
  await vi.advanceTimersByTimeAsync(0);
  expect(store.get).toHaveBeenCalledOnce();
  state.active = false;
  expect(() => get.onsuccess()).not.toThrow();
  expect(store.put).toHaveBeenCalledOnce();
  expect(store.getAll).not.toHaveBeenCalled();
  tx.onabort();
  await rejected;
  expect(tx.abort).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

const MB = 1024 * 1024;
/** A startup store holding `held`, recording what one profile write keeps. */
function startupStore(
  held: { key: string; bytes: number; savedAt: number; rows?: unknown }[],
) {
  const answer = <T>(result: T) =>
    ({
      result,
      set onsuccess(handler: () => void) {
        handler();
      },
    }) as unknown as IDBRequest<T>;
  return {
    put: vi.fn<
      (row: { key: string; data?: unknown }) => IDBRequest<IDBValidKey>
    >(),
    delete: vi.fn(),
    get: (key: IDBValidKey | IDBKeyRange) =>
      answer(held.find((row) => row.key === key)),
    getAllKeys: () => answer<IDBValidKey[]>(held.map((row) => row.key)),
  };
}

it.each([
  { budget: "missing", record: undefined },
  { budget: "missing rows", record: {} },
  { budget: "non-array rows", record: { rows: {} } },
  { budget: "a null row", record: { rows: [null] } },
  {
    budget: "an invalid row size",
    record: { rows: [{ key: "viewer:relay", bytes: "0", savedAt: 1 }] },
  },
])(
  "evicts the profile mirror before the saved roster with $budget",
  async ({ record }) => {
    vi.useFakeTimers();
    const roster = { key: "viewer:relay", bytes: 6.5 * MB, savedAt: 1 };
    const store = startupStore(
      record
        ? [
            roster,
            {
              key: "!budget:profiles",
              bytes: 8 * MB + 1,
              savedAt: -Infinity,
              ...record,
            },
          ]
        : [roster],
    );
    const { tx, result } = transaction(
      () => {},
      (cache) =>
        cache.writeProfiles?.([{ name: "x".repeat(2 * MB) }]) ??
        Promise.resolve(),
      store,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(store.delete.mock.calls).toEqual([["viewer:relay:profiles"]]);
    expect(store.put).toHaveBeenCalledWith(
      expect.objectContaining({ key: "!budget:profiles", rows: [roster] }),
    );
    tx.oncomplete();
    await expect(result).resolves.toBeUndefined();
  },
);

it("measures only this viewer and relay's saved records", async () => {
  const answer = (result: unknown) => ({
    result,
    set onsuccess(handler: () => void) {
      handler();
    },
  });
  const startup: Record<string, { bytes: number }> = {
    "viewer:relay": { bytes: 5 },
    "viewer:relay:profiles": { bytes: 7 },
    "viewer:other": { bytes: 100 },
  };
  const store = {
    get: (key: string) => answer(startup[key]),
    getAll: () =>
      answer([
        { scope: "viewer:relay", head: { bytes: 11 } },
        { scope: "viewer:other", head: { bytes: 13 } },
      ]),
  };
  const manifests: Record<string, { bytes: number }> = {
    "viewer:relay": { bytes: 17 },
    "viewer:other": { bytes: 19 },
  };
  vi.stubGlobal("indexedDB", {
    open: (name: string) => ({
      set onsuccess(handler: () => void) {
        queueMicrotask(handler);
      },
      result: {
        transaction: () => ({
          objectStore: () =>
            name === "buzz-channel-roster-v1"
              ? { get: (key: string) => answer(manifests[key]) }
              : store,
          set oncomplete(complete: () => void) {
            queueMicrotask(complete);
          },
        }),
        close: vi.fn(),
      },
    }),
  });
  vi.stubGlobal("IDBKeyRange", { lowerBound: () => ({}) });
  const usage = createHeadPersistence("viewer", "relay").usage?.();
  await expect(usage).resolves.toBe(40);
});

it("saves optional events whole in the room saved rosters leave, the earliest giving way", async () => {
  vi.useFakeTimers();
  const store = startupStore([
    { key: "viewer:relay", bytes: 7 * MB, savedAt: 1 },
    { key: "viewer:relay:profiles", bytes: 3 * MB, savedAt: 2 },
    { key: "other:relay:profiles", bytes: MB / 2, savedAt: 0 },
  ]);
  const names = [{ id: "name" }];
  const optional = ["a", "b", "c"].map((id) => ({
    id,
    note: "x".repeat(400 * 1024),
  }));
  const { tx, result } = transaction(
    () => {},
    (cache) => cache.writeProfiles?.(names, optional) ?? Promise.resolve(),
    store,
  );
  await vi.advanceTimersByTimeAsync(0);
  const data = [...names, optional[1], optional[2]];
  expect(
    store.put.mock.calls.find(
      ([row]) => row.key === "viewer:relay:profiles",
    )?.[0],
  ).toEqual({
    key: "viewer:relay:profiles",
    data,
    bytes: byteSize(data),
    savedAt: expect.any(Number),
  });
  // The new copy fits beside the roster; only another identity's gives way.
  expect(store.delete.mock.calls).toEqual([["other:relay:profiles"]]);
  tx.oncomplete();
  await expect(result).resolves.toBeUndefined();
});

it("prunes stale heads in retain and clear using getAllKeys without reading head payloads", async () => {
  const answer = <T>(result: T) =>
    ({
      result,
      set onsuccess(handler: () => void) {
        handler();
      },
    }) as unknown as IDBRequest<T>;
  const keys: IDBValidKey[] = [
    "viewer:https://example.org:keep",
    ["viewer:https://example.org:keep"],
    "viewer:https://example.org:drop",
    ["viewer:https://example.org:drop"],
    "other:https://example.org:drop",
    ["other:https://example.org:drop"],
    "viewer:https://example.org:8443:other-port",
    ["viewer:https://example.org:8443:other-port"],
  ];
  const rows: Record<string, { scope: string; channelId: string }> = {
    "viewer:https://example.org:8443:other-port": {
      scope: "viewer:https://example.org:8443",
      channelId: "other-port",
    },
  };
  const deleted: IDBValidKey[] = [];
  const getAll = vi.fn(() => {
    throw new Error("retain/clear must not deserialize full head payloads");
  });
  const store: Store = {
    getAll: getAll as unknown as IDBObjectStore["getAll"],
    getAllKeys: vi.fn(() => answer(keys)),
    get: vi.fn((key: IDBValidKey | IDBKeyRange) =>
      answer(
        rows[Array.isArray(key) ? String(key[0]) : String(key)] ?? undefined,
      ),
    ),
    delete: vi.fn((key: IDBValidKey | IDBKeyRange) => {
      deleted.push(key as IDBValidKey);
      return {} as IDBRequest<undefined>;
    }),
  };
  vi.stubGlobal("indexedDB", {
    open: () => ({
      set onsuccess(handler: () => void) {
        queueMicrotask(handler);
      },
      result: {
        transaction: () => ({
          objectStore: () => store,
          set oncomplete(complete: () => void) {
            queueMicrotask(complete);
          },
        }),
        close: vi.fn(),
      },
    }),
  });
  vi.stubGlobal("IDBKeyRange", { bound: () => ({}) });
  const cache = createHeadPersistence("viewer", "https://example.org");
  await cache.retain(["keep"]);
  expect(getAll).not.toHaveBeenCalled();
  expect(deleted).toEqual([
    "viewer:https://example.org:drop",
    ["viewer:https://example.org:drop"],
  ]);

  deleted.length = 0;
  await cache.clear();
  expect(getAll).not.toHaveBeenCalled();
  expect(deleted).toContain("viewer:https://example.org:keep");
  expect(deleted).toContainEqual(["viewer:https://example.org:keep"]);
  expect(deleted).toContain("viewer:https://example.org:drop");
  expect(deleted).toContainEqual(["viewer:https://example.org:drop"]);
  expect(deleted).not.toContain("other:https://example.org:drop");
  expect(deleted).not.toContain("viewer:https://example.org:8443:other-port");
});

it("exposes savedAt from readProfilesSnapshot without changing the stored row format", async () => {
  const answer = <T>(result: T) =>
    ({
      result,
      set onsuccess(handler: () => void) {
        handler();
      },
    }) as unknown as IDBRequest<T>;
  const store: Store = {
    get: vi.fn(() =>
      answer({
        data: [{ id: "p1" }],
        savedAt: 1_700_000_000,
        refreshedAt: 1_699_999_000,
      }),
    ),
  };
  vi.stubGlobal("indexedDB", {
    open: () => ({
      set onsuccess(handler: () => void) {
        queueMicrotask(handler);
      },
      result: {
        transaction: () => ({
          objectStore: () => store,
          set oncomplete(complete: () => void) {
            queueMicrotask(complete);
          },
        }),
        close: vi.fn(),
      },
    }),
  });
  const cache = createHeadPersistence("viewer", "relay");
  await expect(cache.readProfilesSnapshot?.()).resolves.toEqual({
    events: [{ id: "p1" }],
    savedAt: 1_700_000_000,
    refreshedAt: 1_699_999_000,
  });
});
