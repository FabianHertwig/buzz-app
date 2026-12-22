import { test, expect } from "./source-fixture.mjs";

test("startup saves read only the value being patched after importing the version 2 budget", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const url = `${sourceOrigin}/startup-persistence-test`;
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { createHeadPersistence, MAX_BYTES } = await import(
      "/src/features/relay/persistence.ts"
    );
    const relay = "https://example.org";
    const scope = `viewer-a:${relay}`;
    const otherScope = `viewer-b:${relay}`;
    const otherMirror = `${otherScope}:profiles`;
    const mb = 1024 * 1024;
    const large = (size) => "x".repeat(size * mb);
    const roster = (size) => ({
      discovery: {
        savedAt: Date.now(),
        relayAuthor: "relay-author",
        events: [{ content: large(size) }],
      },
    });
    const row = (key, data) => ({
      key,
      data,
      bytes: JSON.stringify(data).length,
      savedAt: Date.now(),
    });
    const v2 = async (work) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("buzz-channel-heads-v1", 2);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("heads", { keyPath: "key" });
          request.result.createObjectStore("startup", { keyPath: "key" });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction("startup", "readwrite");
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
          work(tx.objectStore("startup"));
        });
      } finally {
        db.close();
      }
    };
    await v2((store) => {
      store.put(row(scope, roster(2)));
      store.put(row(otherScope, roster(2)));
      store.put(row(otherMirror, [large(2)]));
    });

    const persistence = createHeadPersistence("viewer-a", relay);
    const other = createHeadPersistence("viewer-b", relay);
    const measure = async (save) => {
      const reads = [];
      const prototype = IDBObjectStore.prototype;
      const methods = ["get", "getAll", "openCursor"];
      const originals = methods.map((method) => prototype[method]);
      for (const [index, method] of methods.entries()) {
        prototype[method] = function (...args) {
          const request = originals[index].apply(this, args);
          if (this.name === "startup")
            request.addEventListener("success", () => {
              const value = request.result;
              const rows =
                method === "getAll" ? value : [value?.value ?? value];
              for (const row of rows)
                if (row?.data && Object.keys(row.data).length)
                  reads.push(row.key);
            });
          return request;
        };
      }
      try {
        await save();
        return reads.sort();
      } finally {
        for (const [index, method] of methods.entries())
          prototype[method] = originals[index];
      }
    };
    try {
      const startup = () =>
        persistence.writeStartup({ verifiedProfiles: null });
      const importReads = await measure(startup);
      const startupReads = await measure(startup);
      const mirrorReads = await measure(() =>
        persistence.writeProfiles(["required"]),
      );

      await v2((store) => {
        store.delete(otherScope);
        store.delete(otherMirror);
      });
      const clearedReads = await measure(() =>
        persistence.writeProfiles(["required"], [large(5)]),
      );
      const afterClear = (await persistence.readProfiles()).map(
        (value) => value.length,
      );

      await other.writeStartup(roster(2));
      await other.writeProfiles(["other"]);
      const scopedClearReads = await measure(() => other.clear());
      const clearedStartup = await other.readStartup();
      const clearedProfiles = await other.readProfiles();
      const afterScopedClearReads = await measure(() =>
        persistence.writeProfiles(["required"]),
      );

      await v2((store) => {
        // Version 2 writes the existing key and prunes from the full store.
        store.put(row(scope, roster(6)));
        const rows = store.getAll();
        rows.onsuccess = () => {
          let total = 0;
          const mirror = (row) => Number(row.key.endsWith(":profiles"));
          for (const row of rows.result.sort(
            (a, b) => mirror(a) - mirror(b) || b.savedAt - a.savedAt,
          )) {
            total += row.bytes;
            if (total > MAX_BYTES) store.delete(row.key);
          }
        };
      });
      const rebuildReads = await measure(() =>
        persistence.writeProfiles(["required"], [large(3)]),
      );
      return {
        importReads,
        startupReads,
        mirrorReads,
        clearedReads,
        afterClear,
        scopedClearReads,
        clearedStartup,
        clearedProfiles,
        afterScopedClearReads,
        rebuildReads,
        profiles: await persistence.readProfiles(),
        startupSize: (await persistence.readStartup()).discovery.events[0]
          .content.length,
      };
    } finally {
      persistence.close();
      other.close();
    }
  });
  const scope = "viewer-a:https://example.org";
  const otherScope = "viewer-b:https://example.org";
  expect(result.importReads).toEqual([
    scope,
    otherScope,
    `${otherScope}:profiles`,
  ]);
  expect(result.startupReads).toEqual([scope]);
  expect(result.mirrorReads).toEqual([]);
  expect(result.clearedReads).toEqual([]);
  expect(result.afterClear).toEqual([8, 5 * 1024 * 1024]);
  expect(result.scopedClearReads).toEqual([]);
  expect(result.clearedStartup).toBeUndefined();
  expect(result.clearedProfiles).toEqual([]);
  expect(result.afterScopedClearReads).toEqual([]);
  expect(result.rebuildReads).toEqual([scope]);
  expect(result.profiles).toEqual(["required"]);
  expect(result.startupSize).toBe(6 * 1024 * 1024);
});

