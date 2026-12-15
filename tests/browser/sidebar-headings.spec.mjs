import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";

test.use({
  dmLabels: true,
  historyCounts: { alpha: 1, beta: 1 },
  pluginFixtures: true,
  enabledPlugins: ["fixture.sidebar-sections"],
  productionBroker: true,
  savedSidebar: true,
});

test.describe("touch headings", () => {
  test.use({ hasTouch: true });

  test("an ordinary heading opens its Actions menu on the first tap", async ({
    page,
    app,
  }) => {
    await page.goto(app.origin);
    await openPage(page, "Messages");
    const actions = page.getByRole("button", {
      name: "More actions for Group",
      exact: true,
    });
    await actions.tap();
    await expect(
      page.getByRole("menu", {
        name: "More actions for Group",
        exact: true,
      }),
    ).toBeVisible();
  });
});

test("hovering a card row reveals its heading actions", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await openPage(page, "Messages");
  for (const [section, row, title] of [
    ["starred", "Alpha", "Favorites"],
    ["group:work", "Beta", "Work"],
    ["plugin:fixture.sidebar-sections/work", /^Queue/, "Workspace"],
  ]) {
    const card = page.locator(`[data-sidebar-section="${section}"]`);
    const actions = `More actions for ${title}`;
    await card.getByRole("button", { name: row, exact: true }).hover();
    await card.getByRole("button", { name: actions, exact: true }).click();
    await expect(
      page.getByRole("menu", { name: actions, exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
});
