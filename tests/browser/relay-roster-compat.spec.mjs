import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { test as sourceTest, expect } from "./source-fixture.mjs";

// These two files are the legacy Git blobs from ca0f2cbd2bbb2c0dc2b58a97831da052c9070494.
const legacyModules = "/relay-roster-legacy-modules";
const legacyCacheModule = `${legacyModules}/persistence.js`;
const currentCacheModule = "/src/features/relay/persistence.ts";
const legacySource = new URL("./legacy-roster-base/", import.meta.url);

const test = sourceTest.extend({
  caches: async ({ context, page, sourceOrigin }, use) => {
    for (const [url, file] of [
      [legacyCacheModule, "persistence.ts.txt"],
      [`${legacyModules}/budget`, "budget.ts.txt"],
    ]) {
      const source = await readFile(new URL(file, legacySource), "utf8");
      const body = stripTypeScriptTypes(source, { mode: "transform" });
      await context.route(`${sourceOrigin}${url}`, (route) =>
        route.fulfill({ contentType: "text/javascript", body }),
      );
    }
    const url = `${sourceOrigin}/relay-roster-legacy-diagnostic`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );

    const legacyPage = await context.newPage();
    const opened = [];
    try {
      await Promise.all([page.goto(url), legacyPage.goto(url)]);
      const viewer = "1".repeat(64);
      const relay = "https://example.org";
      const signedRosters = await page.evaluate(async (viewer) => {
        const { keypair, signed } = await import(
          "/src/features/relay/testing.ts"
        );
        const key = keypair();
        const roster = (id, created_at, members) =>
          signed(key, {
            kind: 39002,
            created_at,
            content: "",
            tags: [["d", id], ...members.map((member) => ["p", member])],
          });
        return {
          author: key.pubkey,
          at: Date.now() - 60_000,
          alpha: roster("alpha", 1, [viewer]),
          beta: roster("beta", 1, [viewer]),
          gamma: roster("gamma", 1, [viewer]),
          rejoinAlpha: roster("alpha", 3, [viewer]),
          removeAlpha: roster("alpha", 2, []),
        };
      }, viewer);
      async function open(target, path) {
        const cache = await target.evaluateHandle(
          async ({ viewer, relay, path }) => {
            const { createHeadPersistence } = await import(path);
            return createHeadPersistence(viewer, relay);
          },
          { viewer, relay, path },
        );
        opened.push(cache);
        return cache;
      }
      const legacy = await open(legacyPage, legacyCacheModule);
      const reopen = () => open(page, currentCacheModule);
      await use({ legacy, current: await reopen(), reopen, ...signedRosters });
    } finally {
      for (const cache of opened) {
        await cache.evaluate((cache) => cache.close());
        await cache.dispose();
      }
      await legacyPage.close();
    }
  },
});

function legacyWrite(cache, patch) {
  return cache.evaluate((cache, patch) => cache.writeStartup(patch), patch);
}

function startup(cache) {
  return cache.evaluate((cache) => cache.readStartup());
}

function writeDiscovery(cache, relayAuthor, savedAt, events) {
  return legacyWrite(cache, { discovery: { relayAuthor, savedAt, events } });
}

function liveWrite(
  cache,
  relayAuthor,
  savedAt,
  events,
  removed = [],
  retained,
) {
  return cache.evaluate(
    (cache, { relayAuthor, savedAt, events, removed, retained }) => {
      const snapshot = new Map(
        events.map((event) => [
          event.tags[0][1],
          { events: [event], observedAt: savedAt },
        ]),
      );
      const removals = new Map(
        removed.map((event) => [
          event.tags[0][1],
          { version: event, observedAt: savedAt },
        ]),
      );
      return cache.roster.write(
        { relayAuthor, savedAt },
        snapshot,
        removals,
        undefined,
        retained &&
          (() =>
            new Map([
              ...retained.map(([event, observedAt]) => [
                event.tags[0][1],
                { events: [event], observedAt },
              ]),
              ...snapshot,
            ])),
      );
    },
    { relayAuthor, savedAt, events, removed, retained },
  );
}

function restored(cache, relayAuthor, savedAt) {
  return cache.evaluate(
    async (cache, { relayAuthor, savedAt }) => {
      const events = await cache.roster.read(relayAuthor, savedAt);
      return events
        ?.filter(({ kind }) => kind === 39002)
        .map(({ tags }) => tags[0][1])
        .sort();
    },
    { relayAuthor, savedAt },
  );
}

test("roster migration releases space in the startup cache budget", async ({
  caches: { current, at },
}) => {
  const result = await current.evaluate(async (cache, at) => {
    const { keypair, signed } = await import("/src/features/relay/testing.ts");
    const key = keypair();
    const viewer = "1".repeat(64);
    const relayAuthor = key.pubkey;
    const tags = [["d", "alpha"]];
    const events = [
      signed(key, {
        kind: 39002,
        created_at: 1,
        content: "",
        tags: [...tags, ["p", viewer]],
      }),
      signed(key, {
        kind: 39000,
        created_at: 1,
        content: "x".repeat(3 * 1024 * 1024),
        tags: [...tags, ["name", "Alpha"]],
      }),
    ];
    await cache.writeStartup({
      discovery: { relayAuthor, savedAt: at, events },
    });
    const profile = "y".repeat(6 * 1024 * 1024);
    await cache.writeProfiles([], [profile]);
    const before = (await cache.readProfiles()).length;
    const restored = await cache.roster.read(relayAuthor, at);
    await cache.writeProfiles([], [profile]);
    return {
      before,
      rosterSize: restored?.length,
      profileBytes: (await cache.readProfiles())[0]?.length,
    };
  }, at);
  expect(result).toEqual({
    before: 0,
    rosterSize: 2,
    profileBytes: 6 * 1024 * 1024,
  });
});