test("an unchanged sidebar refresh recovers preferences cleared by another connection", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const url = `${sourceOrigin}/sidebar-cache-test`;
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { createHeadPersistence } = await import(
      "/src/features/relay/persistence.ts"
    );
    const { createSidebarPreferencesStore } = await import(
      "/src/features/relay/sidebar-preferences-store.ts"
    );
    const relay = "https://example.org";
    const scope = `viewer:${relay}`;
    const persistence = createHeadPersistence("viewer", relay);
    const peer = createHeadPersistence("viewer", relay);
    const data = {
      sections: [{ id: "work", name: "Work", order: 0 }],
      assignments: { alpha: "work" },
      starred: [],
      muted: [],
    };
    let saving;
    const { writeStartup, restoreMissingPreferences } = persistence;
    persistence.writeStartup = (patch) => (saving = writeStartup(patch));
    persistence.restoreMissingPreferences = (preferences) =>
      (saving = restoreMissingPreferences(preferences));
    const live = createSidebarPreferencesStore({
      available: true,
      read: async () => structuredClone(data),
      persistence,
    });
    const refresh = async () => {
      await live.queries.refresh();
      await saving;
    };
    let legacy;
    const startup = (mode, run) =>
      new Promise((resolve, reject) => {
        const tx = legacy.transaction("startup", mode);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        run(tx.objectStore("startup"));
      });
    const measureRefresh = async () => {
      const prototype = IDBObjectStore.prototype;
      const readMethods = ["get", "getAll", "openCursor"];
      const writeMethods = ["put", "add", "delete", "clear"];
      const methods = [...readMethods, ...writeMethods];
      const originals = methods.map((method) => prototype[method]);
      let reads = 0;
      let writes = 0;
      for (const [index, method] of methods.entries()) {
        prototype[method] = function (...args) {
          if (this.name === "startup") {
            if (writeMethods.includes(method)) writes++;
            else if (method !== "get" || args[0] !== "!budget:profiles")
              reads++;
          }
          return originals[index].apply(this, args);
        };
      }
      try {
        await refresh();
        return { reads, writes };
      } finally {
        for (const [index, method] of methods.entries())
          prototype[method] = originals[index];
      }
    };
    try {
      await refresh();
      const before = (await peer.readStartup())?.preferences;
      legacy = await new Promise((resolve, reject) => {
        const request = indexedDB.open("buzz-channel-heads-v1", 2);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const healthy = await measureRefresh();

      const newer = {
        preferences: {
          savedAt: before.savedAt + 1,
          data: { ...data, assignments: { beta: "work" } },
        },
      };
      await startup("readwrite", (store) => {
        store.put({
          key: scope,
          data: newer,
          bytes: JSON.stringify(newer).length,
          savedAt: newer.preferences.savedAt,
        });
        // Version 2 eviction drops the oversized budget row.
        store.delete("!budget:profiles");
      });
      const fallback = await measureRefresh();
      const afterLegacyWrite = (await peer.readStartup())?.preferences;

      await peer.clear();
      await refresh();
      const afterClear = (await peer.readStartup())?.preferences?.data
        .assignments;

      await peer.clear();
      await peer.writeStartup({ verifiedProfiles: null });
      await refresh();
      const afterRecreate = await peer.readStartup();

      const refreshDuringClear = async (cache) => {
        const { promise: held, resolve: signalHeld } = Promise.withResolvers();
        const { promise: release, resolve: releaseLock } =
          Promise.withResolvers();
        const lock = navigator.locks.request(
          `buzz-channel-roster:${scope}`,
          () => {
            signalHeld();
            return release;
          },
        );
        await held;
        const clearing = cache.clear().then(
          () => undefined,
          (error) => error.message,
        );
        try {
          await live.queries.refresh();
          // Allow a misplaced startup transaction to finish while clear waits.
          await peer.readStartup();
        } finally {
          releaseLock();
          await lock;
        }
        const error = await clearing;
        await saving;
        const restored = (await peer.readStartup())?.preferences?.data
          .assignments;
        return { error, restored };
      };
      const afterQueuedPeerClear = await refreshDuringClear(peer);
      const afterQueuedLocalClear = await refreshDuringClear(persistence);

      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        const [, mode] = args;
        if (this.name === "buzz-channel-roster-v1" && mode === "readwrite")
          throw new Error("Roster write unavailable");
        return transaction.apply(this, args);
      };
      let afterFailedErase;
      try {
        afterFailedErase = await refreshDuringClear(persistence);
      } finally {
        IDBDatabase.prototype.transaction = transaction;
      }
      return {
        before: before.data.assignments,
        healthy,
        fallback,
        afterLegacyWrite,
        newer: newer.preferences,
        afterClear,
        afterRecreate,
        afterQueuedPeerClear,
        afterQueuedLocalClear,
        afterFailedErase,
      };
    } finally {
      legacy?.close();
      live.dispose();
      persistence.close();
      peer.close();
    }
  });
  expect(result.before).toEqual({ alpha: "work" });
  expect(result.healthy).toEqual({ reads: 0, writes: 0 });
  expect(result.fallback).toEqual({ reads: 1, writes: 0 });
  expect(result.afterLegacyWrite).toEqual(result.newer);
  expect(result.afterClear).toEqual({ alpha: "work" });
  expect(result.afterRecreate).toMatchObject({
    verifiedProfiles: null,
    preferences: { data: { assignments: { alpha: "work" } } },
  });
  expect(result.afterQueuedPeerClear).toEqual({ restored: { alpha: "work" } });
  expect(result.afterQueuedLocalClear).toEqual({ restored: { alpha: "work" } });
  expect(result.afterFailedErase).toEqual({
    error: "Roster write unavailable",
    restored: { alpha: "work" },
  });
});

