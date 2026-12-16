import { expect, test } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";

const solo = "33333333-3333-4333-8333-333333333333";

test.use({
  productionBroker: true,
  channelIds: [solo, "beta"],
  channelNames: { [solo]: "Alpha", beta: "Beta" },
  soloChannels: [solo],
  ownSoloChannels: [solo],
  dmLabels: true,
  historyCounts: { [solo]: 1, beta: 1 },
  enabledPlugins: ["buzz.bestie"],
});

const titles = [
  "Welcome to Buzz",
  "Solo chats",
  "Channels",
  "Direct messages",
  "Activity",
  "Plugins",
  "Questions? Ask here anytime",
];

/** What first run records for someone whose key it created; the native
 * signup that records it is covered by first-run-navigation.test.tsx. */
async function arriveNew(page, app) {
  await page.addInitScript((viewer) => {
    localStorage.setItem(`buzz.seen.v1:${viewer}:buzz.shell/new-to-buzz`, "1");
  }, app.viewer);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(app.origin);
}

// Where plugins show up: the sidebar's Plugins card, or the apps dock in a
// sidebar without one.
const pluginsHome = (page) =>
  page
    .locator('[data-sidebar-section="pages"]')
    .or(page.getByRole("tablist", { name: "Apps" }));
// Search's offer to start the tour; result groups are listboxes, or grids
// when another group's rows carry controls.
const tourOffer = (page) =>
  page
    .getByRole("option", { name: /Take the Buzz tour/ })
    .or(page.getByRole("row", { name: /Take the Buzz tour/ }));
const searchButton = (page) =>
  page.getByRole("button", { name: "Search Buzz", exact: true });

const ringAround = (page, target) =>
  expect
    .poll(async () => {
      const ring = await page
        .getByTestId("welcome-tour-spotlight")
        .boundingBox();
      const box = await target.boundingBox();
      return (
        !!ring &&
        !!box &&
        ring.x <= box.x &&
        ring.y <= box.y &&
        ring.x + ring.width >= box.x + box.width &&
        ring.y + ring.height >= box.y + box.height
      );
    })
    .toBe(true);

test("someone new to Buzz gets the welcome tour once, which outlines each part it's about", async ({
  page,
  app,
}) => {
  await arriveNew(page, app);
  const card = page.getByRole("region", { name: "Welcome to Buzz" });
  const sidebar = page.locator("#shell-navigation");
  // What each card after the welcome moves beside and outlines.
  const outlined = [
    sidebar.locator('[data-sidebar-section="solo"]'),
    sidebar.locator('[data-sidebar-section="channels"]'),
    sidebar.locator('[data-sidebar-section="dms"]'),
    sidebar.getByRole("button", { name: /^Activity/ }),
    pluginsHome(page),
    searchButton(page),
  ];
  await expect(card).toBeVisible();
  for (const [step, title] of titles.entries()) {
    await expect(card.getByRole("heading")).toHaveText(title);
    await expect(card).toContainText(`Step ${step + 1} of ${titles.length}`);
    if (step === 0)
      await expect(page.getByTestId("welcome-tour-spotlight")).toHaveCount(0);
    else await ringAround(page, outlined[step - 1]);
    if (step < titles.length - 1)
      await card.getByRole("button", { name: "Next" }).click();
  }
  await card.getByRole("button", { name: "Back" }).click();
  await expect(card.getByRole("heading")).toHaveText("Plugins");
  await card.getByRole("button", { name: "Close" }).click();
  await expect(card).toBeHidden();
  await expect(page.getByTestId("welcome-tour-spotlight")).toHaveCount(0);
  // Closed counts as seen: it does not come back.
  await page.clock.install();
  await page.reload();
  await expect(searchButton(page)).toBeVisible();
  await page.clock.runFor(3000);
  await expect(card).toHaveCount(0);
});

test("a card whose part of the app turns up late moves to it and outlines it", async ({
  page,
  app,
}) => {
  await arriveNew(page, app);
  const card = page.getByRole("region", { name: "Welcome to Buzz" });
  const solo = page.locator('#shell-navigation [data-sidebar-section="solo"]');
  await expect(card.getByRole("heading")).toHaveText("Welcome to Buzz");
  // The Solo section is still loading when its card comes up.
  await solo.evaluate((section) => {
    window.__soloSection = {
      section,
      parent: section.parentElement,
      next: section.nextSibling,
    };
    section.remove();
  });
  await card.getByRole("button", { name: "Next" }).click();
  await expect(card.getByRole("heading")).toHaveText("Solo chats");
  await expect(page.getByTestId("welcome-tour-spotlight")).toHaveCount(0);
  await page.evaluate(() => {
    const { section, parent, next } = window.__soloSection;
    parent.insertBefore(section, next);
  });
  await ringAround(page, solo);
});

