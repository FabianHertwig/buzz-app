import { test, expect } from "./source-fixture.mjs";
import { watchPageErrors } from "./page-errors.mjs";

test.use({ reducedMotion: "no-preference" });

// Closing during entry must release the conversation space immediately.
test("terminal drawer closes cleanly when toggled during entry", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  try {
    await page.goto(`/tests/fixtures/terminal-panel.html?motion`);
    await page.evaluate(() => {
      new MutationObserver(() => {
        for (const dock of document.querySelectorAll("[data-panel-dock]")) {
          for (const animation of dock.getAnimations()) animation.pause();
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    const launcher = page.getByRole("button", {
      name: "Toggle channel terminal",
      exact: true,
    });
    const dock = page.locator("[data-panel-dock]");
    await launcher.click();
    await expect
      .poll(() =>
        dock.evaluate((el) =>
          el
            .getAnimations()
            .some((animation) => animation.playState === "paused"),
        ),
      )
      .toBe(true);
    await launcher.click();
    await expect(dock).toHaveCount(0);
    expect(errors.unexplained()).toEqual([]);
  } finally {
    await page
      .locator("[data-panel-dock]")
      .evaluateAll((elements) => {
        for (const element of elements)
          for (const animation of element.getAnimations()) animation.finish();
      })
      .catch(() => {});
    await page.close();
  }
});
