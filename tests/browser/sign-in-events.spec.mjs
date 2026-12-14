import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";

// jsdom has no keyboard activation for a native summary.
test("recent sign-in events open and close from the keyboard, in place, keeping focus", async ({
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
    await page.goto(
      `${origin}/tests/fixtures/identity-badge.html?accounts&events`,
    );
    const events = page.getByRole("group", { name: "Recent sign-in events" });
    const summary = events.locator("summary");
    const next = page.getByRole("article", { name: "app.builderlab.xyz" });
    const gap = async () =>
      (await next.boundingBox()).y - (await summary.boundingBox()).y;
    await expect(events.getByRole("listitem").first()).toBeHidden();
    const closed = await gap();
    await summary.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(summary).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(events.getByRole("listitem")).toHaveCount(10);
    await expect(events.getByRole("listitem").last()).toBeVisible();
    await expect(summary).toBeFocused();
    // It opens in the page's flow: the next account moves down.
    expect(await gap()).toBeGreaterThan(closed + 100);
    await page.keyboard.press(" ");
    await expect(events.getByRole("listitem").first()).toBeHidden();
    await expect(summary).toBeFocused();
    expect(await gap()).toBe(closed);
  } finally {
    await server.close();
  }
});

// Native couldn't finish this server's sign-out: its card goes, and its
// events stay beside Try again.
test("an unfinished sign-out keeps its server's recent sign-in events", async ({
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
    await page.goto(
      `${origin}/tests/fixtures/identity-badge.html?accounts&events&cleanup`,
    );
    await expect(page.getByRole("alert")).toContainText(
      "Couldn’t sign out of Example Org",
    );
    const retry = page.getByRole("button", { name: "Try again" });
    const events = page.getByRole("group", { name: "Recent sign-in events" });
    await expect(retry).toBeVisible();
    await expect(events).toHaveCount(1);
    await events.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(events.getByRole("listitem")).toHaveCount(10);
    await expect(events.getByRole("listitem").last()).toBeVisible();
  } finally {
    await server.close();
  }
});
