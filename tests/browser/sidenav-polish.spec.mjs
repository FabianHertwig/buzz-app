import { pauseClock } from "./clock.mjs";
import {
  activityRow,
  closeSettings,
  openSettings,
  selectCommunity,
  settingsSections,
  settleShellToggle,
} from "./navigation.mjs";
import { test, expect } from "./fixture.mjs";

import { open, wheel } from "./timeline.mjs";

// These layout/navigation journeys exercise the opt-in Bestie surface.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const key = "buzzodz.plugins.v1";
    if (localStorage.getItem(key) === null)
      localStorage.setItem(
        key,
        JSON.stringify({ version: 2, enabled: { "buzz.bestie": true } }),
      );
  });
});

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
  const box = await toggle.boundingBox();
  expect([box.width, box.height]).toEqual([32, 32]);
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

// A real grid/overlay measurement is needed: DOM presence misses implicit columns.
// Inbox and Bestie leave companion placement to the shell frame, unlike Messages.
test.extend({ companionFixture: true })(
  "Inbox and Bestie pages retain companion layout across navigation and resize",
  async ({ page, app }) => {
    await open(page, app);
    const sidebar = page.getByRole("navigation", {
      name: "Subscribed channels",
    });
    // Every page is a row in the Messages sidebar's Plugins card.
    const pages = page.getByRole("navigation", { name: "Pages", exact: true });
    const launcher = page.locator(
      '.shell-header button[aria-label="Companion fixture"]',
    );
    const companion = page.getByRole("complementary", {
      name: "Companion fixture",
      exact: true,
    });
    const checkGeometry = async (body, overlay) => {
      await expect(companion).toBeVisible();
      await expect
        .poll(async () => {
          const card = await companion.boundingBox();
          const bounds = await body.boundingBox();
          if (!card || !bounds) return false;
          return overlay
            ? Math.abs(card.x + card.width - bounds.x - bounds.width) < 2 &&
                card.x < bounds.x + bounds.width
            : card.x >= bounds.x + bounds.width;
        })
        .toBe(true);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
        .toBe(page.viewportSize().width);
    };
    const showNavigation = async () => {
      // Messages owns the channel sidebar.
      if (page.viewportSize().width <= 650) await settleShellToggle(page);
      const show = page.getByRole("button", {
        name: "Show navigation",
        exact: true,
      });
      if (await show.isVisible()) await show.click();
    };
    const selectChannel = async (name) => {
      await showNavigation();
      await sidebar.getByRole("button", { name, exact: true }).click();
    };
    const openPage = async (name) => {
      await showNavigation();
      if (name === "Activity") await activityRow(page).click();
      else
        await pages
          .getByRole("button", {
            name: name === "Your agent" ? "Create an agent" : name,
            exact: true,
          })
          .click();
      const body = page.getByRole("region", { name, exact: true });
      await expect(
        name === "Activity"
          ? body.getByRole("button", { name: /^From / })
          : body.getByRole("heading", { name, exact: true }),
      ).toBeVisible();
      return body;
    };
    for (const width of [1440, 900, 600]) {
      await page.setViewportSize({ width, height: 950 });
      let body = await openPage("Activity");
      await launcher.click();
      await checkGeometry(body, width <= 1000);
      body = await openPage("Your agent");
      await checkGeometry(body, width <= 1000);
      await launcher.click();
      await expect(companion).not.toBeVisible();
      await selectChannel("Alpha");
      await launcher.click();
      body = await openPage("Activity");
      await checkGeometry(body, width <= 1000);
      await launcher.click();
    }
  },
);

