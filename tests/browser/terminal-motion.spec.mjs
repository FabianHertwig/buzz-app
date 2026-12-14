import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

test.use({ reducedMotion: "no-preference" });

// Closing during entry must release the conversation space immediately.
test("terminal drawer closes cleanly when toggled during entry", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envDir: false,
    plugins: [react()],
    server: { host: "127.0.0.1", port: 0 },
  });
  const errors = watchPageErrors(page);
  try {
    await server.listen();
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/terminal-panel.html?motion`,
    );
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
    await server.close();
  }
});
