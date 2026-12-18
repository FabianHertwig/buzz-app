// @vitest-environment node
import { expect, it, vi } from "vitest";
import type { SessionUsage } from "./service";
import {
  purgeUsageCache,
  usageCache,
  withLauncherSessionIds,
  withRevision,
  withWakes,
} from "./session-usage";

/** What the usage database was asked to do, in order; a write waits for
 * `finish`. */
const db = vi.hoisted(() => ({
  log: [] as string[],
  finish: () => {},
}));
vi.mock("../relay/cache-idb", () => ({
  createCacheDatabase: () => ({
    transact: (_mode: string, _store: string, body: (tx: unknown) => void) => {
      let wrote = false;
      const store = {
        put: (entry: { key: string }) => {
          wrote = true;
          db.log.push(`put ${entry.key}`);
        },
        delete: () => db.log.push("delete"),
      };
      body({ objectStore: () => store });
      if (!wrote) return Promise.resolve();
      return new Promise<void>((resolve) => {
        db.finish = () => {
          db.log.push("written");
          resolve();
        };
      });
    },
  }),
}));
vi.stubGlobal("indexedDB", {});
vi.stubGlobal("IDBKeyRange", { bound: () => ({}) });

const session = (id: string): SessionUsage => ({
  id,
  revision: `r-${id}`,
  gaps: [],
  startedAt: 1,
  lastAt: 2,
  observations: [],
});

it("fills in the wake of the sessions a harness saved one for, its revision covering it", async () => {
  const filled = await withWakes(
    [session("a"), session("b"), session("c")],
    [
      { id: "a", wake: "timer/daily" },
      { id: "b" },
      { id: "z", wake: "watch/gone" },
    ],
  );
  expect(filled).toEqual([
    { ...session("a"), wake: "timer/daily", revision: expect.any(String) },
    session("b"),
    session("c"),
  ]);
  const { revision: _revision, ...usage } = filled[0] ?? session("a");
  expect(filled[0]?.revision).toBe((await withRevision(usage)).revision);
  const other = await withWakes(
    [session("a")],
    [{ id: "a", wake: "timer/hourly" }],
  );
  expect(other[0]?.revision).not.toBe(filled[0]?.revision);
  // A session read again unchanged is handed on as it was filled in, until
  // its wake changes.
  const unchanged = [session("a")];
  const daily = [{ id: "a", wake: "timer/daily" }];
  const [once] = await withWakes(unchanged, daily);
  expect((await withWakes(unchanged, daily))[0]).toBe(once);
  const [hourly] = await withWakes(unchanged, [
    { id: "a", wake: "timer/hourly" },
  ]);
  expect(hourly).toEqual(other[0]);
});

it("returns the sessions as they are when none has a saved start", async () => {
  const sessions = [session("a")];
  await expect(withWakes(sessions, [])).resolves.toEqual(sessions);
});

it("fills in launcherSessionId for matching sessions, updating revision, and omits absent ones", async () => {
  const launcherId = "11111111-1111-4111-8111-111111111111";
  const filled = await withLauncherSessionIds(
    [session("a"), session("b")],
    new Map([["a", launcherId]]),
  );
  expect(filled).toEqual([
    {
      ...session("a"),
      launcherSessionId: launcherId,
      revision: expect.any(String),
    },
    session("b"),
  ]);
  expect(filled[1]).not.toHaveProperty("launcherSessionId");
  const { revision: _revision, ...usage } = filled[0] ?? session("a");
  expect(filled[0]?.revision).toBe((await withRevision(usage)).revision);
  const other = await withLauncherSessionIds(
    [session("a")],
    new Map([["a", "22222222-2222-4222-8222-222222222222"]]),
  );
  expect(other[0]?.revision).not.toBe(filled[0]?.revision);
  await expect(
    withLauncherSessionIds([session("a")], new Map()),
  ).resolves.toEqual([session("a")]);
});

it("drops a community's saves not yet written when it is purged, and deletes after a write under way", async () => {
  vi.useFakeTimers();
  const agent = { relay: "wss://relay.example", owner: "f".repeat(64) };
  const cache = usageCache(agent);
  const scope = `https://relay.example:${"f".repeat(64)}`;
  cache.save("goose", "queued", "1", {});
  await purgeUsageCache(scope);
  vi.runAllTimers();
  expect(db.log).toEqual(["delete"]);
  db.log = [];
  const next = usageCache(agent);
  expect(next).not.toBe(cache);
  expect(next.purged).toBe(true);
  next.save("goose", "writing", "1", {});
  vi.runAllTimers();
  await Promise.resolve();
  const purged = purgeUsageCache(scope);
  // A read begun before the purge saves nothing after it.
  next.save("goose", "late", "1", {});
  vi.runAllTimers();
  await Promise.resolve();
  expect(db.log).toEqual(["put writing"]);
  db.finish();
  await purged;
  vi.runAllTimers();
  await Promise.resolve();
  expect(db.log).toEqual(["put writing", "written", "delete"]);
  vi.useRealTimers();
});
