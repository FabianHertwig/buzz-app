import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";

test.use({
  pluginFixtures: true,
  video: "on",
  historyCounts: { alpha: 2, beta: 2 },
});

// A real input -> production navigation -> mounted timeline -> plugin subscription.
// This is not a mount timer or an assertion about the telemetry helper in isolation.
test("channel telemetry requires input and ends at visible rows", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await expect
    .poll(() => page.evaluate(() => Array.isArray(window.fixtureUiTimings)))
    .toBe(true);
  expect(await page.evaluate(() => window.fixtureUiTimings)).toEqual([]);
  const alpha = page.locator('button[data-channel-id="alpha"]');
  const beta = page.locator('button[data-channel-id="beta"]');
  // Alpha is restored by default: switch to a different channel, not a no-op click.
  await beta.click();
  await expect(
    page.locator('[data-channel-timeline="beta"] [data-message-id]').first(),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.fixtureUiTimings.length))
    .toBe(1);
  expect(await page.evaluate(() => window.fixtureUiTimings[0])).toMatchObject({
    version: 1,
    type: "uiTiming",
    community: "https://primary.example",
    operation: "channel_open_to_visible_rows",
    trigger: "click",
    outcome: "ok",
  });
  await alpha.focus();
  await alpha.press("Enter");
  await expect(
    page.locator('[data-channel-timeline="alpha"] [data-message-id]').first(),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.fixtureUiTimings.length))
    .toBe(2);
  expect(await page.evaluate(() => window.fixtureUiTimings[1])).toMatchObject({
    trigger: "keyboard",
    outcome: "ok",
  });
  await page.goBack();
  await expect(
    page.locator('[data-channel-timeline="beta"] [data-message-id]').first(),
  ).toBeVisible();
  expect(await page.evaluate(() => window.fixtureUiTimings.length)).toBe(2);
});

test.describe("a slow open", () => {
  test.use({ productionBroker: true });
  test("a second click while the channel is still opening keeps the first click's timing", async ({
    page,
    app,
  }) => {
    let reached;
    const intercepted = new Promise((resolve) => {
      reached = resolve;
    });
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    await page.route("**/query", async (route) => {
      const filters = route.request().postDataJSON() ?? [];
      const channels = (Array.isArray(filters) ? filters : []).flatMap(
        (filter) => filter?.["#h"] ?? [],
      );
      if (channels.includes("beta") && !channels.includes("alpha")) {
        reached();
        await held;
      }
      await route.fallback();
    });
    await page.goto(app.origin);
    await openPage(page, "Messages");
    await expect
      .poll(() => page.evaluate(() => Array.isArray(window.fixtureUiTimings)))
      .toBe(true);
    const beta = page.locator('button[data-channel-id="beta"]');
    await beta.click();
    await intercepted;
    await beta.click();
    release();
    await expect(
      page.locator('[data-channel-timeline="beta"] [data-message-id]').first(),
    ).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.fixtureUiTimings.length))
      .toBe(1);
    expect(await page.evaluate(() => window.fixtureUiTimings[0])).toMatchObject(
      {
        trigger: "click",
        outcome: "ok",
      },
    );
  });
});
