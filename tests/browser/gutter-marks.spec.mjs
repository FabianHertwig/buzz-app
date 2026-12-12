import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import { clickRow, hoverRow, virtuaIdle } from "./timeline.mjs";

test.use({ video: "on" });

async function hoverNeighborToolbar(page, history) {
  const neighbor = history.locator(`[data-message-id="${"4".repeat(64)}"]`);
  await hoverRow(
    page,
    neighbor.locator("[data-message-action-anchor]"),
    history,
  );
  const toolbar = neighbor.getByRole("group", {
    name: "Message actions",
    includeHidden: true,
  });
  await expect
    .poll(() => toolbar.evaluate((bar) => bar.matches(":popover-open")))
    .toBe(true);
  // Every control retains its own hit surface beside the seam mark.
  for (const button of await toolbar.getByRole("button").all()) {
    await hoverRow(page, button, history);
    if (!(await button.isDisabled())) await button.click({ trial: true });
  }
  await toolbar.getByRole("button", { name: "More message actions" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await hoverRow(
    page,
    neighbor.locator("[data-message-action-anchor]"),
    history,
  );
  // Enter the mark directly while the neighboring toolbar is open.
  // The preview and subsequent click must still reach the mark.
}

for (const density of ["default", "compact"]) {
  test(`gutter marks preview, expand and reveal title messages in ${density} density`, async ({
    browserName,
    page,
  }, testInfo) => {
    const server = await createServer({
      configFile: false,
      envFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    await server.listen();
    try {
      if (density === "compact") await page.clock.install();
      await page.setViewportSize({ width: 860, height: 700 });
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter`,
      );
      await page
        .getByRole("button", {
          name: density === "compact" ? "Compact" : "Bubbles",
          exact: true,
        })
        .click();
      const history = page.getByRole("region", {
        name: "Channel message history",
      });
      await expect(
        history.getByRole("button", { name: /^Thread by/ }),
      ).toHaveCount(3);
      await page.screenshot({
        path: testInfo.outputPath(`gutter-${density}-before.png`),
      });
      await page.getByRole("button", { name: "Channel actions" }).click();
      await expect(
        page.getByRole("menuitemradio", { name: "Compact rows" }),
      ).toHaveAttribute("aria-checked", "true");
      await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      const marks = history.locator("[data-gutter-side]");
      await expect(marks).toHaveCount(density === "compact" ? 1 : 2);
      await expect(
        history.getByRole("button", { name: /^Thread by/ }),
      ).toHaveCount(0);
      for (const width of [860, 420]) {
        await page.mouse.move(0, 0);
        await page.setViewportSize({ width, height: 700 });
        await virtuaIdle(page, history);
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}-closed.png`),
        });
        const mark = marks.first();
        if (width === 420) await hoverNeighborToolbar(page, history);
        await hoverRow(page, mark, history);
        const previewRows = page.getByRole("button", { name: /^Open thread:/ });
        const previewRow =
          density === "compact"
            ? page.getByRole("button", {
                name: /^Open thread: Second thread title by /,
              })
            : previewRows.first();
        await expect(previewRow).toBeVisible();
        await expect(previewRows).toHaveCount(density === "compact" ? 3 : 1);
        // Crossing from the mark into the card must keep the row actionable.
        await previewRow.hover();
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}-preview.png`),
        });
        if (width === 860) {
          await previewRow.click();
          await expect(mark).toBeFocused();
          await expect(page.locator("output")).toHaveText(
            `Opened thread ${density === "compact" ? "2".repeat(64) : "activity-3"}`,
          );
          await page.mouse.move(0, 0);
          // The fixture's output moves history. Finish that reflow before
          // starting a fresh hover rest on the mark at its new position.
          await virtuaIdle(page, history);
          await hoverRow(page, mark, history);
          await expect(previewRow).toBeVisible();
        }
        await page.keyboard.press("Escape");
        await expect(previewRows).toHaveCount(0);
        await mark.click();
        await expect(previewRows).toHaveCount(0);
        await expect(
          history.getByRole("button", { name: /^Thread by/ }),
        ).toHaveCount(3);
        await expect(mark).toHaveAttribute("aria-expanded", "true");
        const tray = history.getByRole("region", { name: "3 updates" });
        await expect(tray).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}-tray.png`),
        });
        if (width === 860) {
          const titleRow = history.getByRole("button", {
            name: /^Thread by .*: Second thread title/,
          });
          await hoverRow(page, titleRow, history);
          await titleRow
            .locator("xpath=..")
            .getByRole("button", { name: "More message actions" })
            .click();
          await expect(page.getByRole("menu")).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(page.getByRole("menu")).toHaveCount(0);
          await expect(tray).toBeVisible();
        }
        await mark.click();
        await expect(
          history.getByRole("button", { name: /^Thread by/ }),
        ).toHaveCount(0);
        await expect(mark).toHaveAttribute("aria-expanded", "false");
        await expect(mark).toBeFocused();
        await expect(mark).toBeInViewport({ ratio: 1 });
        // Let the hover rest expire with the pointer still on the mark.
        if (density === "compact") await page.clock.runFor(300);
        await expect(
          page.getByRole("button", { name: /^Open thread/ }),
        ).toHaveCount(0);
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}.png`),
        });
        if (density === "compact" && width === 420) {
          await page.mouse.move(0, 0);
          await hoverRow(page, mark, history);
          await expect(previewRows).toHaveCount(3);
          await mark.click();
          // Leave the cursor over the mark while closing the tray by keyboard.
          await mark.press("Escape");
          await expect(mark).toHaveAttribute("aria-expanded", "false");
          await page.clock.runFor(300);
          await expect(previewRows).toHaveCount(0);
        }
      }
      if (density === "default") {
        await marks.first().click({ modifiers: ["Meta"] });
        await expect(page.getByText("Opened thread activity-3")).toBeVisible();
      }
      await page.getByRole("button", { name: "Surround with history" }).click();
      await history.evaluate((element) => {
        element.scrollTop = 0;
      });
      await expect(marks).toHaveCount(0);
      await page.getByRole("button", { name: "Visit first update" }).click();
      const second = history.getByRole("button", {
        name: /^Thread by .*: Second thread title/,
      });
      await expect(second).toBeVisible();
      // Close after the jump has settled too: a retained jump can otherwise
      // mask a seam shift by scrolling when the tray shrinks.
      await virtuaIdle(page, history);
      await second.press("Escape");
      await expect(second).toHaveCount(0);
      await virtuaIdle(page, history);
      await expect(marks.first()).toBeFocused();
      await expect(marks.first()).toBeInViewport({ ratio: 1 });
      await expect(
        page.getByRole("button", { name: /^Open thread/ }),
      ).toHaveCount(0);
      await page.mouse.move(0, 0);
      await page.keyboard.press("Enter");
      const firstTitle = history.getByRole("button", {
        name: /^Thread by .*: Thread title fixture\./,
      });
      const tab =
        browserName === "webkit" && process.platform === "darwin"
          ? "Alt+Tab"
          : "Tab";
      if (density === "default") await page.keyboard.press(tab);
      await page.keyboard.press(tab);
      await expect(firstTitle).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(
        page.getByText(`Opened thread ${"1".repeat(64)}`),
      ).toBeVisible();
    } finally {
      await server.close();
    }
  });
}

test("a toolbar clears the nearest mark when a day divider splits title runs", async ({
  page,
}) => {
  const server = await createServer({
    configFile: false,
    envFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.setViewportSize({ width: 420, height: 700 });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&split-days`,
    );
    await page.getByRole("button", { name: "Compact", exact: true }).click();
    await page.getByRole("button", { name: "Channel actions" }).click();
    await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
    await page.keyboard.press("Escape");
    const history = page.getByRole("region", {
      name: "Channel message history",
    });
    const marks = history.locator("[data-gutter-side]");
    await expect(marks).toHaveCount(2);
    await virtuaIdle(page, history);
    await hoverNeighborToolbar(page, history);
    await hoverRow(page, marks.last(), history);
    await expect(
      page.getByRole("button", { name: /^Open thread:/ }),
    ).toBeVisible();
    await marks.last().click();
    await expect(
      history.getByRole("button", { name: /^Thread by .*: Third title/ }),
    ).toBeVisible();
  } finally {
    await server.close();
  }
});

