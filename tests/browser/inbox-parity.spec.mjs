import { hoverMessage } from "./message-actions.mjs";
import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";

test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  historyCounts: { alpha: 2, beta: 1 },
});

// Exercises the registered Inbox plugin, real profile contribution and portal focus.
// Leaf renderer tests cannot prove that the page supplies the host services.
test("the same signed mention opens its profile in Inbox and Channels", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await openPage(page, "Activity");
  const root = app.histories
    .get("primary/alpha")
    .find((event) => event.content === "Thread root 0");
  const message = app.append(
    "primary",
    "alpha",
    "@Fixture Reader shared mention",
    true,
    false,
    root.id,
    undefined,
    [["p", app.viewer]],
  );
  const inbox = page.getByRole("region", { name: "Activity", exact: true });
  // The thread's preview follows whichever reply loaded last.
  await inbox
    .getByRole("list", { name: "Activity", exact: true })
    .getByRole("button", { name: "Open Alice Fixture in #Alpha", exact: true })
    .click();
  const detail = inbox.getByRole("region", {
    name: "Conversation in Alpha",
    exact: true,
  });
  const row = detail.locator(`[data-message-id="${message.id}"]`);
  // A pending exact reveal would move the reader under the profile tab below.
  await expect(row).toBeInViewport();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const mention = row.getByRole("button", {
    name: "View Fixture Reader profile",
    exact: true,
  });
  await expect(row).toContainText("shared mention");
  await expect(mention).toBeVisible();
  const composer = detail.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  await composer.fill("Preserved Inbox reply");
  // Inbox hosts the profile as a tab beside the thread, as Channels' tabs do.
  const side = inbox.getByRole("tablist", { name: "Panel tabs" });
  const profileTab = side.getByRole("tab", {
    name: "Fixture Reader",
    exact: true,
  });
  const threadTab = side.getByRole("tab", {
    name: "Thread root 0",
    exact: true,
  });
  const profile = inbox.getByRole("complementary", {
    name: "Profile",
    exact: true,
  });
  await mention.focus();
  await mention.press("Enter");
  await expect(profileTab).toHaveAttribute("aria-selected", "true");
  await expect(profile).toContainText("Fixture Reader");
  await threadTab.click();
  await expect(mention).toBeVisible();
  await expect(composer).toHaveJSProperty("value", "Preserved Inbox reply");
  await page.setViewportSize({ width: 560, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.addStyleTag({ content: "html { font-size: 125%; }" });
  await mention.click();
  await expect(profileTab).toHaveAttribute("aria-selected", "true");
  await expect(profile).toContainText("Fixture Reader");
  await side
    .getByRole("button", { name: "Close Fixture Reader tab", exact: true })
    .click();
  await expect(profileTab).toHaveCount(0);
  await expect(threadTab).toHaveAttribute("aria-selected", "true");
  await expect(composer).toHaveJSProperty("value", "Preserved Inbox reply");
  // Channels shows the same signed reply in its own thread.
  await page.setViewportSize({ width: 1280, height: 900 });
  await openPage(page, "Messages");
  await page
    .getByRole("navigation", { name: "Subscribed channels" })
    .getByRole("button", { name: /^Alpha/ })
    .click();
  await page
    .locator(`[data-message-id="${root.id}"]`)
    .filter({ visible: true })
    .getByRole("button", { name: /^View thread/ })
    .click();
  const channelRow = page
    .locator(`[data-message-id="${message.id}"]`)
    .filter({ visible: true });
  await channelRow
    .getByRole("button", { name: "View Fixture Reader profile", exact: true })
    .click();
  await expect(
    page.getByText("Fixture Reader", { exact: true }).last(),
  ).toBeVisible();
});

test("Activity and Channels render identical message contextual and overflow menus, and Activity forwards in place", async ({
  page,
  app,
}) => {
  const menuItems = async () => {
    const items = page.getByRole("menuitem");
    await expect(items.first()).toBeVisible();
    return items.evaluateAll((nodes) =>
      nodes.map((node) => node.textContent?.trim() ?? ""),
    );
  };
  const readMenus = async (row) => {
    await hoverMessage(row);
    await row
      .getByRole("button", { name: "More message actions", exact: true })
      .click();
    const overflow = await menuItems();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem")).toHaveCount(0);

    await row
      .locator("[data-message-action-anchor] p")
      .first()
      .click({ button: "right" });
    const context = await menuItems();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem")).toHaveCount(0);
    return { overflow, context };
  };

  await page.goto(app.origin);
  await openPage(page, "Activity");
  const inbox = page.getByRole("region", { name: "Activity", exact: true });
  await expect(inbox.getByText("Checking recent activity…")).toHaveCount(0);
  await inbox
    .getByRole("button", {
      name: "Open Alice Fixture in #Alpha",
      exact: true,
    })
    .click();
  const detail = inbox.getByRole("region", {
    name: "Conversation in Alpha",
    exact: true,
  });
  const activityRow = detail
    .locator("[data-message-id]")
    .filter({ hasText: "Unread reply 0" })
    .first();
  await expect(activityRow).toBeVisible();
  const messageId = await activityRow.getAttribute("data-message-id");
  const activityMenus = await readMenus(activityRow);

  // Forwarding from Activity opens the dialog right over Activity without leaving it.
  await hoverMessage(activityRow);
  await activityRow
    .getByRole("button", { name: "More message actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Forward message", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Forward message",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(inbox).toBeVisible();

  // Open the exact same reply in Channels and compare both menus item for item.
  const root = app.histories
    .get("primary/alpha")
    .find((event) => event.content === "Thread root 0");
  await openPage(page, "Messages");
  await page
    .getByRole("navigation", { name: "Subscribed channels" })
    .getByRole("button", { name: /^Alpha/ })
    .click();
  await page
    .locator(`[data-message-id="${root.id}"]`)
    .filter({ visible: true })
    .getByRole("button", { name: /^View thread/ })
    .click();
  const channelRow = page
    .locator(`[data-message-id="${messageId}"]`)
    .filter({ visible: true })
    .first();
  await expect(channelRow).toBeVisible();
  const channelMenus = await readMenus(channelRow);

  expect(activityMenus.overflow).toContain("Forward message");
  expect(activityMenus.context).toContain("Forward message");
  expect(activityMenus.overflow).toEqual(channelMenus.overflow);
  expect(activityMenus.context).toEqual(channelMenus.context);
});
