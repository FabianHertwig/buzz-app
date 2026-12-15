import { test, expect } from "./source-fixture.mjs";

test.use({ video: "on" });

test("uses compact artifact reads for the Docs index and body search", async ({
  page,
}, testInfo) => {
  const fixture = "/tests/fixtures/bundled-docs.html?artifact-summaries=";
  const title = "Archive document 24";
  const readCounts = () =>
    page.evaluate(() => window.docsFixture.artifactReads());
  await page.goto(`${fixture}legacy`);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  const legacyIndex = await readCounts();
  expect(legacyIndex.fullRevisions).toBeGreaterThanOrEqual(28);
  expect(legacyIndex.summaryReads).toBe(0);

  await page.goto(`${fixture}compact`);
  const doc = page.getByRole("link", { name: title });
  await expect(doc).toBeVisible();
  const compactIndex = await readCounts();
  expect(compactIndex.summaryReads).toBeGreaterThan(0);
  expect(compactIndex.fullRevisions).toBe(0);
  expect(compactIndex.bytes * 10).toBeLessThan(legacyIndex.bytes);

  await page.getByRole("searchbox").fill("quartz-lantern");
  await expect(doc).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Archive document 23" }),
  ).toHaveCount(0);
  const compactSearch = await readCounts();
  expect(compactSearch.bodySearches).toBeGreaterThan(0);
  expect(compactSearch.fullRevisions).toBe(0);

  await doc.click();
  await expect(
    page.getByRole("region", { name: "Doc contents" }),
  ).toContainText("Search marker: quartz-lantern");
  const compactOpen = await readCounts();
  expect(compactOpen.fullRevisions).toBe(1);
  await page.getByRole("button", { name: "Doc actions" }).click();
  await page.getByRole("menuitem", { name: "Revision history" }).click();
  const version = page.getByRole("menuitem", {
    name: /Archive document 24.*Current/,
  });
  await expect(version).toBeVisible();
  const compactHistory = await readCounts();
  expect(compactHistory.fullRevisions).toBe(compactOpen.fullRevisions);
  expect(compactHistory.summaryReads).toBeGreaterThan(compactOpen.summaryReads);
  await version.focus();
  await version.press("Enter");
  await expect(
    page.getByRole("region", { name: "Selected revision" }),
  ).toContainText("Search marker: quartz-lantern");
  const compactVersion = await readCounts();
  expect(compactVersion.fullRevisions).toBe(compactOpen.fullRevisions + 1);
  await testInfo.attach("artifact-read-counts", {
    body: JSON.stringify(
      {
        legacyIndex,
        compactIndex,
        compactSearch,
        compactOpen,
        compactHistory,
        compactVersion,
      },
      null,
      2,
    ),
    contentType: "application/json",
  });
});