test("closing the tray with Escape leaves incoming messages free to follow the bottom", async ({
  page,
}) => {
  const server = await createServer({
    configFile: false,
    envFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.setViewportSize({ width: 420, height: 700 });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&tail-history`,
    );
    await page.getByRole("button", { name: "Compact", exact: true }).click();
    await page.getByRole("button", { name: "Channel actions" }).click();
    await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
    await page.keyboard.press("Escape");
    const history = page.getByRole("region", {
      name: "Channel message history",
    });
    const mark = history.locator("[data-gutter-side]");
    await clickRow(page, mark, history);
    await history
      .getByRole("button", { name: /^Thread by .*: Second thread title/ })
      .press("Escape");
    await virtuaIdle(page, history);
    await expect(mark).toBeFocused();
    await expect(mark).toBeInViewport({ ratio: 1 });
    // Deliver fixture data without reader input: a real click would end even
    // a stale handoff and hide a later render taking the viewport back.
    await page
      .getByRole("button", { name: "Receive messages" })
      .evaluate((button) => button.click());
    await virtuaIdle(page, history);
    await expect(
      history.getByText("Incoming message 79", { exact: true }),
    ).toBeInViewport();
    await expect(mark).not.toBeInViewport();
  } finally {
    await server.close();
  }
});