test("a head saved days ago stays on disk and one past a week is dropped", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const url = `${sourceOrigin}/relay-head-persistence-test`;
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { createHeadPersistence } = await import(
      "/src/features/relay/persistence.ts"
    );
    const day = 24 * 60 * 60 * 1000;
    let now = Date.now();
    Date.now = () => now;
    const cache = createHeadPersistence("viewer-a", "https://example.org");
    const head = (channelId, age) => ({
      channelId,
      events: [{ content: channelId }],
      profiles: [],
      savedAt: now - age,
    });
    const read = async () => (await cache.read()).map((row) => row.channelId);
    await cache.write(head("recent", 3 * day));
    await cache.write(head("expired", 7 * day));
    // A later write prunes by age; the three-day head must survive it.
    await cache.write(head("fresh", 0));
    const kept = await read();
    const stored = await new Promise((resolve, reject) => {
      const request = indexedDB.open("buzz-channel-heads-v1", 2);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const keys = request.result
          .transaction("heads")
          .objectStore("heads")
          .getAllKeys();
        keys.onerror = () => reject(keys.error);
        keys.onsuccess = () => {
          request.result.close();
          resolve(keys.result);
        };
      };
    });
    // With no write to prune it, a head that reaches a week is still not read.
    now += 4 * day;
    const later = await read();
    cache.close();
    return { kept, stored, later };
  });
  const key = (channelId) => `viewer-a:https://example.org:${channelId}`;
  expect(result).toEqual({
    kept: ["fresh", "recent"],
    // Each head's history, then its metadata: neither for the expired head.
    stored: [key("fresh"), key("recent"), [key("fresh")], [key("recent")]],
    later: ["fresh"],
  });
});

