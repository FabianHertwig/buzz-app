import { test as base, expect } from "./source-fixture.mjs";
import { finalizeEvent } from "nostr-tools";

const test = base.extend({
  syncUrl: async ({ browserName, sourceOrigin }, use) => {
    if (!["chromium", "webkit"].includes(browserName))
      throw new Error("Unsupported test engine");
    await use(`${sourceOrigin}/tests/fixtures/artifact-sync.html`);
  },
});
test.use({ video: "on" });
async function open(page, url) {
  await page.goto(url);
  await page.waitForFunction(() => !!window.artifactSyncTest);
  await page.evaluate(() => window.artifactSyncTest.open("collection-owner"));
}

// Real Web Locks and window teardown establish ownership. IndexedDB keeps shared progress.
test("syncs a follower-only collection and transfers a shared collection on window close", async ({
  page,
  context,
  syncUrl,
}) => {
  await open(page, syncUrl);
  await page.evaluate(() => window.artifactSyncTest.openCollection("main"));
  await expect
    .poll(() => page.evaluate(() => window.artifactSyncTest.checkpoint("main")))
    .not.toBeNull();
  const follower = await context.newPage();
  await open(follower, syncUrl);
  await follower.evaluate(() =>
    window.artifactSyncTest.openCollection("archive"),
  );
  await expect
    .poll(() =>
      follower.evaluate(() => window.artifactSyncTest.checkpoint("archive")),
    )
    .not.toBeNull();
  await follower.evaluate(() => window.artifactSyncTest.openCollection("main"));
  await expect
    .poll(() =>
      follower.evaluate(async () => {
        const locks = await navigator.locks.query();
        return { held: locks.held.length, pending: locks.pending.length };
      }),
    )
    .toEqual({ held: 2, pending: 1 });
  expect(await page.evaluate(() => window.artifactSyncTest.captures)).toEqual([
    "main",
  ]);
  expect(
    await follower.evaluate(() => window.artifactSyncTest.captures),
  ).toEqual(["archive"]);
  const before = await follower.evaluate(() =>
    window.artifactSyncTest.checkpoint("main"),
  );
  await page.close();
  await expect
    .poll(() => follower.evaluate(() => window.artifactSyncTest.captures))
    .toEqual(["archive", "main"]);
  await expect
    .poll(() =>
      follower.evaluate(() => window.artifactSyncTest.checkpoint("main")),
    )
    .not.toBe(before);
  expect(
    (await follower.evaluate(() => window.artifactSyncTest.read("main")))
      .preference,
  ).toEqual({ pinned: false });
});

for (const outcome of ["transient", "permanent", "cancelled"]) {
  test(`keeps saved artifact progress after a ${outcome} page refusal`, async ({
    page,
    syncUrl,
  }) => {
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    const channel = "33333333-3333-4333-8333-333333333333";
    const change = (artifactId) => ({
      type: "upsert",
      artifactId,
      event: finalizeEvent(
        {
          kind: 45010,
          created_at: 1792584000,
          content: "{}",
          tags: [
            ["ar", "1"],
            ["d", artifactId],
            ["h", channel],
            ["type", "test.sync.main"],
            ["op", "create"],
          ],
        },
        new Uint8Array(32).fill(1),
      ),
    });
    const changes = [change(first), change(second)];
    const response = {
      version: 1,
      startedAt: "2026-10-21T12:00:00.000001Z",
      overlapSeconds: 120,
    };
    const requests = [];
    let refused = false;
    let capture = 0;
    await page.route("**/artifact-sync-query", async (route) => {
      const [{ cursor, checkpoint, action, artifactIds }] = route
        .request()
        .postDataJSON();
      requests.push(action ?? cursor ?? checkpoint ?? "initial");
      if (action === "current") {
        await route.fulfill({
          json: {
            ...response,
            changes: artifactIds.map((artifactId) => ({
              type: "remove",
              artifactId,
            })),
          },
        });
      } else if (!cursor && !checkpoint) {
        await route.fulfill({
          json: {
            ...response,
            changes: [],
            nextCursor: null,
            checkpoint: "saved",
          },
        });
      } else if (checkpoint === "saved" && !cursor) {
        await route.fulfill({
          json: {
            ...response,
            changes: [changes[0]],
            nextCursor: `page-two-${++capture}`,
            checkpoint: null,
          },
        });
      } else if (!refused || outcome !== "transient") {
        refused = true;
        await route.fulfill({
          status: outcome === "permanent" ? 400 : 503,
          json: {
            code:
              outcome === "permanent"
                ? "incremental_invalid"
                : "incremental_unavailable",
          },
        });
      } else {
        await route.fulfill({
          json: {
            ...response,
            changes: [changes[1]],
            nextCursor: null,
            checkpoint: "complete",
          },
        });
      }
    });
    const checkpoint = () =>
      page.evaluate(async () => {
        const value = await window.artifactSyncTest.checkpoint("main");
        return value && JSON.parse(value).checkpoint;
      });
    async function openCollection() {
      await page.goto(syncUrl);
      await page.waitForFunction(() => !!window.artifactSyncTest);
      await page.evaluate(async () => {
        window.artifactSyncTest.open("cursor-retry", true);
        await window.artifactSyncTest.openCollection("main");
      });
    }
    await openCollection();
    await expect.poll(checkpoint).toBe("saved");
    requests.length = 0;
    if (outcome !== "transient") {
      const now = new Date();
      await page.clock.install({ time: now });
      await page.clock.pauseAt(new Date(+now + 1_000));
    }
    const refusal = page.waitForResponse(
      (reply) => reply.url().endsWith("/artifact-sync-query") && !reply.ok(),
    );
    await openCollection();
    await (await refusal).finished();
    if (outcome === "transient") {
      await expect.poll(checkpoint).toBe("complete");
    } else if (outcome === "permanent") {
      await expect
        .poll(() =>
          page.evaluate(() => window.artifactSyncTest.refreshError("main")),
        )
        .not.toBeNull();
      await page.clock.runFor(10_000);
    } else {
      await page.evaluate(() => window.artifactSyncTest.stopSync());
      await expect
        .poll(() =>
          page.evaluate(
            async () => (await navigator.locks.query()).held.length,
          ),
        )
        .toBe(0);
      await page.clock.runFor(10_000);
    }
    const saved = await page.evaluate(
      async (ids) => {
        const sync = window.artifactSyncTest;
        return Promise.all(
          ids.map(async (id) => {
            const entry = await sync.read("main", id);
            return entry
              ? [entry.record.current?.id, entry.record.availability.state]
              : null;
          }),
        );
      },
      [first, second],
    );
    expect(saved).toEqual([
      [changes[0].event.id, "available"],
      outcome === "transient" ? [changes[1].event.id, "available"] : null,
    ]);
    expect(await checkpoint()).toBe(
      outcome === "transient" ? "complete" : "saved",
    );
    expect(requests).toEqual(
      outcome === "transient"
        ? ["saved", "page-two-1", "page-two-1"]
        : ["saved", "page-two-1"],
    );
  });
}
