import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ largeSidebar: true, historyCounts: { alpha: 1, beta: 1 } });

test("a clipped sidebar card opens a list of conversations and returns to its place", async ({
  page,
  app,
}) => {
  await open(page, app);
  const list = page.getByRole("navigation", { name: "Subscribed channels" });
  const seeAll = list.getByRole("button", { name: /See all/ }).first();
  await seeAll.scrollIntoViewIfNeeded();
  const scrollTop = await list.evaluate((element) => element.scrollTop);
  await seeAll.click();
  const back = list.getByRole("button", { name: /Back/ });
  await expect(back).toBeFocused();

  const card = back.locator("xpath=ancestor::section");
  const row = card.locator("button[data-channel-id]").last();
  await row.click();
  await expect(row).toHaveAttribute("aria-current", "page");
  await expect(back).toBeVisible();

  await back.focus();
  await page.keyboard.press("Escape");
  await expect(seeAll).toBeFocused();
  await expect(back).toHaveCount(0);
  expect(await list.evaluate((element) => element.scrollTop)).toBe(scrollTop);
});

test("conversation shortcuts and row menus stay within the open card", async ({
  page,
  app,
}) => {
  await open(page, app);
  const list = page.getByRole("navigation", { name: "Subscribed channels" });
  await list
    .getByRole("button", { name: /See all/ })
    .first()
    .click();
  const back = list.getByRole("button", { name: /Back/ });
  const card = back.locator("xpath=ancestor::section");
  const first = card.locator("button[data-channel-id]").first();
  await first.click();
  await expect(first).toHaveAttribute("aria-current", "page");
  for (let step = 0; step < 30; step++) {
    await page.keyboard.press("Alt+ArrowDown");
  }
  const selected = card.locator('button[data-channel-id][aria-current="page"]');
  await expect(first).not.toBeInViewport();
  await expect(selected).toBeInViewport();

  await selected.click({ button: "right" });
  await expect(page.getByRole("menu")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(selected).toBeFocused();
});

test.describe("workspace card removal", () => {
  test.use({
    largeSidebar: false,
    productionBroker: true,
    savedSidebar: true,
    sortingSidebar: true,
    savedSidebarAssignments: { cedar: "work", maple: "work", willow: "work" },
  });

  test("removing a workspace from its page returns to a usable sidebar", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const list = page.getByRole("navigation", { name: "Subscribed channels" });
    const resize = list.getByRole("separator", { name: /Resize Work/ });
    await resize.focus();
    for (let step = 0; step < 4; step++) {
      await page.keyboard.press("ArrowUp");
    }
    await list.getByRole("button", { name: /See all in Work/ }).click();
    await list.getByRole("button", { name: /More actions for Work/ }).click();
    await page.getByRole("menuitem", { name: /Remove workspace/ }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /Remove workspace/ })
      .click();
    await expect(
      list.getByRole("button", { name: /Back from Work/ }),
    ).toHaveCount(0);
    const reassigned = list.locator('button[data-channel-id="cedar"]');
    await reassigned.click();
    await expect(reassigned).toHaveAttribute("aria-current", "page");
  });

  test("dragging a row in a workspace page never moves it to a card hidden underneath", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const list = page.getByRole("navigation", { name: "Subscribed channels" });
    const resize = list.getByRole("separator", { name: /Resize Work/ });
    await resize.focus();
    for (let step = 0; step < 4; step++) {
      await page.keyboard.press("ArrowUp");
    }
    await list.getByRole("button", { name: /See all in Work/ }).click();
    const back = list.getByRole("button", { name: /Back from Work/ });
    const row = back
      .locator("xpath=ancestor::section")
      .locator('button[data-channel-id="cedar"]');
    const from = await row.boundingBox();
    const area = await list.boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    for (let y = from.y; y < area.y + area.height - 8; y += 24) {
      await page.mouse.move(from.x + from.width / 2, y, { steps: 2 });
      await expect(page.locator("[data-drop-target]")).toHaveCount(0);
    }
    await page.mouse.up();
    await back.click();
    await expect(
      list.locator(
        '[data-sidebar-section="group:work"] [data-channel-id="cedar"]',
      ),
    ).toHaveCount(1);
    expect(app.report.sidebarPublications ?? []).toHaveLength(0);
  });
});