test("cached heads preserve the budget through an aborted save and version 2 cleanup", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const url = `${sourceOrigin}/relay-head-persistence-test`;
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { createHeadPersistence } = await import(
      "/src/features/relay/persistence.ts"
    );
    const relay = "https://example.org";
    const viewers = ["viewer-a", "viewer-b"];
    const now = Date.now();
    const head = (i) => ({
      channelId: `channel-${i}`,
      events: [{ content: `message-${i}` }],
      profiles: [],
      savedAt: now - 100 + i,
    });
    const scopes = viewers.map((viewer) => `${viewer}:${relay}`);
    const openV2 = () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("buzz-channel-heads-v1", 2);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("heads", { keyPath: "key" });
          request.result.createObjectStore("startup", { keyPath: "key" });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const writeV2 = async (names, write) => {
      const db = await openV2();
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(names, "readwrite");
          write(tx);
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    };
    await writeV2("heads", (tx) => {
      for (let i = 0; i < 64; i++) {
        const row = head(i);
        const scope = scopes[i % 2];
        tx.objectStore("heads").put({
          ...row,
          scope,
          key: `${scope}:${row.channelId}`,
          bytes: JSON.stringify(row).length,
        });
      }
    });

    let stores = viewers.map((viewer) => createHeadPersistence(viewer, relay));
    const snapshot = () => Promise.all(stores.map((store) => store.read()));
    await stores[1].write(head(63));
    const initialized = await snapshot();
    const prototype = IDBObjectStore.prototype;
    const methods = ["get", "getAll", "openCursor"];
    const read = methods.map((method) => prototype[method]);
    const remove = prototype.delete;
    let saving = false;
    let fullHeadReads = 0;
    let abortSave = true;
    let overlappingRemove;
    for (const [i, method] of methods.entries()) {
      prototype[method] = function (...args) {
        const query = args[0];
        if (
          saving &&
          this.name === "heads" &&
          !Array.isArray(query) &&
          !Array.isArray(query?.lower)
        )
          fullHeadReads++;
        return read[i].apply(this, args);
      };
    }
    prototype.delete = function (key) {
      const request = remove.call(this, key);
      if (this.name === "heads" && key === `${scopes[0]}:channel-0`) {
        if (abortSave) queueMicrotask(() => this.transaction.abort());
        else overlappingRemove = stores[1].remove("channel-63");
      }
      return request;
    };
    try {
      const retry = head(64);
      const aborted = await stores[0].write(retry).then(
        () => false,
        () => true,
      );
      const rolledBack = await snapshot();
      abortSave = false;
      saving = true;
      await stores[0].write(retry);
      await overlappingRemove;
      // A removed head must free its slot in the shared budget.
      await stores[0].write(head(65));
      saving = false;
      for (const store of stores) store.close();
      stores = viewers.map((viewer) => createHeadPersistence(viewer, relay));
      const reopened = await snapshot();
      // A version 2 point delete removes the history but leaves its metadata.
      await writeV2("heads", (tx) => {
        tx.objectStore("heads").delete(`${scopes[1]}:channel-59`);
      });
      const replacement = head(66);
      await stores[1].write(replacement);
      saving = true;
      await stores[1].write(replacement);
      saving = false;
      const refilled = await snapshot();
      const legacyOverwrite = {
        ...head(65),
        events: [{ content: "saved by version 2" }],
      };
      let legacyVisible;
      await writeV2("heads", (tx) => {
        const heads = tx.objectStore("heads");
        const rows = heads.getAll();
        rows.onsuccess = () => {
          // A v2 reader restores recent rows. Its next write prunes expired
          // rows, including any metadata the current build added.
          const cutoff = Date.now() - 24 * 60 * 60 * 1000;
          legacyVisible = scopes.map((scope) =>
            rows.result
              .filter((row) => row.scope === scope && row.savedAt > cutoff)
              .sort((a, b) => b.savedAt - a.savedAt)
              .slice(0, 64),
          );
          heads.put({
            ...legacyOverwrite,
            key: `${scopes[0]}:channel-65`,
            scope: scopes[0],
            bytes: JSON.stringify(legacyOverwrite).length,
          });
          for (const row of rows.result)
            if (row.savedAt <= cutoff) heads.delete(row.key);
        };
      });
      const ordinaryReads = fullHeadReads;
      saving = true;
      await stores[1].write(replacement);
      const rebuildReads = fullHeadReads - ordinaryReads;
      fullHeadReads = ordinaryReads;
      await stores[1].write(replacement);
      saving = false;
      const rebuilt = await snapshot();
      await Promise.all(
        stores.map((store) => store.writeProfiles(["profile"])),
      );
      for (const store of stores) store.close();

      await writeV2(["heads", "startup"], (tx) => {
        // The shipped version 2 clear removes these startup keys and all
        // stored heads for the selected viewer and community.
        const startup = tx.objectStore("startup");
        startup.delete(scopes[0]);
        startup.delete(`${scopes[0]}:profiles`);
        const heads = tx.objectStore("heads");
        // Leave an orphan in the other scope for the current clear to remove.
        heads.delete(`${scopes[1]}:channel-61`);
        const rows = heads.getAll();
        rows.onsuccess = () => {
          for (const row of rows.result)
            if (row.scope === scopes[0]) heads.delete(row.key);
        };
      });
      stores = viewers.map((viewer) => createHeadPersistence(viewer, relay));
      const afterLegacyClear = await snapshot();
      const profiles = await Promise.all(
        stores.map((store) => store.readProfiles()),
      );
      await stores[1].clear();
      const inspection = await openV2();
      const remaining = await new Promise((resolve, reject) => {
        const tx = inspection.transaction("heads");
        const count = tx.objectStore("heads").count();
        tx.oncomplete = () => resolve(count.result);
        tx.onabort = () => reject(tx.error);
      });
      inspection.close();
      const content = "x".repeat(3 * 1024 * 1024);
      for (const i of [67, 68, 69])
        await stores[i % 2].write({ ...head(i), events: [{ content }] });
      const underByteLimit = (await snapshot()).map((rows) =>
        rows.map((row) => row.channelId),
      );
      return {
        initialized,
        rolledBack,
        aborted,
        fullHeadReads,
        reopened,
        refilled,
        legacyVisible,
        rebuilt,
        rebuildReads,
        afterLegacyClear,
        profiles,
        remaining,
        underByteLimit,
      };
    } finally {
      for (const [i, method] of methods.entries()) prototype[method] = read[i];
      prototype.delete = remove;
      for (const store of stores) store.close();
    }
  });
  expect(result.initialized.map((rows) => rows.length)).toEqual([32, 32]);
  expect(result.initialized[0][0].events).toEqual([{ content: "message-62" }]);
  expect(result.initialized[1][0].events).toEqual([{ content: "message-63" }]);
  expect(result.aborted).toBe(true);
  expect(result.rolledBack).toEqual(result.initialized);
  expect(result.reopened[0].slice(0, 2).map((row) => row.channelId)).toEqual([
    "channel-65",
    "channel-64",
  ]);
  expect(result.reopened[0].slice(2)).toEqual(
    result.initialized[0].slice(0, -1),
  );
  expect(result.reopened[1]).toEqual(result.initialized[1].slice(1));
  expect(result.refilled[0]).toEqual(result.reopened[0]);
  expect(result.refilled[1][0].channelId).toBe("channel-66");
  expect(result.refilled[1].slice(1)).toEqual(
    result.reopened[1].filter((row) => row.channelId !== "channel-59"),
  );
  expect(result.legacyVisible).toEqual(result.refilled);
  expect(result.rebuildReads).toBe(1);
  expect(result.rebuilt[0][0].events).toEqual([
    { content: "saved by version 2" },
  ]);
  expect(result.rebuilt[0].slice(1)).toEqual(result.refilled[0].slice(1));
  expect(result.rebuilt[1]).toEqual(result.refilled[1]);
  expect(result.fullHeadReads).toBe(0);
  expect(result.afterLegacyClear).toEqual([
    [],
    result.refilled[1].filter((row) => row.channelId !== "channel-61"),
  ]);
  expect(result.profiles).toEqual([[], ["profile"]]);
  expect(result.remaining).toBe(0);
  expect(result.underByteLimit).toEqual([["channel-68"], ["channel-69"]]);
});

