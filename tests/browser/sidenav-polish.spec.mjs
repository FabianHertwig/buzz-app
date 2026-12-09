import {
  activityRow,
  closeSettings,
  openSettings,
  selectCommunity,
  settingsSections,
} from "./navigation.mjs";
import { test, expect } from "./fixture.mjs";

import { open } from "./timeline.mjs";

test.use({ savedSidebar: true });

// Real responsive layout owns the Settings modal and the desktop sidebar.
// Settings has its own navigation; the shell sidebar toggle and its collapsed
// state stay mounted behind it, inert, and work again on close.
test("Settings retains the sidebar toggle across desktop and narrow layouts", async ({
  page,
  app,
}) => {
  await open(page, app);
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await openSettings(page);
  const sidebar = page.getByRole("complementary", {
    name: "Sidebar",
    exact: true,
  });
  const toggle = page.locator("[data-shell-sidebar-toggle]");
  const inert = () =>
    toggle.evaluate(
      (element) => !!element.closest('[aria-hidden="true"], [inert]'),
    );
  await expect(toggle).toHaveCount(1);
  await expect(toggle).toHaveAttribute("aria-label", "Show sidebar");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(await inert()).toBe(true);
  await expect(settingsSections(page)).toBeInViewport();
  await closeSettings(page);
  await expect(toggle).toHaveAccessibleName("Show sidebar");
  await expect(sidebar).not.toBeVisible();
  await toggle.click();
  await expect(sidebar).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(sidebar).not.toBeVisible();

  await page.setViewportSize({ width: 600, height: 950 });
  await expect(toggle).toHaveAccessibleName("Show navigation");
  // Narrow Settings stacks its own navigation; the drawer toggle stays inert.
  await openSettings(page);
  await expect(settingsSections(page)).toBeInViewport();
  await expect(toggle).toHaveAttribute("aria-label", "Show navigation");
  expect(await inert()).toBe(true);
  await closeSettings(page);
  await toggle.click();
  await expect(sidebar).toBeVisible();
  await expect(toggle).toHaveAccessibleName("Hide navigation");
  await sidebar.getByRole("button", { name: "Alpha", exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(sidebar).not.toBeVisible();
  await expect(toggle).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 950 });
  await expect(toggle).toHaveAccessibleName("Show sidebar");
  await toggle.click();
  await expect(sidebar).toBeVisible();
});

test("Retry restores channels from an unavailable session and Activity stays reachable", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1440, height: 220 });
  await page.route("**/session", (route) => route.fulfill({ json: {} }));
  await page.goto(app.origin);
  const sidebar = page.getByRole("complementary", {
    name: "Sidebar",
    exact: true,
  });
  const retry = sidebar.getByRole("button", {
    name: "Try again",
    exact: true,
  });
  await expect(retry).toBeAttached();
  await retry.focus();
  await expect(retry).toBeFocused();
  await expect(retry).toBeInViewport();
  await page.unroute("**/session");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("navigation", { name: "Subscribed channels" }),
  ).toBeVisible();
  await selectCommunity(page, "Personal space");
  await expect(
    sidebar.getByText("Choose a community to see channels.", { exact: true }),
  ).toBeAttached();
  const inbox = activityRow(page);
  await inbox.scrollIntoViewIfNeeded();
  await expect(inbox).toBeInViewport();
  await inbox.click();
  await expect(
    page.getByRole("heading", { name: "Activity", exact: true }),
  ).toBeVisible();
});
