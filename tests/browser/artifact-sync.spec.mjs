import { test as base, expect } from "./source-fixture.mjs";

const test = base.extend({
  syncUrl: async ({ browserName, sourceOrigin }, use) => {
    if (!["chromium", "webkit"].includes(browserName))
      throw new Error("Unsupported test engine");
    await use(`${sourceOrigin}/tests/fixtures/artifact-sync.html`);
  },
});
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