test("startup roster saves keep newer peer events and apply changes at the byte limit", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const url = `${sourceOrigin}/relay-roster-persistence-test`;
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(url);
  const saved = await page.evaluate(async () => {
    const { createHeadPersistence } = await import(
      "/src/features/relay/persistence.ts"
    );
    const { keypair, signed } = await import("/src/features/relay/testing.ts");
    const key = keypair();
    const viewer = "1".repeat(64);
    const origin = "https://example.org";
    const source = { relayAuthor: key.pubkey, savedAt: Date.now() };
    const open = () => createHeadPersistence(viewer, origin);
    const first = open();
    const peer = open();
    const reopened = open();
    const afterClear = open();
    const entries = new Map();
    const event = (channel, kind, created_at, content, tags) =>
      signed(key, {
        kind,
        created_at,
        content,
        tags: [["d", channel], ...tags],
      });
    const channelEvents = (id, version, bytes = 0) => [
      event(id, 39002, 1, "", [["p", viewer]]),
      event(id, 39000, version, "x".repeat(bytes), [["name", id]]),
    ];
    const channel = (id, version, bytes) => ({
      events: channelEvents(id, version, bytes),
      observedAt: source.savedAt,
    });
    const alpha = channel("alpha", 1);
    const beta = channel("beta", 1, 4_000_000);
    const gamma = channel("gamma", 1, 3_000_000);
    await first.writeStartup({
      discovery: {
        ...source,
        events: [...alpha.events, ...beta.events, ...gamma.events],
      },
      preferences: {
        savedAt: source.savedAt,
        data: {
          sections: [],
          assignments: {},
          starred: [],
          muted: [],
          sort: {},
        },
      },
    });
    try {
      await first.roster.read(source.relayAuthor, source.savedAt);
      const legacy = await first.readStartup();
      await peer.roster.read(source.relayAuthor, source.savedAt);
      entries.set("alpha", channel("alpha", 3));
      entries.set("beta", beta);
      entries.set("gamma", gamma);
      await first.roster.write(source, entries);

      const stale = new Map(entries);
      stale.set("alpha", channel("alpha", 2));
      stale.set("beta", channel("beta", 2, 7_800_000));
      stale.delete("gamma");
      stale.set("delta", channel("delta", 1, 1_000_000));
      const remove = (id) =>
        new Map([
          [
            id,
            {
              version: event(id, 39002, 2, "", []),
              observedAt: source.savedAt,
            },
          ],
        ]);
      await peer.roster.write(source, stale, remove("gamma"));
      const restored = await reopened.roster.read(
        source.relayAuthor,
        source.savedAt,
      );
      const sizes = restored
        ?.filter(({ kind }) => kind === 39000)
        .map((event) => ({
          channel: event.tags[0][1],
          version: event.created_at,
          bytes: event.content.length,
        }));
      stale.delete("alpha");
      stale.set("beta", channel("beta", 3, 8_390_000));
      stale.delete("delta");
      await peer.roster.write(source, stale, remove("alpha"));
      const afterOversizedUpdate = await reopened.roster.read(
        source.relayAuthor,
        source.savedAt,
      );
      const original = IDBObjectStore.prototype.get;
      const routineReads = [];
      IDBObjectStore.prototype.get = function (...args) {
        if (
          this.transaction.db.name === "buzz-channel-roster-v1" &&
          this.name === "channels"
        )
          routineReads.push(args[0][1]);
        return original.apply(this, args);
      };
      try {
        stale.set("epsilon", channel("epsilon", 1));
        await peer.roster.write(source, stale);
      } finally {
        IDBObjectStore.prototype.get = original;
      }
      await peer.clear();
      return {
        routineReads,
        sizes,
        afterOversizedUpdate: afterOversizedUpdate
          ?.filter(({ kind }) => kind === 39000)
          .map((event) => [event.tags[0][1], event.created_at]),
        migrated:
          legacy?.rosterEpoch === undefined
            ? undefined
            : {
                hasDiscovery: "discovery" in legacy,
                preferences: legacy.preferences.data.sections,
              },
        cleared: (await afterClear.roster.author()) === undefined,
      };
    } finally {
      for (const cache of [first, peer, reopened, afterClear]) cache.close();
    }
  });
  expect(saved).toEqual({
    routineReads: ["epsilon"],
    sizes: [
      { channel: "alpha", version: 3, bytes: 0 },
      { channel: "beta", version: 2, bytes: 7_800_000 },
    ],
    afterOversizedUpdate: [["beta", 2]],
    migrated: { hasDiscovery: false, preferences: [] },
    cleared: true,
  });
});