test("the first roster marker fits within the startup cache budget", async ({
  caches: { current, reopen, author, at, alpha },
}) => {
  const mirrorBytes = await current.evaluate(async (cache) => {
    const { MAX_BYTES } = await import("/src/features/relay/persistence.ts");
    await cache.writeProfiles(["x".repeat(MAX_BYTES - 4)]);
    return cache.usage();
  });
  expect(mirrorBytes).toBe(8 * 1024 * 1024);

  await liveWrite(current, author, at, [alpha]);

  expect(await current.evaluate((cache) => cache.readProfiles())).toEqual([]);
  expect(await restored(await reopen(), author, at)).toEqual(["alpha"]);
});

test("a roster marker that would be evicted leaves the startup data intact", async ({
  caches: { current, reopen, author, at, alpha },
}) => {
  const saved = {
    preferences: {
      savedAt: at,
      data: { sections: [], assignments: {}, starred: [], muted: [] },
    },
  };
  const oldBytes = await current.evaluate(async (cache, saved) => {
    const { createHeadPersistence, MAX_BYTES } = await import(
      "/src/features/relay/persistence.ts"
    );
    const { byteSize } = await import("/src/features/relay/budget.ts");
    const now = Date.now;
    Date.now = () => saved.preferences.savedAt;
    try {
      await cache.writeStartup(saved);
    } finally {
      Date.now = now;
    }
    const other = createHeadPersistence(
      "1".repeat(64),
      "https://other.example",
    );
    try {
      const room =
        MAX_BYTES - byteSize(saved) - byteSize({ verifiedProfiles: "" });
      await other.writeStartup({ verifiedProfiles: "x".repeat(room) });
      const currentBytes = await cache.usage();
      if (currentBytes + (await other.usage()) !== MAX_BYTES)
        throw new Error("Expected the startup cache to be full");
      return currentBytes;
    } finally {
      other.close();
    }
  }, saved);

  await expect(liveWrite(current, author, at, [alpha])).rejects.toThrow(
    "Could not save roster epoch",
  );
  expect(await startup(current)).toEqual(saved);
  expect(await current.evaluate((cache) => cache.usage())).toBe(oldBytes);
  expect(await restored(await reopen(), author, at)).toBeUndefined();
});

test("fresh evidence can repopulate an already-open candidate after legacy clear", async ({
  caches: { legacy, current, reopen, author, at, alpha, beta, gamma },
}) => {
  await liveWrite(current, author, at, [alpha]);
  expect(await restored(current, author, at)).toEqual(["alpha"]);

  await legacy.evaluate((cache) => cache.clear());
  expect(await startup(legacy)).toBeUndefined();
  // The rebuild can see evidence from another save queued after this one.
  await liveWrite(
    current,
    author,
    at + 1,
    [beta],
    [],
    [
      [alpha, at],
      [gamma, at + 3],
    ],
  );

  expect(await restored(await reopen(), author, at + 2)).toEqual([
    "alpha",
    "beta",
  ]);

  await liveWrite(current, author, at + 3, [gamma], [], []);
  expect(await restored(await reopen(), author, at + 4)).toEqual([
    "alpha",
    "beta",
    "gamma",
  ]);
});

test("a signed removal after a legacy stale save survives candidate restart", async ({
  caches: {
    legacy,
    current,
    reopen,
    author,
    at,
    alpha,
    beta,
    removeAlpha,
    rejoinAlpha,
  },
}) => {
  await liveWrite(current, author, at, [alpha, beta]);
  expect(await restored(current, author, at)).toEqual(["alpha", "beta"]);

  await writeDiscovery(legacy, author, at + 1, [alpha, beta]);
  await liveWrite(current, author, at + 2, [beta], [removeAlpha]);

  expect(await restored(await reopen(), author, at + 3)).toEqual(["beta"]);

  await writeDiscovery(legacy, author, at + 4, [alpha, beta]);
  expect(await restored(await reopen(), author, at + 5)).toEqual(["beta"]);

  await writeDiscovery(legacy, author, at + 6, [rejoinAlpha, beta]);
  expect(await restored(await reopen(), author, at + 7)).toEqual([
    "alpha",
    "beta",
  ]);

  // An older window replaces the ordinary rows even if both saves share a tick.
  await writeDiscovery(legacy, author, at + 6, [beta]);
  expect(await restored(await reopen(), author, at + 8)).toEqual(["beta"]);

  await writeDiscovery(legacy, author, at + 9, [alpha, beta]);
  expect(await restored(await reopen(), author, at + 10)).toEqual(["beta"]);
});
