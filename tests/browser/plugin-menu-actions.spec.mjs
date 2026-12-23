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

test.describe("a chat whose owner is an agent Buzz hasn't looked up yet", () => {
  const agentChat = "11111111-1111-4111-8111-111111111111";
  const ownerActions = ["Archive chat", "Delete chat"];
  test.use({
    channelLifecycle: true,
    lifecycleRole: "member",
    lifecycleOwnerAgent: true,
    soloChannels: [itemChat, agentChat],
    ownSoloChannels: [itemChat, agentChat],
  });

  async function openAgentChat(page, app) {
    // Tall enough that the menu always opens downward. One that opens upward
    // grows upward too, which moves other rows than the plugin's.
    await page.setViewportSize({ width: 1440, height: 1600 });
    // The agent that made the chat put it in the region.
    app.setChannelMetadata(agentChat, [
      ["name", "Lifecycle channel"],
      ["t", "stream"],
      ["t", "buzz.solo"],
      ["t", "buzz.region:fixture.solo-region:work"],
      ["private"],
      ["P", app.viewer],
    ]);
    await page.goto(
      `${app.origin}/?solo-region-fixture&withdrawable-actions&channel-menu-action`,
    );
    await openPage(page, "Messages");
    const row = page.locator(
      `[data-solo-destination-id="${agentChat}"]:not([inert] *)`,
    );
    await expect(row).toBeVisible();
    const menu = page.getByRole("menu", {
      name: "Actions for Lifecycle channel",
    });
    return {
      row,
      menu,
      remind: menu.getByRole("menuitem", { name: "Remind me later" }),
      ran: () => page.evaluate(() => window.fixtureSoloRegion.ran),
      offered: async (disabled) => {
        for (const name of ownerActions)
          await expect(
            menu.getByRole("menuitem", { name, disabled, exact: true }),
          ).toHaveCount(1);
      },
    };
  }

  for (const input of ["mouse", "keyboard"])
    test(`the ${input} still reaches the plugin action it's on as the lookup finishes`, async ({
      page,
      app,
    }) => {
      app.relay.holdProfiles([app.ownerAgent]);
      const { row, menu, remind, ran, offered } = await openAgentChat(
        page,
        app,
      );
      if (input === "mouse") {
        await row.click({ button: "right" });
        await opened(menu);
        await remind.hover();
      } else {
        await row.focus();
        await page.keyboard.press("Shift+F10");
        await opened(menu);
        await page.keyboard.type("Remind");
        await expect(remind).toBeFocused();
      }
      // The lookup is still out, so neither action can be chosen yet.
      for (const name of ownerActions)
        await expect(
          menu.getByRole("menuitem", { name, disabled: false, exact: true }),
        ).toHaveCount(0);
      app.relay.releaseProfiles();
      await offered(false);
      if (input === "mouse") {
        await page.mouse.down();
        await page.mouse.up();
      } else {
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
      }
      await expect(menu).toHaveCount(0);
      expect(await ran()).toEqual([
        input === "mouse" ? "chat:remind" : "chat:review",
      ]);
      expect(app.report.lifecyclePublications ?? []).toEqual([]);
    });

  test("Archive and Delete stay unavailable until a lookup answers, and a failed one is tried again", async ({
    page,
    app,
  }) => {
    const url = "**/api/relay/primary/query";
    let failed = 0;
    await page.route(url, async (route) => {
      const filters = route.request().postDataJSON();
      if (!filters.some((filter) => filter.authors?.includes(app.ownerAgent)))
        return route.continue();
      failed++;
      app.report.relayFailures ??= [];
      app.report.relayFailures.push(route.request().url());
      await route.fulfill({ status: 403, body: "Forbidden" });
    });
    const { row, menu, offered } = await openAgentChat(page, app);
    const before = failed;
    await row.click({ button: "right" });
    await opened(menu);
    await expect.poll(() => failed).toBeGreaterThan(before);
    await offered(true);
    await menu.getByRole("menuitem", { name: "Archive chat" }).click({
      force: true,
    });
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // The next lookup hangs: still unavailable, but nothing else waits for it.
    await page.unroute(url);
    app.relay.holdProfiles([app.ownerAgent]);
    await row.click({ button: "right" });
    await opened(menu);
    await expect
      .poll(() => app.report.profileHolds.some(({ pending }) => pending))
      .toBe(true);
    await offered(true);
    app.relay.releaseProfiles();
    await offered(false);
    expect(app.report.lifecyclePublications ?? []).toEqual([]);
  });
});
