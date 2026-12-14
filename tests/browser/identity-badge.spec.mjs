import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";

// Real overflow measurement and keyboard scrolling cannot be proved in jsdom.
test("long Identity details expose a focusable scroll region that keeps Remove reachable", async ({
  page,
}) => {
  const server = await createServer({
    configFile: false,
    envFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  try {
    await page.goto(`${origin}/tests/fixtures/identity-badge.html`);
    const badge = page.getByRole("region", { name: "Your Buzz ID" });
    await page.setViewportSize({ width: 390, height: 950 });
    await page.evaluate(
      () => (document.documentElement.style.fontSize = "32px"),
    );
    await badge.getByRole("button", { name: "Check backup" }).click();
    const details = badge.getByRole("region", { name: "Identity details" });
    await expect(details).toBeVisible();
    await expect(details).toHaveAttribute("tabindex", "0");
    const sizes = await details.evaluate((el) => ({
      scroll: el.scrollHeight,
      client: el.clientHeight,
    }));
    expect(sizes.scroll).toBeGreaterThan(sizes.client);
    const remove = badge.getByRole("button", {
      name: "Remove from device",
      exact: true,
    });
    await details.focus();
    await page.keyboard.press("End");
    await expect
      .poll(() =>
        details.evaluate(
          (el) =>
            el.scrollTop > 0 &&
            el.scrollHeight - el.clientHeight - el.scrollTop <= 1,
        ),
      )
      .toBe(true);
    await remove.focus();
    await expect
      .poll(() =>
        remove.evaluate((el) => {
          const r = el.getBoundingClientRect(),
            p = el
              .closest('[aria-label="Identity details"]')
              .getBoundingClientRect();
          return r.top >= p.top && r.bottom <= p.bottom;
        }),
      )
      .toBe(true);
  } finally {
    await server.close();
  }
});