// Real text layout: a rename changes scrollWidth without resizing the label box.
// Wheel scrolling and clipping in a short viewport require a real layout engine.
test("non-ready sidebar keeps Retry reachable while dock pages remain available", async ({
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
  const scroller = sidebar.locator('[class*="_channelList_"]');
  const scrollToBottom = async (target) => {
    await scroller.hover();
    // Visibility is not input completion: focusing early interrupts WebKit's
    // smooth wheel at a visible-but-not-fully-scrolled Retry button. The shared
    // helper observes scrollend before dispatch; an already-reached edge needs
    // no gesture (and would emit no scrollend).
    if (
      await scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop > 1,
      )
    )
      await wheel(page, 800, scroller);
    await expect
      .poll(() =>
        scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(1);
    await expect
      .poll(async () => {
        const bounds = await sidebar.boundingBox();
        const row = await target.boundingBox();
        return (
          !!bounds &&
          !!row &&
          row.y >= bounds.y &&
          row.y + row.height <= bounds.y + bounds.height
        );
      })
      .toBe(true);
  };
  const expectUnclippedFocus = async (button) => {
    await page.keyboard.press("Tab");
    await button.focus();
    await expect(button).toBeFocused();
    await expect
      .poll(() =>
        button.evaluate((element) => {
          const style = getComputedStyle(element);
          const extent =
            parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
          let scroll = element.parentElement;
          while (scroll && getComputedStyle(scroll).overflowY !== "auto")
            scroll = scroll.parentElement;
          scroll ??= element.closest('[aria-label="Sidebar"]');
          if (!scroll || style.outlineStyle === "none" || extent <= 0)
            return false;
          const row = element.getBoundingClientRect();
          const clip = scroll.getBoundingClientRect();
          return (
            row.left - extent >= clip.left &&
            row.right + extent <= clip.left + scroll.clientWidth
          );
        }),
      )
      .toBe(true);
  };
  const expectRingAboveScrollEnd = () =>
    expect
      .poll(() =>
        retry.evaluate((element) => {
          const style = getComputedStyle(element);
          const extent =
            parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
          return (
            element.getBoundingClientRect().bottom + extent <=
            element.parentElement.getBoundingClientRect().bottom
          );
        }),
      )
      .toBe(true);
  await scrollToBottom(retry);
  await expectUnclippedFocus(retry);
  await expectRingAboveScrollEnd();
  // Content height can be fractional while scroll offsets snap to whole
  // pixels; hosted WebKit clipped the ring that way.
  for (const fraction of [0.3, 0.7]) {
    const layout = await page.addStyleTag({
      content: `[aria-label="Sidebar"] p { padding-block-end: ${fraction}px; }`,
    });
    await scrollToBottom(retry);
    await expectRingAboveScrollEnd();
    await layout.evaluate((element) => element.remove());
  }
  await page.unroute("**/session");
  await retry.click();
  await expect(
    page.getByRole("navigation", { name: "Subscribed channels" }),
  ).toBeVisible();
  await selectCommunity(page, "Personal space");
  const status = sidebar.getByText("Choose a community to see channels.", {
    exact: true,
  });
  await expect(status).toBeAttached();
  await scrollToBottom(status);
  const inbox = activityRow(page);
  await inbox.scrollIntoViewIfNeeded();
  await expect(inbox).toBeInViewport();
  await inbox.click();
  await expect(
    page.getByRole("heading", { name: "Activity", exact: true }),
  ).toBeVisible();
});

// Pixel positions across two sidebar states need a real layout engine.

// jsdom cannot establish the browser's pointerdown/pointerup click targeting.
test("Bestie stays clickable while its invitation artwork rotates", async ({
  page,
  app,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install();
  await open(page, app);
  const pages = page.getByRole("navigation", { name: "Pages", exact: true });
  const bestie = pages.getByRole("button", {
    name: "Create an agent",
    exact: true,
  });
  const image = bestie.locator("img");
  await expect
    .poll(() => image.evaluate((element) => element.naturalWidth))
    .toBeGreaterThan(0);
  const source = await image.getAttribute("src");
  const bounds = await image.boundingBox();
  if (!bounds) throw new Error("Missing Bestie artwork bounds");
  await pauseClock(page);
  await page.mouse.move(
    bounds.x + bounds.width / 2,
    bounds.y + bounds.height / 2,
  );
  await page.mouse.down();
  try {
    await page.clock.runFor(5_000);
    await expect(image).not.toHaveAttribute("src", source);
  } finally {
    await page.mouse.up();
    await page.clock.resume();
  }
  await expect(bestie).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("region", { name: "Your agent", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "Subscribed channels" })
    .getByRole("button", { name: "Alpha", exact: true })
    .click();
  await expect(bestie).not.toHaveAttribute("aria-current");
  await bestie.focus();
  await page.keyboard.press("Enter");
  await expect(bestie).toHaveAttribute("aria-current", "page");
});

// A real grid/overlay measurement is needed: DOM presence misses implicit columns.
// Inbox and Bestie leave companion placement to the shell frame, unlike Messages.
