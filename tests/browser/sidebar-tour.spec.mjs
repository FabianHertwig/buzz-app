import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({
  largeSidebar: true,
  sidebarTour: true,
  historyCounts: { alpha: 1, beta: 1 },
});

// Placement beside the sidebar, the tidy glide and the trim need real layout
// and animation frames, which a DOM emulator cannot exercise.
const grips = (page) =>
  page
    .getByRole("complementary", { name: "Sidebar", exact: true })
    .getByRole("separator", { name: /^Resize (?!sidebar$)/ });
const sizes = (page) =>
  grips(page).evaluateAll((all) =>
    all.map((grip) => [
      Number(grip.getAttribute("aria-valuenow")),
      Number(grip.getAttribute("aria-valuemax")),
    ]),
  );

test("the sidebar tour opens beside the sidebar, tidies long workspaces to 7 and stays away", async ({
  page,
  app,
}) => {
  await open(page, app);
  const tour = page.getByRole("dialog", { name: "What’s new in the sidebar" });
  await expect(tour).toBeVisible();
  // Beside the sidebar, not over it.
  const sidebar = await page
    .getByRole("complementary", { name: "Sidebar", exact: true })
    .boundingBox();
  const card = await tour.boundingBox();
  expect(card?.x).toBeGreaterThanOrEqual(
    (sidebar?.x ?? 0) + (sidebar?.width ?? 0) - 1,
  );
  // Coming from the earlier sidebar, a long workspace shows everything.
  const long = (await sizes(page)).findIndex(([, max]) => max > 7);
  expect(long).toBeGreaterThanOrEqual(0);
  const grip = grips(page).nth(long);
  const max = await grip.getAttribute("aria-valuemax");
  await expect(grip).toHaveAttribute("aria-valuenow", max ?? "");
  const next = tour.getByRole("button", { name: "Next" });
  while (await next.isVisible()) await next.click();
  await tour.getByRole("button", { name: "Tidy it up" }).click();
  await expect(tour).toBeHidden();
  await expect(grip).toHaveAttribute("aria-valuenow", "7");
  await page.reload();
  await expect(grip).toHaveAttribute("aria-valuenow", "7");
  await expect(tour).toBeHidden();
});
