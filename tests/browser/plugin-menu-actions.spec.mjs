import { test, expect } from "./fixture.mjs";
import { holdMenuExit, opened } from "./menu-motion.mjs";
import { openPage } from "./navigation.mjs";

const itemChat = "55555555-5555-4555-8555-555555555555";

test.use({
  pluginFixtures: true,
  productionBroker: true,
  channelIds: ["alpha", itemChat],
  channelNames: { alpha: "Alpha", [itemChat]: "Tracked item" },
  soloChannels: [itemChat],
  ownSoloChannels: [itemChat],
  historyCounts: { alpha: 1, [itemChat]: 1 },
});

async function openRegion(page, app) {
  await page.goto(
    `${app.origin}/?solo-region-fixture&withdrawable-actions&channel-menu-action`,
  );
  await openPage(page, "Messages");
  await page.evaluate((id) => window.fixtureSoloRegion.classify(id), itemChat);
  const row = page.locator(
    `[data-solo-destination-id="${itemChat}"]:not([inert] *)`,
  );
  await expect(row).toBeVisible();
  return {
    row,
    chatMenu: page.getByRole("menu", { name: "Actions for Tracked item" }),
    withdraw: (...ids) =>
      page.evaluate((ids) => window.fixtureSoloRegion.withdraw(...ids), ids),
    ran: () => page.evaluate(() => window.fixtureSoloRegion.ran),
  };
}

const unavailable = (menu, name) =>
  expect(
    menu.getByRole("menuitem", { name, disabled: true, exact: true }),
  ).toHaveCount(1);

// Real hit testing and focus: jsdom has no layout for a press to land on.
test("a click on a plugin action withdrawn under the pointer runs nothing", async ({
  page,
  app,
}) => {
  const { row, chatMenu, withdraw, ran } = await openRegion(page, app);
  const press = async () => {
    await page.mouse.down();
    await page.mouse.up();
  };

  await row.click({ button: "right" });
  await opened(chatMenu);
  await chatMenu.getByRole("menuitem", { name: "Mark reviewed" }).hover();
  await withdraw("review");
  await unavailable(chatMenu, "Mark reviewed");
  await press();
  await expect(chatMenu).toBeVisible();
  expect(await ran()).toEqual([]);
  await chatMenu.getByRole("menuitem", { name: "Remind me later" }).click();
  await expect(chatMenu).toHaveCount(0);
  expect(await ran()).toEqual(["chat:remind"]);

  await page
    .locator('[data-solo-channel-group="alpha"]')
    .getByRole("button", { name: "Actions for Alpha" })
    .press("Enter");
  const headingMenu = page.getByRole("menu", { name: "Actions for Alpha" });
  await opened(headingMenu);
  const inspect = headingMenu.getByRole("menuitem", {
    name: "Inspect catalog",
  });
  await inspect.hover();
  await withdraw("inspect-catalog");
  await unavailable(headingMenu, "Inspect catalog");
  await press();
  await expect(headingMenu).toBeVisible();
  await expect(inspect).toBeVisible();
});

test("a withdrawn plugin action keeps keyboard focus, and arrow keys move on from it", async ({
  page,
  app,
}) => {
  const { row, chatMenu, withdraw, ran } = await openRegion(page, app);
  await row.focus();
  await page.keyboard.press("Shift+F10");
  await opened(chatMenu);
  const remind = chatMenu.getByRole("menuitem", { name: "Remind me later" });
  await page.keyboard.type("Remind");
  await expect(remind).toBeFocused();

  await withdraw("remind");
  await unavailable(chatMenu, "Remind me later");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  expect(await ran()).toEqual([]);
  await expect(remind).toBeFocused();

  await page.keyboard.press("ArrowDown");
  await expect(
    chatMenu.getByRole("menuitem", { name: "Mark reviewed" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(chatMenu).toHaveCount(0);
  await expect(row).toBeFocused();
  expect(await ran()).toEqual(["chat:review"]);
});

test("a closing menu runs and shows only what the plugin still offers", async ({
  page,
  app,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const { row, chatMenu, withdraw, ran } = await openRegion(page, app);
  const exit = await holdMenuExit(page);
  const remind = chatMenu.getByRole("menuitem", { name: "Remind me later" });
  try {
    await row.click({ button: "right", position: { x: 60, y: 8 } });
    await opened(chatMenu);
    await withdraw("remind");
    await unavailable(chatMenu, "Remind me later");
    await page.keyboard.press("Escape");
    await exit.held(chatMenu);
    // Opened again before it's gone, the menu starts over.
    await row.click({ button: "right", position: { x: 20, y: 8 } });
    await expect(chatMenu).toHaveAttribute("data-open", "");
    await expect(remind).toHaveCount(0);

    await chatMenu.getByRole("menuitem", { name: "Mark reviewed" }).click();
    await exit.held(chatMenu);
    await withdraw("remind", "review");
    await unavailable(chatMenu, "Mark reviewed");
    await exit.release();
    await expect(chatMenu).toHaveCount(0);
    await expect(row).toBeFocused();
    expect(await ran()).toEqual([]);
  } finally {
    await exit.release();
  }
});
