import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";

// Exercise generic panel motion independently of the bundled Bestie content.
test.use({ enabledPlugins: ["buzz.workflows"], companionFixture: true });

// Actual grid geometry and resize input need a browser, including the host fallback.
for (const destination of ["Messages", "Workflows"]) {
  test(`${destination} main and secondary panels resize without resetting content`, async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.origin);
    await openPage(page, destination);
    const launch = page
      .getByRole("button", { name: "Companion fixture", exact: true })
      .and(page.locator("button[aria-expanded]"));
    const close = page.getByRole("button", {
      name: "Close Companion fixture panel",
      exact: true,
    });
    await launch.click();
    const handle = page.getByRole("separator", {
      name: "Resize main and secondary panels",
    });
    const dock = page.locator("[data-panel-dock]");
    await expect(handle).toBeVisible();
    await dock.evaluate(async (el) => {
      await Promise.allSettled(
        el.getAnimations().map((animation) => animation.finished),
      );
    });
    const initial = await dock.boundingBox();
    const grip = await handle.boundingBox();
    // The docked pane is flush with the conversation, divided by a 1px
    // hairline on its inline-start edge. The capsule sits centred on it.
    expect(
      await handle.evaluate(
        (el) =>
          el.getBoundingClientRect().left +
          Number.parseFloat(getComputedStyle(el, "::after").left),
      ),
    ).toBeCloseTo(initial.x + 0.5);
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    try {
      await page.mouse.move(
        grip.x + grip.width / 2 - 80,
        grip.y + grip.height / 2,
      );
      await expect
        .poll(async () => (await dock.boundingBox()).width)
        .toBeCloseTo(initial.width + 80, 0);
    } finally {
      await page.mouse.up();
    }
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-sidebar-resizing",
    );
    await handle.press("ArrowRight");
    await expect
      .poll(async () => (await dock.boundingBox()).width)
      .toBeCloseTo(initial.width + 64, 0);
    const adjusted = (await dock.boundingBox()).width;
    await close.click();
    await expect(dock).toHaveCount(0);
    await launch.click();
    await expect
      .poll(async () => (await dock.boundingBox()).width)
      .toBeCloseTo(adjusted, 0);
    // The companion keeps one minimum on every host.
    await handle.press("Home");
    await expect
      .poll(async () => (await dock.boundingBox()).width)
      .toBeCloseTo(300, 0);
    await handle.press("End");
    expect(
      await dock.evaluate(
        (el) => el.parentElement.clientWidth - el.getBoundingClientRect().width,
      ),
    ).toBeCloseTo(320, 0);
    await handle.dblclick();
    await expect
      .poll(async () => (await dock.boundingBox()).width)
      .toBeCloseTo(initial.width, 0);
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(handle).toBeHidden();
    await expect(dock).toHaveCSS("position", "absolute");
    await expect(dock).toHaveCSS("width", "420px");
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(handle).toBeVisible();
    const finalGrip = await handle.boundingBox();
    await page.mouse.move(finalGrip.x + 8, finalGrip.y + finalGrip.height / 2);
    await page.mouse.down();
    try {
      await expect(page.locator("html")).toHaveAttribute(
        "data-sidebar-resizing",
        "true",
      );
      await close.press("Enter");
      await expect(handle).toHaveCount(0);
      await expect(page.locator("html")).not.toHaveAttribute(
        "data-sidebar-resizing",
      );
      await expect(page.locator("body")).not.toHaveCSS("user-select", "none");
    } finally {
      await page.mouse.up();
    }
  });
}
