import { test, expect } from "./playwright-test.mjs";
import { previewFixtures } from "./vite-server.mjs";
import { watchPageErrors } from "./page-errors.mjs";

let fixtures;
test.beforeAll(async () => {
  fixtures = await previewFixtures([
    "tests/fixtures/github-kotlin-diff.html",
    "tests/fixtures/github-pull-changes.html",
  ]);
});

test.describe("GitHub file review in an inline sheet", () => {
  test("file headers stay pinned below the sheet title and Viewed stays checked in the side panel", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 500, height: 690 });
    await page.goto(
      `${fixtures.origin}/tests/fixtures/github-pull-changes.html?inline&ghMs=0`,
    );
    const sheet = page.getByRole("dialog", { name: "GitHub" });
    const title = sheet.locator("header").getByText("GitHub", { exact: true });
    const path = "browser-host/channel-commands.mjs";
    await sheet.getByRole("tab", { name: /^Changes/ }).click();
    const collapse = sheet.getByRole("button", { name: `Collapse ${path}` });
    const viewed = sheet.getByRole("checkbox", { name: `Viewed: ${path}` });
    await expect(viewed).toBeVisible();
    const file = sheet.getByRole("region", { name: path, exact: true });
    await expect(file.locator("diffs-container pre")).toBeVisible();
    const start = await title.boundingBox();
    await collapse.evaluate((button) => {
      const scroller = button.closest("[data-panel-content-heading]");
      const top =
        button.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top;
      scroller.scrollTop += top + button.getBoundingClientRect().height;
    });
    await expect(file).toBeInViewport();
    expect((await title.boundingBox()).y).toBeCloseTo(start.y, 0);
    await expect(title).toBeInViewport();
    await expect(collapse).toBeInViewport();
    await expect(viewed).toBeInViewport();
    const header = sheet.locator("header").first();
    expect((await collapse.boundingBox()).y).toBeGreaterThanOrEqual(
      (await header.boundingBox()).y + (await header.boundingBox()).height - 1,
    );

    await collapse.focus();
    await collapse.press("Enter");
    const expand = sheet.getByRole("button", { name: `Expand ${path}` });
    await expect(expand).toBeFocused();
    await expect(file).toHaveCount(0);
    await expect(viewed).not.toBeChecked();
    await expand.press("Space");
    await page.evaluate(() => {
      document.documentElement.dataset.colorMode = "dark";
      document.documentElement.style.fontSize = "125%";
    });
    await page.setViewportSize({ width: 940, height: 780 });
    await viewed.focus();
    await viewed.press("Space");
    await expect(viewed).toBeChecked();
    await expect(file).toHaveCount(0);
    await sheet.getByRole("button", { name: "Move to side panel" }).click();
    const side = page.getByRole("complementary", { name: "GitHub" });
    await expect(
      side.getByRole("checkbox", { name: `Viewed: ${path}` }),
    ).toBeChecked();
    await expect(
      side.getByRole("button", { name: `Expand ${path}` }),
    ).toBeVisible();
    const next = "browser-host/relay-broker-api.test.mjs";
    const nextCollapse = side.getByRole("button", { name: `Collapse ${next}` });
    const sideTop = (await side.boundingBox()).y;
    await nextCollapse.evaluate((button) => {
      const scroller = button.closest("aside > [class*='root']");
      scroller.scrollTop +=
        button.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        300;
    });
    await expect(nextCollapse).toBeInViewport();
    await expect(
      side.getByRole("checkbox", { name: `Viewed: ${next}` }),
    ).toBeInViewport();
    expect((await nextCollapse.boundingBox()).y - sideTop).toBeLessThan(40);
  });
});
test.afterAll(() => fixtures?.close());

test("GitHub PR files route Kotlin syntax into the shared diff renderer", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(`${fixtures.origin}/tests/fixtures/github-kotlin-diff.html`);
  const changes = page.getByRole("complementary", { name: "GitHub changes" });
  await expect(
    changes.getByRole("region", { name: "src/FeedPresenter.kt", exact: true }),
  ).toBeVisible();
  const rendered = changes.locator("diffs-container pre");
  await expect(rendered).toContainText("when");
  await expect(rendered).toContainText('"Hello"');
  await expect(rendered.locator("span[style]").first()).toBeVisible();
  await expect(rendered.locator('[data-line="5100"]').first()).toContainText(
    "package example.feed",
  );
  await expect(changes.getByRole("region", { name: "Raw diff" })).toHaveCount(
    0,
  );
  expect(await page.evaluate(() => window.diffCalls)).toEqual([
    { repository: "example-org/sample", base: "base", head: "head" },
  ]);
  expect(errors.unexplained()).toEqual([]);
  const file = changes.getByRole("region", {
    name: "src/FeedPresenter.kt",
    exact: true,
  });
  await page.evaluate(() => {
    document.documentElement.dataset.colorMode = "dark";
  });
  await expect(
    file.locator("diffs-container pre span[style]").first(),
  ).toBeVisible();
});

test("wide raw diffs scroll inside their own pre without widening the PR panel", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(
    `${fixtures.origin}/tests/fixtures/github-kotlin-diff.html?raw=1`,
  );
  const changes = page.getByRole("complementary", { name: "GitHub changes" });
  const raw = changes.getByRole("region", { name: "Raw diff" });
  await expect(raw).toBeVisible();
  const widths = await page.evaluate(() => {
    const aside = document.querySelector("aside");
    const pre = document.querySelector('pre[aria-label="Raw diff"]');
    return {
      asideClient: aside?.clientWidth ?? 0,
      asideScroll: aside?.scrollWidth ?? 0,
      preClient: pre?.clientWidth ?? 0,
      preScroll: pre?.scrollWidth ?? 0,
    };
  });
  expect(widths.asideScroll).toBeLessThanOrEqual(widths.asideClient);
  expect(widths.preScroll).toBeGreaterThan(widths.preClient);
  expect(errors.unexplained()).toEqual([]);
});
