import { openPage } from "./navigation.mjs";
import { test, expect } from "./fixture.mjs";

test.use({
  productionBroker: true,
  channelLifecycle: true,
  pluginFixtures: true,
  historyCounts: { alpha: 1, beta: 1 },
});

// App/session/broker wiring must hand a transient visibility exhaustion to
// session recovery without a sidebar alert, and recover once the relay
// answers. Timing/error matrices stay in service and mounted component tests.
test("hidden-conversation exhaustion stays quiet and session recovery reads again", async ({
  page,
  app,
}) => {
  let failing = true;
  let reads = 0;
  await page.goto(app.origin);
  await openPage(page, "Messages");
  // Startup can supersede visibility reads as roster evidence arrives. Count
  // one explicit visibility refresh after the live roster and visibility settle.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const session = window.fixtureRelay.snapshot().session;
        return [
          session.live.snapshot().status,
          session.channels.list().status,
          session.channelLifecycle.snapshot().status,
        ];
      }),
    )
    .toEqual(["connected", "ready", "ready"]);
  await page.route("**/api/relay/primary/query", async (route) => {
    if (
      !route
        .request()
        .postDataJSON()
        .some((filter) => filter.kinds?.includes(30622))
    )
      return route.continue();
    reads++;
    if (!failing) return route.continue();
    app.report.startupFailures ??= [];
    app.report.startupFailures.push(route.request().url());
    return route.fulfill({
      status: 502,
      json: { error: "Fixture visibility unavailable" },
    });
  });
  await page.evaluate(() =>
    window.fixtureRelay.snapshot().session.channelLifecycle.refreshVisibility(),
  );
  expect(reads).toBe(4);
  expect(
    await page.evaluate(() => {
      const session = window.fixtureRelay.snapshot().session;
      return [
        session.channelLifecycle.snapshot().transient,
        session.recovery.snapshot().recovering,
      ];
    }),
  ).toEqual([true, true]);
  await expect(
    page.getByRole("button", { name: "Retry hidden conversations" }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Hidden conversations could not be refreshed."),
  ).toHaveCount(0);
  failing = false;
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            window.fixtureRelay.snapshot().session.channelLifecycle.snapshot()
              .status,
        ),
      { timeout: 15_000 },
    )
    .toBe("ready");
  expect(reads).toBeGreaterThan(4);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.fixtureRelay.snapshot().session.recovery.snapshot().recovering,
      ),
    )
    .toBe(false);
});

// A refusal is not recovery's to retry: the open conversation offers Retry, and
// it is announced even while the sidebar is closed.
test("a refused hidden-conversation read is announced and offers Retry", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const session = window.fixtureRelay.snapshot().session;
        return [
          session.live.snapshot().status,
          session.channels.list().status,
          session.channelLifecycle.snapshot().status,
        ];
      }),
    )
    .toEqual(["connected", "ready", "ready"]);
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  let failing = true;
  await page.route("**/api/relay/primary/query", async (route) => {
    if (
      !failing ||
      !route
        .request()
        .postDataJSON()
        .some((filter) => filter.kinds?.includes(30622))
    )
      return route.continue();
    app.report.relayFailures ??= [];
    app.report.relayFailures.push(route.request().url());
    return route.fulfill({
      status: 403,
      json: { error: "Fixture visibility denied" },
    });
  });
  await page.evaluate(() =>
    window.fixtureRelay.snapshot().session.channelLifecycle.refreshVisibility(),
  );
  const retry = page.getByRole("button", {
    name: "Retry hidden conversations",
  });
  await expect(retry).toBeVisible();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "Hidden conversations could not be refreshed." }),
  ).toHaveCount(1);
  failing = false;
  await retry.press("Enter");
  await expect(retry).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "Message #Alpha" }),
  ).toBeFocused();
});
