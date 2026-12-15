import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

// Real scroll geometry and the first painted frame cannot be proven in jsdom.
test.use({
  pluginFixtures: true,
  exactMessages: true,
  historyCounts: { alpha: 103, beta: 0 },
});
test("ordinary thread reveals its first content already positioned at the bottom", async ({
  page,
  app,
}) => {
  // Ten replies must overflow on the first paint to exercise positioning.
  await page.setViewportSize({ width: 1440, height: 400 });
  await open(page, app);
  await page.locator('button[data-channel-id="beta"]').click();
  let release, intercepted;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const seen = new Promise((resolve) => {
    intercepted = resolve;
  });
  await page.route("**/api/relay/primary/query", async (route) => {
    if (
      !route
        .request()
        .postDataJSON()
        .some((filter) => filter.thread_window)
    )
      return route.continue();
    intercepted();
    await held;
    await route.continue().catch(() => {});
  });
  const history = page.getByRole("region", {
    name: "Thread messages",
    exact: true,
  });
  try {
    await page.evaluate(
      (value) => {
        void window.fixtureNavigation.open(value);
      },
      {
        version: 1,
        kind: "conversation",
        channelId: "alpha",
        messageId: app.exact.root.id,
        threadRootId: app.exact.root.id,
        scope: {
          viewer: app.viewer,
          communityOrigin: "https://primary.example",
        },
      },
    );
    await seen;
    await expect(
      page.locator(
        '[role="tab"][data-tab-value^="thread:"][aria-selected="true"]',
      ),
    ).toBeFocused();
    await expect(history).toHaveAttribute("data-positioning");
    await expect(history.getByRole("status")).toHaveText("Loading thread…");
    // The status is for screen readers; nothing is drawn while the thread
    // opens, since a brief flash of placeholders reads as jank.
    await expect(history.locator("[data-message-waiting]")).toHaveCount(1);
    await expect(history.locator("[data-message-loading]")).toHaveCount(0);
    await expect(
      history.locator('img[src="/buzz-loading-mark.svg"]'),
    ).toHaveCount(0);
    await expect(history.locator("[data-thread-rows]")).toHaveAttribute(
      "inert",
    );
    await expect(history.locator("[data-thread-rows]")).toHaveCSS(
      "opacity",
      "0",
    );
    await page.evaluate(() => {
      const sample = () => {
        const el = document.querySelector('[aria-label="Thread messages"]');
        if (el && !el.hasAttribute("data-positioning")) {
          window.firstThreadFrame = {
            top: el.scrollTop,
            gap: el.scrollHeight - el.clientHeight - el.scrollTop,
          };
        } else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
  } finally {
    release();
  }
  await expect(history).not.toHaveAttribute("data-positioning");
  await expect(history.locator("[data-thread-rows]")).not.toHaveAttribute(
    "inert",
  );
  await expect(
    history.locator(`[data-message-id="${app.exact.target.id}"]`),
  ).toBeInViewport();
  await expect
    .poll(() => page.evaluate(() => window.firstThreadFrame))
    .toBeTruthy();
  const first = await page.evaluate(() => window.firstThreadFrame);
  expect(first.top).toBeGreaterThan(0);
  expect(Math.abs(first.gap)).toBeLessThanOrEqual(1);
});
