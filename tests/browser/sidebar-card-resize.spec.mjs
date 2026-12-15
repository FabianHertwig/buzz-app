import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { animationsSettled } from "./animations.mjs";

test.use({ largeSidebar: true, historyCounts: { alpha: 1, beta: 1 } });

// Dragging a card's grip needs real layout, scrolling and animation frames,
// which a DOM emulator cannot exercise.
const list = (page) =>
  page.getByRole("navigation", { name: "Subscribed channels" });
const grips = (page) =>
  page
    .getByRole("complementary", { name: "Sidebar", exact: true })
    .getByRole("separator", { name: /^Resize (?!sidebar$)/ });
const center = async (locator) => {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Element has no layout");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
const top = (locator) =>
  locator.evaluate((element) => element.getBoundingClientRect().top);
const scrollTop = (page) => list(page).evaluate((element) => element.scrollTop);

test("shrinking the last card at the end of the list moves only its edge", async ({
  page,
  app,
}) => {
  await open(page, app);
  const grip = grips(page).last();
  // Open the last card full, so the list overflows and ends at its grip.
  await grip.focus();
  await grip.press("Enter");
  await expect(grip).toHaveAttribute(
    "aria-valuenow",
    (await grip.getAttribute("aria-valuemax")) ?? "",
  );
  await list(page).evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(0);
  // Something above the card, which must stay where it is.
  const anchor = list(page).locator("[data-card-rows]").first();
  const anchorTop = await top(anchor);
  const from = await center(grip);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  // Start slowly inside the auto-scroll band at the bottom of the list.
  await page.mouse.move(from.x, from.y - 15, { steps: 10 });
  await page.mouse.move(from.x, from.y - 120, { steps: 8 });
  await expect
    .poll(async () => (await center(grip)).y)
    .toBeCloseTo(from.y - 120, -1);
  expect(await top(anchor)).toBeCloseTo(anchorTop, 0);
  await page.mouse.up();
  // Settling onto a row doesn't slide the nav down either.
  await expect(grip).not.toHaveAttribute("data-resizing");
  await animationsSettled(list(page), { subtree: true });
  expect(await top(anchor)).toBeCloseTo(anchorTop, 0);
  // The held space goes as it leaves view, and the list ends at its content.
  await list(page).evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect
    .poll(() =>
      list(page).evaluate((element) =>
        element.style.getPropertyValue("--sidebar-hold-end"),
      ),
    )
    .toBe("");

  // Grow from the bottom, then reverse without losing the scroll already made.
  await list(page).evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const bottom = await scrollTop(page);
  const edge = await center(grip);
  await page.mouse.move(edge.x, edge.y);
  await page.mouse.down();
  await page.mouse.move(edge.x, edge.y + 10);
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(bottom + 30);
  await page.mouse.move(edge.x, edge.y - 60, { steps: 8 });
  await expect
    .poll(async () => (await center(grip)).y)
    .toBeCloseTo(edge.y - 60, -1);
  expect(await scrollTop(page)).toBeGreaterThan(bottom + 30);
  await page.mouse.up();
});

test("dragging a card's grip past the list's bottom edge scrolls and keeps growing it", async ({
  page,
  app,
}) => {
  await open(page, app);
  // The card with the most conversations, so it has plenty to grow into.
  const sizes = await grips(page).evaluateAll((all) =>
    all.map((grip) => Number(grip.getAttribute("aria-valuemax"))),
  );
  const grip = grips(page).nth(sizes.indexOf(Math.max(...sizes)));
  const shown = Number(await grip.getAttribute("aria-valuenow"));
  expect(shown).toBeLessThan(Math.max(...sizes) - 10);
  await grip.scrollIntoViewIfNeeded();
  const scrolled = await scrollTop(page);
  const from = await center(grip);
  const bounds = await list(page).boundingBox();
  if (!bounds) throw new Error("List has no layout");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  // Hold just inside the bottom edge: the list scrolls under the pointer.
  await page.mouse.move(from.x, bounds.y + bounds.height - 4, { steps: 8 });
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(scrolled + 40);
  // The grip rides along under the pointer as the card grows.
  expect((await center(grip)).y).toBeGreaterThan(bounds.y + bounds.height - 48);
  await page.mouse.up();
  await expect
    .poll(async () => Number(await grip.getAttribute("aria-valuenow")))
    .toBeGreaterThan(shown);
});

test("a clipped card keeps whole rows as the text size changes", async ({
  page,
  app,
}) => {
  await open(page, app);
  // A card showing fewer rows than it holds, so its edge cuts through them.
  const sizes = await grips(page).evaluateAll((all) =>
    all.map(
      (grip) =>
        Number(grip.getAttribute("aria-valuemax")) -
        Number(grip.getAttribute("aria-valuenow")),
    ),
  );
  const index = sizes.findIndex((hidden) => hidden > 0);
  expect(index).toBeGreaterThanOrEqual(0);
  const grip = grips(page).nth(index);
  const shown = await grip.getAttribute("aria-valuenow");
  // No row shows only in part past the card's edge.
  const edge = () =>
    grip.evaluate((handle) => {
      let body = handle.previousElementSibling;
      while (body && !body.hasAttribute("data-card-body"))
        body = body.previousElementSibling;
      const rows = body?.querySelector("[data-card-rows]");
      if (!rows) throw new Error("Grip has no card rows");
      const bottom = rows.getBoundingClientRect().bottom;
      const all = [...rows.querySelectorAll("[data-card-row]")].filter(
        (row) =>
          !row.hasAttribute("data-card-pinned") &&
          !row.hasAttribute("data-card-leaving"),
      );
      const shown = all.filter((row) => !row.inert);
      const next = all.find((row) => row.inert);
      const end = Math.max(
        ...shown.map((row) => row.getBoundingClientRect().bottom),
      );
      const start = next?.getBoundingClientRect().top ?? end;
      // The edge falls in the gap after the last whole row shown.
      return end <= bottom + 0.5 && start >= bottom - 0.5;
    });
  const scale = (value) =>
    page.evaluate((next) => {
      document.documentElement.style.setProperty(
        "--buzz-text-scale",
        String(next),
      );
    }, value);
  expect(await edge()).toBe(true);
  for (const value of [2, 1]) {
    await scale(value);
    await expect.poll(edge).toBe(true);
    await expect(grip).toHaveAttribute("aria-valuenow", shown ?? "");
  }
  // Rows can grow without the card's width changing (a late font, a denser
  // setting); the card follows them too.
  const taller = await page.addStyleTag({
    content: "[data-card-row] { padding-block: 0.375rem; }",
  });
  await expect.poll(edge).toBe(true);
  await expect(grip).toHaveAttribute("aria-valuenow", shown ?? "");
  await taller.evaluate((style) => style.remove());
  await expect.poll(edge).toBe(true);
  // A card closed while the text size changes measures again on opening.
  const name = (await grip.getAttribute("aria-label"))?.replace(/^Resize /, "");
  const summary = page.locator(`summary[aria-label="${name}"]`);
  await summary.press("Enter");
  await expect(grip).toBeHidden();
  await scale(2);
  await summary.press("Enter");
  await expect(grip).toBeVisible();
  await expect.poll(edge).toBe(true);
  await expect(grip).toHaveAttribute("aria-valuenow", shown ?? "");
});