test("someone already using Buzz does not get the welcome tour", async ({
  page,
  app,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(app.origin);
  await expect(searchButton(page)).toBeVisible();
  await page.clock.runFor(3000);
  await expect(
    page.getByRole("region", { name: "Welcome to Buzz" }),
  ).toHaveCount(0);
});

test("search starts the tour again, and its last card leads to setting up an agent", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(app.origin);
  await searchButton(page).click();
  await page.getByRole("combobox", { name: "Search Buzz" }).fill("tour");
  await tourOffer(page).click();
  const card = page.getByRole("region", { name: "Welcome to Buzz" });
  await expect(card.getByRole("heading")).toHaveText("Welcome to Buzz");
  // Asked for, it has keyboard focus once Search is gone.
  await expect(card).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(card.getByRole("heading")).toHaveText(titles[1]);
  // It takes focus once: back from Search, focus stays where Search left it.
  await searchButton(page).click();
  await expect(
    page.getByRole("combobox", { name: "Search Buzz" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(card.getByRole("heading")).toHaveText(titles[1]);
  await expect(card).not.toBeFocused();
  // Asking for it again, mid-tour, starts over at Welcome with focus.
  await searchButton(page).click();
  await page.getByRole("combobox", { name: "Search Buzz" }).fill("tour");
  await tourOffer(page).click();
  await expect(card.getByRole("heading")).toHaveText("Welcome to Buzz");
  await expect(card).toBeFocused();
  for (let step = 1; step < titles.length; step++)
    await page.keyboard.press("ArrowRight");
  await expect(card.getByRole("heading")).toHaveText(titles.at(-1));
  await card.getByRole("button", { name: "Set up your agent" }).click();
  await expect(card).toBeHidden();
  await expect(
    page
      .getByRole("region", { name: "Bestie" })
      .getByRole("heading", { name: "Create your first agent" }),
  ).toBeVisible();
});

test("the tour waits behind Search and while its sidebar is hidden, then picks up where it was", async ({
  page,
  app,
}) => {
  await page.clock.install();
  await arriveNew(page, app);
  const card = page.getByRole("region", { name: "Welcome to Buzz" });
  const spotlight = page.getByTestId("welcome-tour-spotlight");
  // Search opened before the tour arrives keeps it away until it closes.
  await searchButton(page).click();
  const search = page.getByRole("combobox", { name: "Search Buzz" });
  await expect(search).toBeFocused();
  await page.clock.runFor(3000);
  await expect(card).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await page.clock.runFor(1500);
  await expect(card.getByRole("heading")).toHaveText("Welcome to Buzz");
  await card.getByRole("button", { name: "Next" }).click();
  await card.getByRole("button", { name: "Next" }).click();
  await expect(card.getByRole("heading")).toHaveText("Channels");
  // Search over an open tour hides it, and closing Search brings it back.
  await searchButton(page).click();
  await expect(search).toBeFocused();
  await expect(card).toHaveCount(0);
  await expect(spotlight).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(card.getByRole("heading")).toHaveText("Channels");
  // Hiding the sidebar it points at hides the tour and its outline.
  await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(spotlight).toHaveCount(0);
  await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await expect(card.getByRole("heading")).toHaveText("Channels");
  await ringAround(
    page,
    page.locator('#shell-navigation [data-sidebar-section="channels"]'),
  );
});

test.describe("with read state", () => {
  test.use({ readState: true });
  test("an open tour leaves the app usable: message actions, and Shift+Escape stays the app's", async ({
    page,
    app,
  }) => {
    await arriveNew(page, app);
    const card = page.getByRole("region", { name: "Welcome to Buzz" });
    await expect(card).toBeVisible();
    const row = page
      .locator("[data-channel-timeline] [data-message-id]")
      .first();
    await hoverMessage(row);
    await expect(
      row.getByRole("group", { name: "Message actions" }),
    ).toBeVisible();
    await page.mouse.move(0, 0);
    // The app's Mark all as read chord still asks; the tour waits behind it.
    await page.keyboard.press("Shift+Escape");
    const ask = page.getByRole("alertdialog", {
      name: "Mark everything as read?",
    });
    await expect(ask).toBeVisible();
    await expect(card).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(ask).toHaveCount(0);
    await expect(card.getByRole("heading")).toHaveText("Welcome to Buzz");
    // A plain Escape still closes the tour.
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
  });
});

test("a narrow window, which hides the sidebar, offers no tour in search", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(app.origin);
  const search = page.getByRole("combobox", { name: "Search Buzz" });
  const offer = tourOffer(page);
  await searchButton(page).click();
  await search.fill("tour");
  await expect(offer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await page.setViewportSize({ width: 600, height: 800 });
  await searchButton(page).click();
  // Search that's still opening can clear what's typed into it.
  await expect(search).toBeFocused();
  await search.fill("tour");
  await expect(search).toHaveValue("tour");
  await expect(offer).toHaveCount(0);
});
