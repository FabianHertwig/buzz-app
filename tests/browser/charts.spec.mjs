import { test, expect } from "./source-fixture.mjs";

const gallery = "/tests/fixtures/message-gallery.html?group=charts";
const overflows = (node) =>
  node.evaluate((e) => e.scrollWidth > e.clientWidth + 1);

// Real SVG layout at a narrow width and large text needs a browser; drawing,
// errors, expansion and the disabled plugin stay in Vitest.
test("charts stay inside a narrow column and at 1.5x text", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(gallery);
  await page.getByRole("button", { name: "Narrow preview" }).click();
  await page.addStyleTag({ content: "html { font-size: 150%; }" });
  for (const id of ["chart-line", "chart-pie"]) {
    const message = page.locator(`[data-message-id="${id}"]`);
    const figure = message.getByRole("figure");
    await expect(message.locator('[role="img"] svg')).toBeVisible();
    await expect(figure.locator("figcaption")).toBeVisible();
    const box = await figure.boundingBox();
    expect(box.width).toBeLessThanOrEqual(360);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(await overflows(figure), id).toBe(false);
  }
  const rows = page
    .locator('[data-message-id="chart-line"]')
    .getByRole("button", { name: /data rows/ });
  await rows.click();
  const table = page.locator('[data-message-id="chart-line"] table').first();
  await expect(table).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});