for (const keepSigned of [false, true]) {
  test(`roster overflow evicts ${keepSigned ? "unsigned rows before rows carrying a signed removal" : "the oldest live row"}`, async ({
    page,
    context,
    sourceOrigin,
  }) => {
    const url = `${sourceOrigin}/relay-roster-persistence-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(url);
    const result = await page.evaluate(async (keepSigned) => {
      const { createHeadPersistence } = await import(
        "/src/features/relay/persistence.ts"
      );
      const { byteSize } = await import("/src/features/relay/budget.ts");
      const { keypair, signed } = await import(
        "/src/features/relay/testing.ts"
      );
      const key = keypair();
      const viewer = "1".repeat(64);
      const cache = createHeadPersistence(viewer, "https://example.org");
      const start = Date.now();
      const maxBytes = 8 * 1024 * 1024;
      const source = (offset) => ({
        relayAuthor: key.pubkey,
        savedAt: start + offset,
      });
      const roster = (id, version, joined = true) =>
        signed(key, {
          kind: 39002,
          created_at: version,
          content: "",
          tags: [["d", id], ...(joined ? [["p", viewer]] : [])],
        });
      const oldGrant = roster("oldest", 1);
      const rejoin = roster("oldest", 3);
      const removal = roster("oldest", 2, false);
      const save = (id, event, offset, padding = 0, version = 1) => [
        id,
        {
          events: [
            event,
            signed(key, {
              kind: 39000,
              created_at: version,
              content: "x".repeat(padding),
              tags: [
                ["d", id],
                ["name", id],
              ],
            }),
          ],
          observedAt: start + offset,
        },
      ];
      let db;
      try {
        await cache.roster.write(
          source(0),
          new Map([save("oldest", oldGrant, 0)]),
        );
        if (keepSigned)
          await cache.roster.write(
            source(1),
            new Map(),
            new Map([["oldest", { version: removal, observedAt: start + 1 }]]),
          );
        const oldest = keepSigned ? rejoin : oldGrant;
        const newest = roster("newest", 1);
        await cache.roster.write(
          source(3),
          new Map([save("oldest", oldest, 2), save("newest", newest, 3)]),
        );
        db = await new Promise((resolve, reject) => {
          const request = indexedDB.open("buzz-channel-roster-v1");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const inspect = () =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(["manifest", "channels"], "readonly");
            const manifests = tx.objectStore("manifest").getAll();
            const rows = tx.objectStore("channels").getAll();
            tx.oncomplete = () => resolve([manifests.result[0], rows.result]);
            tx.onabort = () => reject(tx.error);
          });
        const [initial] = await inspect();
        const padded = keepSigned ? "oldest" : "newest";
        await cache.roster.write(
          source(3),
          new Map([
            save(
              padded,
              keepSigned ? oldest : newest,
              keepSigned ? 2 : 3,
              maxBytes - initial.bytes,
              2,
            ),
          ]),
        );
        const [filled] = await inspect();
        await cache.roster.write(
          source(4),
          new Map(),
          new Map([["absent", { observedAt: start + 4 }]]),
        );
        const [manifest, rows] = await inspect();
        const storedBytes = (rows) =>
          rows.reduce(
            (sum, { bytes: _bytes, ...row }) => sum + byteSize(row),
            0,
          );
        let evictedRemoval;
        let restored;
        if (keepSigned && !manifest.disabled) {
          const removals = new Map(
            Array.from({ length: 12 }, (_, i) => [
              `removed-${i}`,
              { observedAt: start + 5 },
            ]),
          );
          await cache.roster.write(source(5), new Map(), removals);
          // Use fresh local evidence to isolate the persisted version check.
          await cache.roster.write(
            source(6),
            new Map([save("oldest", oldGrant, 6)]),
          );
          const [afterManifest, afterEviction] = await inspect();
          evictedRemoval =
            afterEviction.find((row) => row.channelId === "oldest")?.removed
              ?.signed?.version?.id === removal.id;
          evictedRemoval &&=
            afterManifest.bytes === storedBytes(afterEviction) &&
            afterEviction.filter((row) => row.removed).length === 14;
          restored = (await cache.roster.read(key.pubkey, start + 6))?.length;
        }
        return {
          atLimit: filled.bytes === maxBytes,
          disabled: manifest.disabled ?? false,
          live: rows.filter((row) => row.events).map((row) => row.channelId),
          removals: rows
            .filter((row) => row.removed)
            .map((row) => row.channelId),
          count: manifest.count,
          bytesMatch: manifest.bytes === storedBytes(rows),
          evictedRemoval,
          restored,
        };
      } finally {
        db?.close();
        cache.close();
      }
    }, keepSigned);
    expect(result).toEqual({
      atLimit: true,
      disabled: false,
      live: [keepSigned ? "oldest" : "newest"],
      removals: ["absent"],
      count: 1,
      bytesMatch: true,
      evictedRemoval: keepSigned ? true : undefined,
      restored: keepSigned ? 0 : undefined,
    });
  });
}

test("removal records alone can disable startup roster saves", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const url = `${sourceOrigin}/relay-roster-persistence-test`;
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { createHeadPersistence } = await import(
      "/src/features/relay/persistence.ts"
    );
    const { byteSize } = await import("/src/features/relay/budget.ts");
    const cache = createHeadPersistence("1".repeat(64), "https://example.org");
    const source = { relayAuthor: "2".repeat(64), savedAt: Date.now() };
    const maxBytes = 8 * 1024 * 1024;
    // Use wide keys to reach the byte cap with fewer IndexedDB operations.
    const channelId = (suffix) => "界".repeat(250) + suffix.padStart(6, "0");
    let db;
    try {
      await cache.roster.write(source, new Map());
      db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("buzz-channel-roster-v1");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction(["manifest", "channels"], "readwrite");
        const manifests = tx.objectStore("manifest");
        const channels = tx.objectStore("channels");
        const request = manifests.getAll();
        request.onsuccess = () => {
          const [manifest] = request.result;
          const version = { id: "a".repeat(64), created_at: 1 };
          const fence = {
            scope: manifest.scope,
            channelId: channelId("0"),
            removed: {
              through: source.savedAt,
              version,
              signed: { version, observedAt: source.savedAt },
            },
            removedAt: source.savedAt,
          };
          const bytes = byteSize(fence);
          const count = Math.floor(maxBytes / bytes);
          for (let i = 0; i < count; i++)
            channels.put({
              ...fence,
              channelId: channelId(i.toString(16)),
              bytes,
            });
          manifests.put({ ...manifest, bytes: count * bytes });
        };
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      await cache.roster.write(
        { ...source, savedAt: source.savedAt + 1 },
        new Map(),
        new Map(
          ["added1", "added2"].map((suffix) => [
            channelId(suffix),
            { observedAt: source.savedAt + 1 },
          ]),
        ),
      );
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(["manifest", "channels"], "readonly");
        const manifests = tx.objectStore("manifest").getAll();
        const rows = tx.objectStore("channels").count();
        tx.oncomplete = () => {
          const [{ disabled, bytes, count }] = manifests.result;
          resolve({ disabled, bytes, count, rows: rows.result });
        };
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db?.close();
      cache.close();
    }
  });
  expect(result).toEqual({ disabled: true, bytes: 0, count: 0, rows: 0 });
});

test("a peer cannot rebuild a roster after another scope evicts its removal records", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const url = `${sourceOrigin}/relay-roster-persistence-test`;
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { createHeadPersistence } = await import(
      "/src/features/relay/persistence.ts"
    );
    const { keypair, signed } = await import("/src/features/relay/testing.ts");
    const key = keypair();
    const viewer = "1".repeat(64);
    const open = () => createHeadPersistence(viewer, "https://example.org");
    const first = open();
    const peer = open();
    const reopened = open();
    const other = createHeadPersistence(viewer, "https://other.example.org");
    const empty = createHeadPersistence(viewer, "https://empty.example.org");
    const start = Date.now();
    const source = (offset) => ({
      relayAuthor: key.pubkey,
      savedAt: start + offset,
    });
    const roster = (id, created_at, joined = true) =>
      signed(key, {
        kind: 39002,
        created_at,
        content: "",
        tags: [["d", id], ...(joined ? [["p", viewer]] : [])],
      });
    const row = (id, offset, size = 0) => ({
      observedAt: start + offset,
      events: [
        roster(id, 1),
        ...(size
          ? [
              signed(key, {
                kind: 39000,
                created_at: 1,
                content: "x".repeat(size),
                tags: [["d", id]],
              }),
            ]
          : []),
      ],
    });
    const removed = row("removed", 0);
    try {
      await empty.roster.write(source(0), new Map());
      await first.roster.write(
        source(0),
        new Map([
          ["removed", removed],
          ["large", row("large", 0, 5_000_000)],
        ]),
      );
      await peer.roster.read(key.pubkey, start);
      await first.roster.write(
        source(1),
        new Map(),
        new Map([
          [
            "removed",
            { version: roster("removed", 2, false), observedAt: start + 1 },
          ],
        ]),
      );
      await other.roster.write(
        source(2),
        new Map([["other", row("other", 2, 4_000_000)]]),
      );
      await empty.roster.write(source(3), new Map([["new", row("new", 3)]]));
      const stale = new Map([
        ["removed", { ...removed, observedAt: start + 3 }],
      ]);
      await peer.roster
        .write(source(3), stale, undefined, undefined, () => stale)
        .catch(() => {});
      await peer.roster.write(
        source(4),
        stale,
        undefined,
        undefined,
        () => stale,
      );
      const afterEviction = await reopened.roster.read(key.pubkey, start + 4);
      const otherRestored = await other.roster.read(key.pubkey, start + 4);
      const emptyRestored = await empty.roster.read(key.pubkey, start + 4);
      await first.clear();
      await peer.roster.write(source(5), new Map([["fresh", row("fresh", 5)]]));
      const afterClear = await reopened.roster.read(key.pubkey, start + 5);
      return {
        evicted: afterEviction === undefined,
        other: otherRestored?.find(({ kind }) => kind === 39002)?.tags[0][1],
        newlyPopulated: emptyRestored?.find(({ kind }) => kind === 39002)
          ?.tags[0][1],
        recovered: afterClear?.find(({ kind }) => kind === 39002)?.tags[0][1],
      };
    } finally {
      for (const cache of [first, peer, reopened, other, empty]) cache.close();
    }
  });
  expect(result).toEqual({
    evicted: true,
    other: "other",
    newlyPopulated: "new",
    recovered: "fresh",
  });
});

test("peer roster saves respect signed removals and complete-scan confirmations", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const url = `${sourceOrigin}/relay-roster-persistence-test`;
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { createHeadPersistence } = await import(
      "/src/features/relay/persistence.ts"
    );
    const { keypair, signed } = await import("/src/features/relay/testing.ts");
    const key = keypair();
    const viewer = "1".repeat(64);
    const open = () => createHeadPersistence(viewer, "https://example.org");
    const first = open();
    const peer = open();
    const reopened = open();
    const start = Date.now();
    const source = (savedAt) => ({ relayAuthor: key.pubkey, savedAt });
    const roster = (id, created_at, joined = true) =>
      signed(key, {
        kind: 39002,
        created_at,
        content: "",
        tags: [["d", id], ...(joined ? [["p", viewer]] : [])],
      });
    const save = (event, observedAt, name) => {
      const id = event.tags[0][1];
      const events = [event];
      if (name)
        events.push(
          signed(key, {
            kind: 39000,
            created_at: event.created_at + 1,
            content: "",
            tags: [
              ["d", id],
              ["name", name],
            ],
          }),
        );
      return [id, { events, observedAt }];
    };
    const restored = async (at) =>
      (await reopened.roster.read(key.pubkey, at))
        ?.filter(({ kind }) => kind === 39002)
        .map(({ tags, created_at }) => [tags[0][1], created_at]);
    const signedGrant = roster("signed", 1);
    const signedRemoval = new Map([
      [
        "signed",
        { version: roster("signed", 2, false), observedAt: start + 1 },
      ],
    ]);
    const rejoin = roster("signed", 3);
    const kept = roster("kept", 1);
    const omitted = roster("omitted", 1);
    const newer = roster("newer-peer", 1);
    try {
      await first.roster.write(
        source(start),
        new Map([save(signedGrant, start)]),
      );
      await peer.roster.read(key.pubkey, start);
      await first.roster.write(source(start + 1), new Map(), signedRemoval);
      await peer.roster.write(
        source(start + 2),
        new Map([save(signedGrant, start, "stale rename")]),
      );
      const afterStaleRename = await restored(start + 2);
      await first.roster.write(
        source(start + 3),
        new Map([save(rejoin, start + 3)]),
      );
      await peer.roster.write(source(start + 4), new Map(), signedRemoval);
      const afterDelayedRemoval = await restored(start + 4);

      await peer.roster.write(
        source(start + 5),
        new Map([save(kept, start + 5)]),
      );
      await first.roster.write(
        source(start + 6),
        new Map([save(omitted, start + 6), save(newer, start + 6)]),
      );
      await first.roster.write(
        source(start + 8),
        new Map([save(newer, start + 8)]),
      );
      const retained = new Map([save(kept, start + 7)]);
      await peer.roster.write(source(start + 9), retained, undefined, {
        ids: new Set(["kept"]),
        startedAt: start + 7,
      });
      await first.roster.write(
        source(start + 10),
        new Map([save(omitted, start + 6, "stale rename")]),
        new Map([["kept", { observedAt: start + 6 }]]),
      );
      const afterCompleteScan = await restored(start + 10);
      await first.roster.write(
        source(start + 11),
        new Map([save(signedGrant, start + 11, "stale peer grant")]),
      );
      const afterStaleGrant = await restored(start + 11);
      await peer.roster.write(
        source(start + 12),
        new Map([save(rejoin, start + 12)]),
      );
      const afterFreshConfirmation = await restored(start + 12);
      await first.roster.write(
        source(start + 10),
        new Map([save(newer, start + 8, "save after clock correction")]),
      );
      const afterClockCorrection = await restored(start + 10);
      let puts = 0;
      const put = IDBObjectStore.prototype.put;
      const afterSharedConfirmation = start + 86_400_000 + 6;
      IDBObjectStore.prototype.put = function (...args) {
        if (
          this.transaction.db.name === "buzz-channel-roster-v1" &&
          this.name === "channels"
        )
          puts++;
        return put.apply(this, args);
      };
      try {
        // An older peer scan must not forget anything the newer one kept.
        await peer.roster.write(source(start + 12), new Map(), undefined, {
          ids: new Set(["signed"]),
          startedAt: start + 5,
        });
      } finally {
        IDBObjectStore.prototype.put = put;
      }
      const afterDelayedScan = await restored(afterSharedConfirmation);
      const afterDay = start + 86_400_000 + 13;
      await first.roster.write(
        source(afterDay),
        new Map([save(newer, afterDay, "fresh evidence")]),
      );
      const afterExpiry = await restored(afterDay);
      let abortedScan;
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        if (
          this.transaction.db.name === "buzz-channel-roster-v1" &&
          this.name === "manifest"
        )
          queueMicrotask(() => this.transaction.abort());
        return request;
      };
      try {
        abortedScan = await first.roster
          .write(source(afterDay + 1), new Map(), undefined, {
            ids: new Set(),
            startedAt: afterDay + 1,
          })
          .then(
            () => false,
            () => true,
          );
      } finally {
        IDBObjectStore.prototype.put = put;
      }
      const afterAbortedScan = (await restored(afterDay + 1)) ?? [];
      return {
        afterStaleRename,
        afterDelayedRemoval,
        afterCompleteScan,
        afterStaleGrant,
        afterFreshConfirmation,
        afterClockCorrection,
        afterDelayedScan,
        puts,
        afterExpiry,
        abortedScan,
        afterAbortedScan,
      };
    } finally {
      for (const cache of [first, peer, reopened]) cache.close();
    }
  });
  expect(result).toEqual({
    afterStaleRename: [],
    afterDelayedRemoval: [["signed", 3]],
    afterCompleteScan: [
      ["kept", 1],
      ["newer-peer", 1],
    ],
    afterStaleGrant: [
      ["kept", 1],
      ["newer-peer", 1],
    ],
    afterFreshConfirmation: [
      ["kept", 1],
      ["newer-peer", 1],
      ["signed", 3],
    ],
    afterExpiry: [["newer-peer", 1]],
    afterDelayedScan: [
      ["kept", 1],
      ["newer-peer", 1],
      ["signed", 3],
    ],
    puts: 0,
    abortedScan: true,
    afterAbortedScan: [],
    afterClockCorrection: [
      ["kept", 1],
      ["newer-peer", 1],
    ],
  });
});
