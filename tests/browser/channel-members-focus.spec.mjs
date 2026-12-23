import { expect, test } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";
import { animationsSettled } from "./animations.mjs";

let server;
let directory;
let url;

// Immutable build/server per worker; each test owns its page and fixture state.
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  directory = await mkdtemp(join(tmpdir(), "buzz-focus-"));
  const config = {
    root,
    configFile: false,
    envFile: false,
    logLevel: "error",
    plugins: [react()],
    build: {
      rollupOptions: {
        input: join(root, "tests/browser/channel-members-focus.html"),
      },
      outDir: join(directory, "dist"),
      emptyOutDir: true,
      target: "esnext",
    },
  };
  await build(config);
  server = await preview({
    ...config,
    preview: { host: "127.0.0.1", port: 0, strictPort: true },
  });
  url = `http://127.0.0.1:${server.httpServer.address().port}/tests/browser/channel-members-focus.html`;
});
test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function centerHit(control, { sameRow = false } = {}) {
  return control.evaluate((element, sameRow) => {
    const bounds = element.getBoundingClientRect();
    const hit = document.elementFromPoint(
      bounds.left + bounds.width / 2,
      bounds.top + bounds.height / 2,
    );
    if (hit === element || (hit !== null && element.contains(hit))) return true;
    const row = sameRow ? element.closest("li") : null;
    return row?.contains(hit) ?? false;
  }, sameRow);
}

function tabKey(browserName, backwards = false) {
  return `${browserName === "webkit" && process.platform === "darwin" ? "Alt+" : ""}${backwards ? "Shift+" : ""}Tab`;
}

async function settledFrames(page, count = 2) {
  await page.evaluate(
    (count) =>
      new Promise((resolve) => {
        function frame() {
          if (--count === 0) resolve();
          else requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      }),
    count,
  );
}

async function settledScrollTop(list, idleFor = 200) {
  let previous;
  let unchangedSince;
  await expect
    .poll(
      async () => {
        const current = await list.evaluate((element) => element.scrollTop);
        const now = performance.now();
        if (current !== previous) {
          previous = current;
          unchangedSince = now;
        }
        return now - unchangedSince;
      },
      { intervals: [50] },
    )
    .toBeGreaterThanOrEqual(idleFor);
  return previous;
}

async function memberGeometry(dialog) {
  return dialog.evaluate((element) => {
    const list = element.querySelector('[aria-label="Member list"]');
    const tabs = element.querySelector('[role="tablist"]');
    const panel = list.querySelector('[role="tabpanel"]:not([hidden])');
    const box = (e) => {
      const r = e.getBoundingClientRect();
      return {
        top: r.top,
        bottom: r.bottom,
        left: r.left,
        right: r.right,
        height: r.height,
      };
    };
    let top = 0,
      bottom = innerHeight;
    for (let ancestor = list; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (["auto", "scroll", "hidden", "clip"].includes(style.overflowY)) {
        const rect = ancestor.getBoundingClientRect();
        top = Math.max(top, rect.top + ancestor.clientTop);
        bottom = Math.min(
          bottom,
          rect.top + ancestor.clientTop + ancestor.clientHeight,
        );
      }
      // A fixed dialog is clipped by the viewport, not the document body.
      if (style.position === "fixed") break;
    }
    return {
      tabs: box(tabs),
      list: box(list),
      panel: box(panel),
      first: box(panel.querySelector("li")),
      scrollTop: list.scrollTop,
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
      outer: list.parentElement.scrollTop,
      clip: { top, bottom },
    };
  });
}

test.describe("member scrolling", () => {
  test("member tabs stay in view while the list scrolls and a pointer tab change starts at the top", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `${url}?administration&editable-access&people-scale&short-panel`,
    );
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const list = dialog.getByRole("region", {
      name: "Member list",
      exact: true,
    });
    await expect(list).toHaveAttribute("data-refreshing", "false");
    await animationsSettled(dialog, { subtree: true });
    await list.hover();
    const before = await memberGeometry(dialog);
    await page.mouse.wheel(0, 100000);
    await expect
      .poll(() =>
        list.evaluate(
          (e) => e.scrollTop >= e.scrollHeight - e.clientHeight - 1,
        ),
      )
      .toBe(true);
    await settledScrollTop(list);
    const scrolled = await memberGeometry(dialog);
    const agents = dialog.getByRole("tab", { name: "Agents · 1", exact: true });
    const bounds = await agents.boundingBox();
    const point = {
      x: bounds.x + bounds.width / 2,
      y: bounds.y + bounds.height / 2,
    };
    const hit = await centerHit(agents);
    let after = null,
      hitAfter = null;
    if (hit) {
      await page.mouse.click(point.x, point.y);
      await expect(agents).toHaveAttribute("aria-selected", "true");
      await settledFrames(page);
      after = await memberGeometry(dialog);
      hitAfter = await agents.evaluate(
        (e, p) => e.contains(document.elementFromPoint(p.x, p.y)),
        point,
      );
    }
    expect(scrolled.tabs).toEqual(before.tabs);
    expect(hit).toBe(true);
    expect(after.tabs).toEqual(before.tabs);
    expect(hitAfter).toBe(true);
    expect(after.scrollTop).toBe(0);
  });

  test.describe("fractional wheel input", () => {
    test.use({ deviceScaleFactor: 1.5 });
    test("small wheel inputs move a scrollable member tab without script writes", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(
        `${url}?administration&editable-access&people-scale&short-panel`,
      );
      await page.evaluate(() =>
        document.documentElement.style.setProperty("--buzz-text-scale", "1.25"),
      );
      await page.getByRole("button", { name: "Access", exact: true }).click();
      const dialog = page.getByRole("dialog", {
        name: "Manage members",
        exact: true,
      });
      const list = dialog.getByRole("region", {
        name: "Member list",
        exact: true,
      });
      await expect(list).toHaveAttribute("data-refreshing", "false");
      for (const name of ["Agents · 1", "People · 62"]) {
        const tab = dialog.getByRole("tab", { name, exact: true });
        const r = await tab.boundingBox();
        await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
        await expect(tab).toHaveAttribute("aria-selected", "true");
      }
      await animationsSettled(dialog, { subtree: true });
      await settledFrames(page);
      await list.evaluate((element) => {
        const native = Object.getOwnPropertyDescriptor(
          Element.prototype,
          "scrollTop",
        );
        window.memberScrollWrites = [];
        Object.defineProperty(element, "scrollTop", {
          configurable: true,
          get() {
            return native.get.call(this);
          },
          set(value) {
            window.memberScrollWrites.push({ value, time: performance.now() });
            native.set.call(this, value);
          },
        });
      });
      const before = await memberGeometry(dialog);
      expect(before.scrollHeight).toBeGreaterThan(before.clientHeight);
      await list.hover();
      let offset = before.scrollTop;
      for (let i = 0; i < 5; i++) {
        await page.mouse.wheel(0, 1);
        await expect
          .poll(() => list.evaluate((element) => element.scrollTop))
          .toBeGreaterThan(offset);
        offset = await settledScrollTop(list);
      }
      await settledScrollTop(list, 1000);
      const after = await memberGeometry(dialog);
      const writes = await page.evaluate(() => window.memberScrollWrites);
      expect(after.scrollTop).toBeGreaterThan(before.scrollTop);
      expect(writes).toEqual([]);
    });
  });

  test("paging a member tab leaves the tabs and outer layout still and reveals the first row", async ({
    page,
  }) => {
    for (const enlarged of [false, true]) {
      await page.setViewportSize(
        enlarged ? { width: 600, height: 460 } : { width: 1440, height: 900 },
      );
      await page.goto(
        `${url}?administration&editable-access&people-scale&short-panel`,
      );
      await page.evaluate(
        (scale) =>
          document.documentElement.style.setProperty(
            "--buzz-text-scale",
            String(scale),
          ),
        enlarged ? 2 : 1,
      );
      await page.getByRole("button", { name: "Access", exact: true }).click();
      const dialog = page.getByRole("dialog", {
        name: "Manage members",
        exact: true,
      });
      const list = dialog.getByRole("region", {
        name: "Member list",
        exact: true,
      });
      await expect(list).toHaveAttribute("data-refreshing", "false");
      await animationsSettled(dialog, { subtree: true });
      const panel = dialog.getByRole("tabpanel", {
        name: "People · 62",
        exact: true,
      });
      const next = panel.getByRole("button", { name: "Next", exact: true });
      await next.click();
      await expect(
        panel.getByText("Page 2 of 2", { exact: true }),
      ).toBeVisible();
      await expect(panel).toBeFocused();
      await settledFrames(page);
      const after = await memberGeometry(dialog);
      // Repeat from page 1 with the scrollable list already at its end.
      await panel
        .getByRole("button", { name: "Previous", exact: true })
        .click();
      await next.scrollIntoViewIfNeeded();
      const before = await memberGeometry(dialog);
      const r = await next.boundingBox();
      await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
      await expect(panel).toBeFocused();
      await expect(
        panel.getByText("Page 2 of 2", { exact: true }),
      ).toBeVisible();
      await settledFrames(page);
      const repeated = await memberGeometry(dialog);
      expect(repeated.tabs).toEqual(before.tabs);
      expect(repeated.outer).toBe(before.outer);
      for (const state of [after, repeated]) {
        expect(state.first.top).toBeGreaterThanOrEqual(state.clip.top);
        expect(state.first.bottom).toBeLessThanOrEqual(state.clip.bottom);
        // A short page stops at the natural end instead of adding empty space.
        const aligned = Math.abs(state.panel.top - state.list.top) <= 1;
        const atEnd =
          Math.abs(state.scrollHeight - state.clientHeight - state.scrollTop) <=
          1;
        expect(aligned || atEnd).toBe(true);
      }
    }
  });

  test("a single matching member keeps nonmember search results in view", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `${url}?administration&editable-access&short-panel&member-search`,
    );
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const list = dialog.getByRole("region", {
      name: "Member list",
      exact: true,
    });
    await expect(list).toHaveAttribute("data-refreshing", "false");
    await dialog.getByRole("searchbox").fill("Morgan");
    await expect(
      dialog.getByRole("tab", { name: "People · 1", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      dialog.getByRole("tabpanel").getByRole("listitem"),
    ).toHaveCount(1);
    await expect(
      list.getByRole("button", { name: /^Add Morgan Visitor \(.*\)$/ }),
    ).toHaveCount(1);
    await animationsSettled(dialog, { subtree: true });
    await settledFrames(page);
    // Measure the short search results at the requested initial list position.
    await list.evaluate((element) => {
      element.scrollTop = 0;
    });
    await settledFrames(page);
    const heading = await list
      .getByRole("heading", { name: "Not in this channel", exact: true })
      .boundingBox();
    const geometry = await memberGeometry(dialog);
    const clipping = {
      top: Math.max(0, geometry.clip.top - heading.y),
      bottom: Math.max(0, heading.y + heading.height - geometry.clip.bottom),
      visibleHeight: Math.max(
        0,
        Math.min(heading.y + heading.height, geometry.clip.bottom) -
          Math.max(heading.y, geometry.clip.top),
      ),
    };
    expect(geometry.scrollTop).toBe(0);
    expect(clipping.top).toBe(0);
    expect(clipping.bottom).toBe(0);
    expect(clipping.visibleHeight).toBe(heading.height);
  });

  test("a pointer tab change keeps the tab under the pointer and Tab reaches General then members", async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 600, height: 460 });
    await page.goto(
      `${url}?administration&editable-access&search-scale&people-scale`,
    );
    await page.evaluate(() =>
      document.documentElement.style.setProperty("--buzz-text-scale", "2"),
    );
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const list = dialog.getByRole("region", {
      name: "Member list",
      exact: true,
    });
    await expect(list).toHaveAttribute("data-refreshing", "false");
    await animationsSettled(dialog, { subtree: true });
    // Tabs are outside the list even when its rows are partly scrolled.
    await list.evaluate((element) => {
      element.scrollTop = 96;
    });
    const agents = dialog.getByRole("tab", { name: /^Agents ·/ });
    expect(await centerHit(agents)).toBe(true);
    const tabs = dialog.getByRole("tablist");
    const top = (await tabs.boundingBox()).y;
    const bounds = await agents.boundingBox();
    const point = {
      x: bounds.x + bounds.width / 2,
      y: bounds.y + bounds.height / 2,
    };
    await page.mouse.click(point.x, point.y);
    await expect(agents).toHaveAttribute("aria-selected", "true");
    expect((await tabs.boundingBox()).y).toBeCloseTo(top, 0);
    expect(
      await agents.evaluate(
        (tab, { x, y }) => tab.contains(document.elementFromPoint(x, y)),
        point,
      ),
    ).toBe(true);
    const first = dialog
      .getByRole("tabpanel")
      .getByRole("button", { name: /^Open profile for / })
      .first();
    await page.keyboard.press(tabKey(browserName));
    await expect(
      dialog.getByRole("combobox", { name: "General access" }),
    ).toBeFocused();
    await page.keyboard.press(tabKey(browserName));
    await expect(first).toBeFocused();
    expect(await centerHit(first, { sameRow: true })).toBe(true);
  });

  test("Shift+Tab after paging reaches General then the selected tab while tabs stay in view", async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `${url}?administration&editable-access&search-scale&people-scale`,
    );
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const people = dialog.getByRole("tab", { name: /^People ·/ });
    const panel = dialog.getByRole("tabpanel", { name: /^People ·/ });
    await panel.getByRole("button", { name: "Next", exact: true }).click();
    await expect(panel.getByText("Page 2 of 2", { exact: true })).toBeVisible();
    await expect(panel).toBeFocused();
    const first = panel
      .getByRole("button", { name: /^Open profile for / })
      .first();
    expect(await centerHit(first)).toBe(true);
    expect(await centerHit(people)).toBe(true);
    await page.keyboard.press(tabKey(browserName, true));
    await expect(
      dialog.getByRole("combobox", { name: "General access" }),
    ).toBeFocused();
    await page.keyboard.press(tabKey(browserName, true));
    await expect(people).toBeFocused();
    expect(await centerHit(people)).toBe(true);
    await dialog
      .getByRole("region", { name: "Member list", exact: true })
      .evaluate((list) => {
        list.scrollTop = list.scrollHeight;
      });
    await expect(people).toBeInViewport();
    await panel.getByRole("button", { name: "Previous", exact: true }).click();
    await expect(panel).toBeFocused();
    expect(await centerHit(first)).toBe(true);
    expect(await centerHit(people)).toBe(true);
  });

  test("backward focus keeps all Solo channel Share buttons clear of sticky headings", async ({
    page,
    browserName,
  }) => {
    await page.goto(
      `${url}?solo&editable-access&search-scale&people-scale&solo-channels`,
    );
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("searchbox").fill("Destination");
    const shares = dialog
      .getByRole("region", { name: "Channels", exact: true })
      .getByRole("button", { name: /^Share #Destination/ });
    await expect(shares).toHaveCount(18);
    const list = dialog.getByRole("region", {
      name: "Member list",
      exact: true,
    });
    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await dialog
      .getByRole("button", { name: "Done", exact: true })
      .evaluate((element) => element.focus({ preventScroll: true }));
    await page.keyboard.press(tabKey(browserName, true));
    await expect(
      dialog.getByRole("button", { name: "Copy link", exact: true }),
    ).toBeFocused();
    for (let index = 17; index >= 0; index--) {
      await page.keyboard.press(tabKey(browserName, true));
      await expect(shares.nth(index)).toBeFocused();
      expect(await centerHit(shares.nth(index))).toBe(true);
    }
  });
  for (const tabbed of [true, false]) {
    test(`paging keeps focused content visible at enlarged size (${tabbed ? "tabs" : "one group"})`, async ({
      page,
    }) => {
      const { errors } = watchPageErrors(page);
      await page.setViewportSize({ width: 600, height: 460 });
      await page.goto(
        `${url}?administration&editable-access&${tabbed ? "search-scale" : "people-scale"}`,
      );
      await page.evaluate(() =>
        document.documentElement.style.setProperty("--buzz-text-scale", "2"),
      );
      await page.getByRole("button", { name: "Access", exact: true }).click();
      const dialog = page.getByRole("dialog", {
        name: "Manage members",
        exact: true,
      });
      await expect(
        dialog.getByRole("combobox", { name: "General access" }),
      ).toBeEnabled();
      const name = tabbed ? "Agents" : "People";
      if (tabbed) await dialog.getByRole("tab", { name: /^Agents ·/ }).click();
      const group = dialog.getByRole(tabbed ? "tabpanel" : "region", {
        name: tabbed ? /^Agents ·/ : "People",
        exact: !tabbed,
      });
      const pages = group.getByRole("navigation", {
        name: `${name} member pages`,
      });
      await pages.getByRole("button", { name: "Next", exact: true }).click();
      const target = tabbed
        ? group
        : group.getByRole("heading", { name: /^People ·/ });
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
      if (!tabbed) {
        expect(errors).toEqual([]);
        return;
      }
      const first = group
        .getByRole("button", { name: /^Open profile for / })
        .first();
      expect(await centerHit(first, { sameRow: true })).toBe(true);
      await pages
        .getByRole("button", { name: "Previous", exact: true })
        .click();
      await expect(group).toBeFocused();
      expect(await centerHit(first, { sameRow: true })).toBe(true);
      expect(errors).toEqual([]);
    });
  }

  test("tab changes preserve General when the tabs are visible", async ({
    page,
  }) => {
    await page.goto(
      `${url}?administration&editable-access&search-scale&people-scale`,
    );
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const list = dialog.getByRole("region", {
      name: "Member list",
      exact: true,
    });
    const general = dialog.getByRole("combobox", { name: "General access" });
    await expect(list).toHaveAttribute("data-refreshing", "false");
    await expect(general).toBeInViewport();
    // The heading must not cover its own control below the member tabs.
    const generalBounds = await general.boundingBox();
    await page.mouse.click(
      generalBounds.x + generalBounds.width / 2,
      generalBounds.y + generalBounds.height / 2,
    );
    await expect(
      page.getByRole("option", { name: "Private", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(general).toBeFocused();
    await dialog.getByRole("tab", { name: /^Agents ·/ }).click();
    await expect(general).toBeInViewport();
  });

  test("the first row of each member tab is fully visible at the top", async ({
    page,
  }) => {
    await page.goto(`${url}?administration&short-panel&late-archives`);
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const list = dialog.getByRole("region", {
      name: "Member list",
      exact: true,
    });
    await page.evaluate(() => window.focusFixture.releaseArchives());
    await expect(
      dialog.getByRole("tab", { name: "Archived · 1", exact: true }),
    ).toBeVisible();
    await expect(list).toHaveAttribute("data-refreshing", "false");
    await expect(list.locator(":scope > :first-child")).toHaveAttribute(
      "role",
      "tabpanel",
    );
    await animationsSettled(dialog, { subtree: true });

    for (const name of ["People · 1", "Agents · 1", "Archived · 1"]) {
      const tab = dialog.getByRole("tab", { name, exact: true });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expect(
        list
          .getByRole("tabpanel", { name, exact: true })
          .getByRole("listitem")
          .first(),
      ).toBeVisible();
      await settledFrames(page);
      const { scrollTop, first, clip } = await memberGeometry(dialog);
      expect(scrollTop).toBe(0);
      expect(
        first.top,
        `${name} first row is not cut off at the top`,
      ).toBeGreaterThanOrEqual(clip.top);
      expect(
        first.bottom,
        `${name} first row is not cut off at the bottom`,
      ).toBeLessThanOrEqual(clip.bottom);
    }
  });

  test("other-agent heading disclosure stays clickable after scrolling past the member tabs", async ({
    page,
  }) => {
    const { errors } = watchPageErrors(page);
    await page.setViewportSize({ width: 600, height: 600 });
    await page.goto(`${url}?administration&search-scale&invitation-focus`);
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    await dialog.getByRole("searchbox").fill("Helper");
    const list = dialog.getByRole("region", {
      name: "Member list",
      exact: true,
    });
    await expect(list).toHaveAttribute("data-refreshing", "false");
    const others = dialog.getByRole("region", {
      name: "Your other agents",
      exact: true,
    });
    await others
      .getByRole("button", { name: "Show more", exact: true })
      .click();
    await others
      .getByRole("button", { name: "Show more", exact: true })
      .click();
    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const about = others.getByRole("button", {
      name: "About your other agents",
      exact: true,
    });
    // Click where the scrolled heading actually paints. Locator.click would
    // first scroll a covered sticky heading out of its pinned position.
    const bounds = await about.boundingBox();
    await page.mouse.click(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    await expect(
      page.getByText("Your agents from other devices or earlier setups.", {
        exact: true,
      }),
    ).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("member search stays visible while a short viewport roster scrolls", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 600, height: 460 });
    await page.goto(`${url}?administration&people-scale`);
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const list = dialog.getByRole("region", {
      name: "Member list",
      exact: true,
    });
    await expect(list).toHaveAttribute("data-refreshing", "false");
    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const search = dialog.getByRole("searchbox");
    await expect(search).toBeInViewport({ ratio: 1 });
    await search.fill("Member");
    await expect(search).toHaveValue("Member");
  });
});
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.copiedNpubs = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value) => window.copiedNpubs.push(value),
      },
    });
  });
});

// A real mounted member dialog and shared session, but no relay or external write.
test("identity menus preserve modal focus and addition returns focus only to its owner", async ({
  page,
}) => {
  const { errors } = watchPageErrors(page);
  for (const moved of [false, true]) {
    await page.goto(url);
    await page.getByRole("button", { name: "Access" }).click();
    const dialog = page.getByRole("dialog", { name: "Manage members" });
    const search = dialog.getByRole("searchbox");
    await search.fill("Morgan");
    const add = dialog.getByRole("button", { name: /Add Morgan/ });
    await expect(add).toBeEnabled();
    const identity = dialog.getByRole("button", {
      name: /Open profile for Morgan/,
    });
    if (!moved) {
      await animationsSettled(dialog, { subtree: true });
      await expect(add).not.toBeFocused();
      const before = await add.boundingBox();
      await identity.hover({ position: { x: 20, y: 20 } });
      const actions = dialog.getByRole("button", {
        name: "Actions for Morgan",
        exact: true,
      });
      await expect(actions).toHaveCount(0);
      expect(await add.boundingBox()).toEqual(before);
      await identity.click({ button: "right" });
      const menu = page.getByRole("menu", {
        name: "Actions for Morgan",
        exact: true,
      });
      await expect(menu.getByRole("menuitem")).toHaveText(["View profile"]);
      await opened(menu);
      await page.keyboard.press("Escape");
      await expect(identity).toBeFocused();
      await expect(dialog).toBeVisible();
      await expect(add).toBeEnabled();
      await page.mouse.move(0, 0);
      await search.focus();
      await page.keyboard.press("Tab");
      await expect(
        dialog.getByRole("button", { name: "Clear search people and agents" }),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      // This fixture deliberately lacks verified role metadata. Error recovery
      // follows the search controls before the collection's identity rows.
      await expect(
        dialog.getByRole("button", { name: "Retry member data" }),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(identity).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(add).toBeFocused();
      await page.keyboard.press("Shift+F10");
      await opened(menu);
      await expect(menu).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(
        menu.getByRole("menuitem", { name: "View profile", exact: true }),
      ).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(add).toBeFocused();
      await expect(
        page.getByRole("dialog", { name: "Morgan identity", exact: true }),
      ).toHaveCount(0);
    }
    await add.focus();
    await page.keyboard.press("Enter");
    await page.evaluate(() => window.focusFixture.published);
    await expect(add).toHaveAttribute("aria-disabled", "true");
    await expect(add).toBeFocused();
    if (moved) await dialog.getByRole("button", { name: "Close" }).focus();
    await page.evaluate(() => window.focusFixture.confirm());
    await expect(dialog.getByText("Morgan is in the channel.")).toBeVisible();
    await expect(
      moved ? dialog.getByRole("button", { name: "Close" }) : search,
    ).toBeFocused();
  }
  expect(errors).toEqual([]);
});

// Browser-only: retiring the idle section removes another pending Add button
// from the native dialog focus trap. Each publish has its own explicit gate.
test("overlapping idle additions restore focus when the suggestion list retires", async ({
  page,
}) => {
  const { errors } = watchPageErrors(page);
  for (const moved of [false, true]) {
    for (const rejected of [false, true]) {
      await page.goto(`${url}?idle-overlap`);
      await page.getByRole("button", { name: "Access" }).click();
      const dialog = page.getByRole("dialog", { name: "Manage members" });
      const search = dialog.getByRole("searchbox");
      const data = dialog.getByRole("region", { name: "Member list" });
      await expect(data).toHaveAttribute("data-refreshing", "false");
      const invitations = dialog.getByRole("region", {
        name: "Not in this channel",
        exact: true,
      });
      for (const index of [1, 2]) {
        const add = invitations.getByRole("button", {
          name: new RegExp(`^Add Agent ${index} `),
        });
        await add.focus();
        await page.keyboard.press("Enter");
        await expect
          .poll(() => page.evaluate(() => window.focusFixture.additions.length))
          .toBe(index);
        await expect(add).toBeFocused();
        await expect(add).toHaveAttribute("aria-disabled", "true");
      }
      const close = dialog.getByRole("button", { name: "Close", exact: true });
      if (moved) await close.focus();
      await page.evaluate(() => window.focusFixture.settleAddition(0));
      await expect(
        dialog.getByText("Agent 1 is in the channel.", { exact: true }),
      ).toBeVisible();
      await expect(invitations).toHaveCount(0);
      await expect(moved ? close : search).toBeFocused();
      await page.evaluate(
        (failure) => window.focusFixture.settleAddition(1, failure),
        rejected,
      );
      if (rejected) {
        const recovery = dialog.getByRole("alert").filter({
          hasText: "Agent 2: Addition rejected",
        });
        await expect(recovery).toBeVisible();
        await expect(
          recovery.getByRole("button", { name: "Retry adding Agent 2" }),
        ).toBeEnabled();
      } else {
        await expect(
          dialog.getByText("Agent 2 is in the channel.", { exact: true }),
        ).toBeVisible();
      }
      await expect(moved ? close : search).toBeFocused();
      await expect(invitations).toHaveCount(0);
    }
  }
  expect(errors).toEqual([]);
});

// Real hit testing cannot be checked in jsdom. Hover the identity, then
// move straight to the visible Add label without locator retries.
test("multiword candidate Add actions stay clickable", async ({ page }) => {
  const { errors } = watchPageErrors(page);
  for (const width of [390, 1280]) {
    for (const index of [1, 3]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${url}?multiple`);
      await page.getByRole("button", { name: "Access", exact: true }).click();
      const dialog = page.getByRole("dialog", {
        name: "Manage members",
        exact: true,
      });
      await dialog.getByRole("searchbox").fill("Morgan");
      await expect(
        dialog.getByRole("button", { name: /Add Morgan Field Tester/ }),
      ).toHaveCount(3);
      const name = `Morgan Field Tester ${index}`;
      const add = dialog.getByRole("button", {
        name: new RegExp(`Add ${name} `),
      });
      await expect(add).toBeEnabled();
      await animationsSettled(dialog, { subtree: true });
      const identity = dialog.getByRole("button", {
        name: new RegExp(`Open profile for ${name} `),
      });
      await identity.hover({ position: { x: 20, y: 20 } });
      const nameBounds = await identity.boundingBox();
      const addBounds = await add.boundingBox();
      expect(nameBounds.x + nameBounds.width).toBeLessThanOrEqual(addBounds.x);
      expect(
        await dialog.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true);
      const bounds = await add.getByText("Add", { exact: true }).boundingBox();
      const point = {
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
      };
      await page.mouse.move(point.x, point.y, { steps: 8 });
      expect(
        await add.evaluate(
          (element, { x, y }) =>
            element.contains(document.elementFromPoint(x, y)),
          point,
        ),
      ).toBe(true);
      await page.mouse.click(point.x, point.y);
      await expect
        .poll(() => page.evaluate(() => window.focusFixture.additions.length))
        .toBe(1);
      await page.evaluate(() => window.focusFixture.confirm());
      await expect(
        dialog.getByText(`${name} is in the channel.`, { exact: true }),
      ).toBeVisible();
    }
  }
  expect(errors).toEqual([]);
});

// Browser-only: scrolling moves real rows under a still pointer, and the wheel
// is hit tested through the top layer.
async function opened(popup) {
  await expect(popup).toHaveAttribute("data-open", "");
  await expect(popup).not.toHaveAttribute("data-starting-style");
  await expect
    .poll(() => popup.evaluate((element) => element.getAnimations().length))
    .toBe(0);
}

test("member identity geometry stays put on hover and focus", async ({
  page,
}) => {
  await page.goto(url);
  await page.getByRole("button", { name: "Access" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage members" });
  // Baselines read during the entrance translate capture its easing tail.
  await opened(dialog);
  const search = dialog.getByRole("searchbox");
  const memberRow = dialog.getByRole("listitem").first();
  // Identities center beside the avatar and stay put on hover and focus.
  // Browser layout/focus, not jsdom, owns these geometry assertions.
  const memberName = memberRow.getByText("Carl (you)", { exact: true });
  const memberAvatar = memberRow.locator("[data-avatar-shape]");
  await search.hover();
  const nameBoundsBeforeReveal = await memberName.boundingBox();
  const rowBoundsBeforeReveal = await memberRow.boundingBox();
  const avatarBoundsBeforeReveal = await memberAvatar.boundingBox();
  expect(
    nameBoundsBeforeReveal.y + nameBoundsBeforeReveal.height / 2,
  ).toBeCloseTo(
    avatarBoundsBeforeReveal.y + avatarBoundsBeforeReveal.height / 2,
    0,
  );
  await memberRow.hover();
  expect(await memberName.boundingBox()).toEqual(nameBoundsBeforeReveal);
  expect(await memberRow.boundingBox()).toEqual(rowBoundsBeforeReveal);
  expect(await memberAvatar.boundingBox()).toEqual(avatarBoundsBeforeReveal);
  await memberRow
    .getByRole("button", { name: /Open profile for Carl/ })
    .focus();
  expect(await memberName.boundingBox()).toEqual(nameBoundsBeforeReveal);
  expect(await memberRow.boundingBox()).toEqual(rowBoundsBeforeReveal);
  await search.fill("Morgan");
  const add = dialog.getByRole("button", { name: /Add Morgan/ });
  await expect(add).toBeEnabled();
  const members = dialog.getByRole("region", { name: "People", exact: true });
  const others = dialog.getByRole("region", {
    name: "Not in this channel",
    exact: true,
  });
  const list = dialog.getByRole("region", {
    name: "Member list",
    exact: true,
  });
  await expect(members).toHaveCount(0);
  // With no roster matches, search results start at the top without an orphan divider.
  expect((await others.boundingBox()).y).toBeCloseTo(
    (await list.boundingBox()).y,
    0,
  );
  // Browser-only: an unbadged identity centers beside its avatar and does
  // not shift the avatar, row or Add action on hover or focus.
  const row = add.locator("../..");
  const name = row.getByText("Morgan", { exact: true });
  await search.hover();
  const rowBounds = await row.boundingBox();
  const avatar = row.locator("[data-avatar-shape]");
  const avatarBounds = await avatar.boundingBox();
  const nameBounds = await name.boundingBox();
  const center = (bounds) => bounds.y + bounds.height / 2;
  expect(center(nameBounds)).toBeCloseTo(center(avatarBounds), 0);
  const addBounds = await add.boundingBox();
  await add.hover();
  await expect(name).toBeVisible();
  expect(await name.boundingBox()).toEqual(nameBounds);
  expect(await add.boundingBox()).toEqual(addBounds);
  expect(await row.boundingBox()).toEqual(rowBounds);
  expect(await avatar.boundingBox()).toEqual(avatarBounds);
});

test.describe("touch identity actions", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("opens profiles from the member menu without hover", async ({
    page,
  }) => {
    await page.goto(url);
    await page.getByRole("button", { name: "Access", exact: true }).tap();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const actions = dialog.getByRole("button", {
      name: "Actions for Carl",
      exact: true,
    });
    await expect(actions).toBeVisible();
    await actions.tap();
    const menu = page.getByRole("menu", { name: "Actions for Carl" });
    await expect(menu.getByRole("menuitem")).toHaveText(["View profile"]);
    await menu
      .getByRole("menuitem", { name: "View profile", exact: true })
      .tap();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => window.focusFixture.additions)).toEqual(
      [],
    );
  });
});

// Browser-only proof: fixed scrollport/search geometry across the
// loading-to-content swap; completion-order matrices live in Vitest.
test("initial member spinner preserves list geometry", async ({ page }) => {
  const { errors } = watchPageErrors(page);
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`${url}?loading`);
  await page.getByRole("button", { name: "Access" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage members" });
  const list = dialog.getByRole("region", { name: "Member list" });
  const status = list.getByRole("status", { name: "Loading members" });
  const search = dialog.getByRole("searchbox");
  try {
    await expect
      .poll(() => page.evaluate(() => window.focusFixture.namesRequested()))
      .toBe(true);
    await expect(status).toBeVisible();
    await expect(
      list.getByRole("button", { name: /^Open profile for/ }),
    ).toHaveCount(0);
    // Only wait for finite dialog entrance animations, never the loading spin.
    await animationsSettled(dialog, { subtree: true });
    const before = {
      list: await list.boundingBox(),
      search: await search.boundingBox(),
    };
    const spinner = status.locator("svg");
    const circle = await spinner.boundingBox();
    expect(
      Math.abs(
        circle.x + circle.width / 2 - before.list.x - before.list.width / 2,
      ),
    ).toBeLessThan(2);
    await expect(
      dialog.getByRole("button", { name: "Refresh member data" }),
    ).toHaveCount(0);
    await page.evaluate(() => window.focusFixture.releaseNames());
    await expect(status).toHaveCount(0);
    await expect(list.getByText("Carl (you)")).toBeVisible();
    expect(await list.boundingBox()).toEqual(before.list);
    expect(await search.boundingBox()).toEqual(before.search);
    await expect(search).toBeFocused();
    expect(errors).toEqual([]);
  } finally {
    await page.evaluate(() => window.focusFixture.releaseNames());
  }
});

// Real pointer sequencing is essential: outside pointerdown used to close the
// manually-opened menu before the ellipsis click immediately reopened it.
test("member menus toggle and dismiss through shared owners", async ({
  page,
}) => {
  const { errors } = watchPageErrors(page);
  await page.goto(url);
  const trigger = page.getByRole("button", { name: "Access" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Manage members" });
  const actions = dialog.getByRole("button", { name: "Actions for Carl" });
  const menu = page.getByRole("menu", { name: "Actions for Carl" });
  await expect(actions).toBeAttached();
  await dialog.getByRole("button", { name: /Open profile for Carl/ }).hover();
  await actions.click();
  await expect(menu).toBeVisible();
  await actions.click();
  await expect(menu).toHaveCount(0);
  await expect(actions).toBeFocused();
  await actions.click();
  await expect(menu).toBeVisible();
  await dialog.getByRole("searchbox").click();
  await expect(menu).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("searchbox").click();
  await expect(dialog.getByRole("searchbox")).toBeFocused();
  await dialog
    .getByRole("button", { name: /Open profile for Carl/ })
    .click({ button: "right" });
  await expect(menu).toBeVisible();
  await expect(menu).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(dialog).toBeVisible();
  const profile = dialog.getByRole("button", { name: /Open profile for Carl/ });
  await expect(profile).toBeFocused();
  for (const key of ["Shift+F10", "ContextMenu"]) {
    await page.keyboard.press(key);
    await expect(menu).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(profile).toBeFocused();
  }
  await actions.focus();
  await page.keyboard.press("Enter");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(actions).toBeFocused();
  await page.mouse.click(8, 8);
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.focusFixture.additions)).toEqual([]);
  expect(errors).toEqual([]);
});

// Native scroll events, portaled focus and final-focus scroll restoration require
// a browser; jsdom cannot establish the row geometry or preserved scroll offset.
test("scrolling members dismisses button and context menus without jumping back", async ({
  page,
}) => {
  const { errors } = watchPageErrors(page);
  await page.goto(`${url}?scroll`);
  await page
    .getByRole("button", { name: "Access", includeHidden: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Manage members",
    includeHidden: true,
  });
  const list = dialog.getByRole("region", {
    name: "Member list",
    includeHidden: true,
  });
  const actions = dialog.getByRole("button", { name: "Actions for Carl" });
  const profile = dialog.getByRole("button", { name: /Open profile for Carl/ });
  const menu = page.getByRole("menu", { name: "Actions for Carl" });
  await expect(list.getByRole("listitem", { includeHidden: true })).toHaveCount(
    17,
  );
  for (const mode of ["button", "context", "keyboard"]) {
    await list.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect
      .poll(() => list.evaluate((element) => element.scrollTop))
      .toBe(0);
    await profile.hover();
    if (mode === "button") await actions.click();
    else if (mode === "context") await profile.click({ button: "right" });
    else {
      await profile.focus();
      await page.keyboard.press("Shift+F10");
    }
    await opened(menu);
    // A scroll inside the portaled menu is not a scroll of the member list.
    await menu.dispatchEvent("scroll");
    await expect(menu).toHaveAttribute("data-open", "");
    await list.evaluate(
      (element) =>
        new Promise((resolve) => {
          element.addEventListener("scroll", resolve, { once: true });
          element.scrollTop = 160;
        }),
    );
    await expect(menu).toHaveCount(0);
    await expect(dialog).toBeVisible();
    expect(await list.evaluate((element) => element.scrollTop)).toBe(160);
  }
  expect(await page.evaluate(() => window.focusFixture.additions)).toEqual([]);
  expect(errors).toEqual([]);
});

test("portaled menu focus keeps the identity centered", async ({ page }) => {
  const { errors } = watchPageErrors(page);
  await page.goto(url);
  await page
    .getByRole("button", { name: "Access", includeHidden: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Manage members",
    includeHidden: true,
  });
  const row = dialog.getByRole("listitem", { includeHidden: true }).first();
  const profile = row.getByRole("button", { name: /Open profile for Carl/ });
  const actions = row.getByRole("button", { name: "Actions for Carl" });
  const search = dialog.getByRole("searchbox", { includeHidden: true });
  const menu = page.getByRole("menu", { name: "Actions for Carl" });
  await expect(profile).toBeVisible();
  for (const mode of ["button", "context", "keyboard"]) {
    await profile.hover();
    if (mode === "button") await actions.click();
    else if (mode === "context") await profile.click({ button: "right" });
    else {
      await profile.focus();
      await page.keyboard.press("Shift+F10");
    }
    await opened(menu);
    await menu.getByRole("menuitem").first().focus();
    await search.hover();
    const nameBounds = await row
      .getByText("Carl (you)", { exact: true })
      .boundingBox();
    const avatarBounds = await row.locator("[data-avatar-shape]").boundingBox();
    expect(nameBounds.y + nameBounds.height / 2).toBeCloseTo(
      avatarBounds.y + avatarBounds.height / 2,
      0,
    );
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await search.focus();
    await profile.focus();
    await search.focus();
  }
  expect(errors).toEqual([]);
});

// Explicit 60-agent workload: owner verification is real CPU work that does not
// appear in small, unsigned profile fixtures. Count observation and row work too.
// This does not measure live relay latency.
test("member search reuses unchanged rows and owner observations", async ({
  page,
}, testInfo) => {
  const { errors } = watchPageErrors(page);
  await page.goto(`${url}?search-scale`);
  await page.evaluate(() => {
    window.ownerChecks = 0;
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest = (algorithm, data) => {
      if (new TextDecoder().decode(data).startsWith("nostr:agent-auth:"))
        window.ownerChecks++;
      return digest(algorithm, data);
    };
  });
  await page.getByRole("button", { name: "Access" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage members" });
  const search = dialog.getByRole("searchbox");
  const data = dialog.getByRole("region", { name: "Member list" });
  await dialog.getByRole("tab", { name: "Agents · 60" }).click();
  await expect(
    dialog.getByRole("button", { name: /open owner profile/ }),
  ).toHaveCount(50);
  await expect(data).toHaveAttribute("data-refreshing", "false");
  await expect(
    dialog
      .getByRole("navigation", { name: "Agents member pages" })
      .getByText("1 of 2"),
  ).toBeVisible();
  const before = await page.evaluate(() => window.ownerChecks);
  const workBefore = await page.evaluate(() => ({
    ...window.focusFixture.searchWork,
  }));
  // Same roster and labels: a query-only update must not rerender avatar/menu trees.
  await search.fill("Agent");
  await expect(data).toHaveAttribute("data-refreshing", "false");
  await expect(
    dialog.getByRole("button", { name: /open owner profile/ }),
  ).toHaveCount(50);
  expect(await page.evaluate(() => window.focusFixture.searchWork.images)).toBe(
    workBefore.images,
  );
  await search.fill("");
  await expect(data).toHaveAttribute("data-refreshing", "false");
  await expect(
    dialog.getByRole("button", { name: /open owner profile/ }),
  ).toHaveCount(50);
  await page.evaluate(() => {
    window.searchFrames = [];
    window.searchSample = true;
    let previous = performance.now();
    const frame = (now) => {
      window.searchFrames.push(now - previous);
      previous = now;
      if (window.searchSample) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  for (const query of ["Agent", "Agent 1", "Agent", "Agent 2", ""]) {
    await search.fill(query);
    await expect(data).toHaveAttribute("data-refreshing", "false");
    await expect(
      dialog.getByRole("button", { name: /open owner profile/ }),
    ).toHaveCount(query === "Agent 1" || query === "Agent 2" ? 11 : 50);
  }
  const sample = await page.evaluate(() => {
    window.searchSample = false;
    return {
      searchWork: window.focusFixture.searchWork,
      ownerChecks: window.ownerChecks,
      maxFrame: Math.max(...window.searchFrames),
      longFrames: window.searchFrames.filter((ms) => ms > 50).length,
    };
  });
  await testInfo.attach("search-work.json", {
    body: JSON.stringify({ before, ...sample }),
    contentType: "application/json",
  });
  console.log("MEMBER_SEARCH_WORK", testInfo.project.name, {
    before,
    ...sample,
  });
  expect(sample.ownerChecks).toBe(before);
  expect(sample.searchWork.observations).toBe(workBefore.observations);
  expect(errors).toEqual([]);
});

// The live React profile mounted 240 invitation rows on the first letter. This
// workload must keep render/effect work bounded, not only repeated verification.
test("large known-agent searches mount only the first invitation page", async ({
  page,
}, testInfo) => {
  const { errors } = watchPageErrors(page);
  await page.goto(`${url}?invitation-scale`);
  await page.getByRole("button", { name: "Access" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage members" });
  const search = dialog.getByRole("searchbox");
  const data = dialog.getByRole("region", { name: "Member list" });
  await expect(data).toHaveAttribute("data-refreshing", "false");
  await page.evaluate(() => {
    window.searchFrames = [];
    window.searchSample = true;
    let previous = performance.now();
    const frame = (now) => {
      window.searchFrames.push(now - previous);
      previous = now;
      if (window.searchSample) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  const counts = [];
  for (const query of ["h", "he", "hel", "hell", "hello", ""]) {
    await search.fill(query);
    await expect(data).toHaveAttribute("data-refreshing", "false");
    counts.push(await dialog.getByRole("button", { name: /^Add / }).count());
  }
  const sample = await page.evaluate(() => {
    window.searchSample = false;
    return {
      maxFrame: Math.max(...window.searchFrames),
      longFrames: window.searchFrames.filter((ms) => ms > 50).length,
    };
  });
  console.log("MEMBER_INVITATION_WORK", testInfo.project.name, {
    counts,
    ...sample,
  });
  await testInfo.attach("invitation-work.json", {
    body: JSON.stringify({ counts, ...sample }),
    contentType: "application/json",
  });
  expect(counts.slice(0, 3)).toEqual([4, 4, 4]);
  // A random npub may contain "hell"; it cannot contain "hello" (no o in bech32).
  expect(counts[3]).toBeLessThanOrEqual(4);
  expect(counts.slice(4)).toEqual([0, 0]);
  await search.fill("helper");
  await expect(data).toHaveAttribute("data-refreshing", "false");
  const more = dialog
    .getByRole("region", { name: "Your other agents", exact: true })
    .getByRole("button", { name: "Show more", exact: true });
  for (let count = 8; count <= 240; count += 4) {
    await more.click();
    await expect(
      dialog.getByRole("button", { name: /^Add Helper/ }),
    ).toHaveCount(count);
  }
  await expect(more).toHaveCount(0);
  expect(await page.evaluate(() => window.focusFixture.additions)).toEqual([]);
  expect(errors).toEqual([]);
});

// Browser-only: removing a focused button interacts with the native dialog focus
// trap differently in Chromium and WebKit; jsdom cannot establish the handoff.
test("final invitation expansion continues keyboard focus at the first new row", async ({
  page,
}) => {
  const { errors } = watchPageErrors(page);
  for (const activation of ["Enter", "Space", "pointer"]) {
    await page.goto(`${url}?invitation-focus`);
    await page.getByRole("button", { name: "Access" }).click();
    const dialog = page.getByRole("dialog", { name: "Manage members" });
    await dialog.getByRole("searchbox").fill("Helper");
    // Late search results can move Show more between pointer down and up.
    await expect(
      dialog.getByRole("region", { name: "Member list" }),
    ).toHaveAttribute("data-refreshing", "false");
    const group = dialog.getByRole("region", {
      name: "Your other agents",
      exact: true,
    });
    const more = group.getByRole("button", { name: "Show more", exact: true });
    await expect(
      group.getByRole("button", { name: /^Add Helper/ }),
    ).toHaveCount(4);
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(
      group.getByRole("button", { name: /^Add Helper/ }),
    ).toHaveCount(8);
    await expect(more).toBeFocused();
    if (activation === "pointer") await more.click();
    else await page.keyboard.press(activation);
    await expect(
      group.getByRole("button", { name: /^Add Helper/ }),
    ).toHaveCount(10);
    await expect(more).toHaveCount(0);
    const firstNew = group.getByRole("button", {
      name: /^Open profile for Helper 009/,
    });
    if (activation === "pointer") await expect(firstNew).not.toBeFocused();
    else {
      await expect(firstNew).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(
        group.getByRole("button", { name: /^Add Helper 009/ }),
      ).toBeFocused();
    }
  }
  expect(await page.evaluate(() => window.focusFixture.additions)).toEqual([]);
  expect(errors).toEqual([]);
});

// Native roving tab focus and modal tab order need a real browser.
test("member tabs support arrow keys, activation and paging focus", async ({
  page,
}) => {
  await page.goto(`${url}?administration&search-scale&editable-access`);
  await page.getByRole("button", { name: "Access", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Manage members",
    exact: true,
  });
  const list = dialog.getByRole("region", { name: "Member list" });
  await expect(list).toHaveAttribute("data-refreshing", "false");
  const search = dialog.getByRole("searchbox");
  const filter = dialog.getByRole("button", { name: "Filter members: All" });
  const people = dialog.getByRole("tab", { name: "People · 2" });
  const agents = dialog.getByRole("tab", { name: "Agents · 60" });
  await search.focus();
  await page.keyboard.press("Tab");
  await expect(filter).toBeFocused();
  await page.keyboard.press("Tab");
  const general = dialog.getByRole("combobox", {
    name: "General access",
    exact: true,
  });
  await expect(general).toBeEnabled();
  await expect(people).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(agents).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(agents).toHaveAttribute("aria-selected", "true");
  const panel = dialog.getByRole("tabpanel", { name: "Agents · 60" });
  await expect(agents).toHaveAttribute(
    "aria-controls",
    await panel.getAttribute("id"),
  );
  await page.keyboard.press("Tab");
  await expect(general).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    panel.getByRole("button", { name: /^Open profile for / }).first(),
  ).toBeFocused();
  const pages = panel.getByRole("navigation", { name: "Agents member pages" });
  await pages.getByRole("button", { name: "Next", exact: true }).click();
  await expect(panel).toBeFocused();
  await expect(pages.getByText("2 of 2")).toBeVisible();
  await people.click();
  await agents.click();
  await expect(pages.getByText("2 of 2")).toBeVisible();
  await agents.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(people).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(people).toHaveAttribute("aria-selected", "true");
});

// A late archive snapshot unmounts a focused row in the native focus trap.
test("late archives return focus to the selected member tab", async ({
  page,
}) => {
  await page.goto(`${url}?administration&late-archives`);
  await page.getByRole("button", { name: "Access", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Manage members",
    exact: true,
  });
  const actions = dialog.getByRole("button", {
    name: "Actions for Morgan",
    exact: true,
  });
  await actions.focus();
  await page.evaluate(() => window.focusFixture.releaseArchives());
  await expect(dialog.getByRole("tab", { name: "Archived · 1" })).toBeVisible();
  await expect(actions).toHaveCount(0);
  await expect(dialog.getByRole("tab", { name: "People · 1" })).toBeFocused();
});

// Browser-only: shared Menu/modal focus, attached search geometry and native
// full-height row action hit testing cannot be established by jsdom.
test("member access filter sits inside search and preserves modal focus", async ({
  page,
}) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 832 });
    await page.goto(`${url}?administration&search-scale`);
    await page.getByRole("button", { name: "Access" }).click();
    const dialog = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const list = dialog.getByRole("region", { name: "Member list" });
    await expect(list).toHaveAttribute("data-refreshing", "false");
    await dialog.getByRole("tab", { name: "Agents · 60" }).click();
    const search = dialog.getByRole("searchbox");
    const filter = dialog.getByRole("button", {
      name: /^Filter members:/,
    });
    await expect(filter).toBeVisible();
    expect(
      await filter.evaluate((node) =>
        node
          .closest(".buzz-input-group")
          .contains(document.querySelector('input[type="search"]')),
      ),
    ).toBe(true);
    const searchBounds = await search.boundingBox();
    const filterBounds = await filter.boundingBox();
    expect(filterBounds.x).toBeGreaterThan(searchBounds.x + searchBounds.width);
    expect(filterBounds.x + filterBounds.width).toBeLessThan(width);
    await filter.focus();
    await page.keyboard.press("ArrowDown");
    const all = page.getByRole("menuitemradio", { name: "Any access · 62" });
    await expect(all).toBeVisible();
    const popup = page.locator(".buzz-menu-popup");
    await animationsSettled(popup);
    const popupBounds = await popup.boundingBox();
    expect(popupBounds.x + popupBounds.width).toBeCloseTo(
      filterBounds.x + filterBounds.width,
      0,
    );
    // Reopening after every choice must retain both width and right edge,
    // including each access option and its selection mark.
    for (const name of ["Owner · 1", "Any access · 62", "Participating · 61"]) {
      await page.getByRole("menuitemradio", { name, exact: true }).click();
      await expect(popup).toHaveCount(0);
      await filter.click();
      await expect(popup).toBeVisible();
      await animationsSettled(popup);
      const bounds = await popup.boundingBox();
      expect(bounds.width).toBe(popupBounds.width);
      expect(bounds.x + bounds.width).toBeCloseTo(
        filterBounds.x + filterBounds.width,
        0,
      );
    }
    await page
      .getByRole("menuitemradio", { name: "Participating · 61" })
      .click();
    await expect(filter).toBeFocused();
    await expect(filter).toHaveAccessibleName("Filter members: Participating");
    await expect(
      dialog.getByRole("tab", { name: "Agents · 60" }),
    ).toHaveAttribute("aria-selected", "true");
    await search.fill("Agent 12");
    await expect(dialog.getByRole("listitem")).toHaveCount(1);
    await expect(filter).toHaveCount(0);
    // Filter and Clear occupy the same trailing slot without shifting the input.
    expect((await search.boundingBox()).width).toBeCloseTo(
      searchBounds.width,
      0,
    );
    await expect(search).toBeFocused();
    await search.fill("");
    await expect(filter).toBeVisible();
    await expect(filter).toHaveAccessibleName("Filter members: All");
    await expect(dialog.getByRole("listitem")).toHaveCount(50);
    await filter.click();
    await expect(all).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(filter).toBeFocused();

    // Hit the top edge, outside the former centered circular target.
    const row = dialog.getByRole("listitem").filter({ hasText: "Agent 12" });
    const action = row.getByRole("button", { name: "Actions for Agent 12" });
    await row.hover();
    const rowBounds = await row.boundingBox();
    const actionBounds = await action.boundingBox();
    expect(actionBounds.height).toBe(rowBounds.height);
    expect(actionBounds.y).toBe(rowBounds.y);
    expect(actionBounds.x + actionBounds.width).toBe(
      rowBounds.x + rowBounds.width,
    );
    await action.click({ position: { x: actionBounds.width / 2, y: 2 } });
    await expect(
      page.getByRole("menu", { name: "Actions for Agent 12" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(action).toBeFocused();
  }
});

// The same live dialog node must retain its focus trap while visual steps exit;
// jsdom cannot prove crossfade hit testing, geometry or error placement.
for (const rejected of [false, true]) {
  test(`member confirmation replaces one modal and reports only errors (rejected: ${rejected})`, async ({
    page,
  }) => {
    const { errors } = watchPageErrors(page);
    await page.goto(
      `${url}?administration${rejected ? "&reject-removal" : ""}`,
    );
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const members = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const popupId = await members.getAttribute("id");
    const search = members.getByRole("searchbox");
    await search.fill("Morgan");
    const choose = async () => {
      await expect(members.locator(".buzz-dialog-step")).toHaveCount(1);
      await members
        .getByRole("button", { name: /Open profile for Morgan/ })
        .hover();
      await members
        .getByRole("button", { name: "Actions for Morgan", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "Remove from channel", exact: true })
        .click();
      const confirmation = page.getByRole("dialog", {
        name: "Remove member from channel",
        exact: true,
      });
      await expect(confirmation).toHaveAttribute("id", popupId);
      await expect(
        page.locator('[role="dialog"][aria-modal="true"]'),
      ).toHaveCount(1);
      await expect(page.locator(".buzz-dialog-backdrop")).toHaveCount(1);
      await expect(confirmation.getByRole("searchbox")).toHaveCount(0);
      await expect(
        confirmation.getByRole("button", { name: "Cancel", exact: true }),
      ).toBeFocused();
      // Exit completes without leaving invisible hit targets over the new step.
      await expect(confirmation.locator(".buzz-dialog-step")).toHaveCount(1);
      return confirmation;
    };
    // Dismissal and confirmation layout are independent of the relay outcome.
    if (!rejected) {
      for (const dismiss of [
        "Cancel",
        "Back to members",
        "Escape",
        "outside",
      ]) {
        const confirmation = await choose();
        if (dismiss === "Escape") await page.keyboard.press("Escape");
        else if (dismiss === "outside") await page.mouse.click(4, 4);
        else
          await confirmation
            .getByRole("button", { name: dismiss, exact: true })
            .click();
        await expect(search).toHaveValue("Morgan");
        await expect(
          members.getByRole("button", {
            name: "Actions for Morgan",
            exact: true,
          }),
        ).toBeFocused();
        await expect(members).toHaveAttribute("id", popupId);
      }
    }
    const confirmation = await choose();
    if (!rejected) {
      for (const width of [390, 800, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(confirmation).toBeInViewport({ ratio: 1 });
        // WebKit rounds an inner scrollport's IntersectionObserver ratio below
        // one for fractional button widths. Check the actual viewport bounds.
        const actionBounds = await confirmation
          .getByRole("button", { name: "Remove member", exact: true })
          .boundingBox();
        expect(actionBounds.x).toBeGreaterThanOrEqual(0);
        expect(actionBounds.x + actionBounds.width).toBeLessThanOrEqual(width);
        expect(actionBounds.y).toBeGreaterThanOrEqual(0);
        expect(actionBounds.y + actionBounds.height).toBeLessThanOrEqual(900);
      }
    }
    await confirmation
      .getByRole("button", { name: "Remove member", exact: true })
      .click();
    await page.evaluate(() => window.focusFixture.published);
    // The member keeps focus while the removal is pending.
    const morganActions = members.getByRole("button", {
      name: "Actions for Morgan",
      exact: true,
    });
    await expect(morganActions).toBeFocused();
    await expect(
      members.getByRole("button", { name: /Open profile for Morgan/ }),
    ).toBeVisible();
    await expect(
      members.getByText(/Checking permissions and waiting/),
    ).toHaveCount(0);
    await expect(members.getByRole("alert")).toHaveCount(0);
    await page.evaluate(() => window.focusFixture.confirm());
    if (rejected) {
      const error = members
        .getByRole("alert")
        .filter({ hasText: "Permission changed" });
      await expect(error).toBeVisible();
      await expect(morganActions).toBeFocused();
      await expect(
        members
          .getByRole("region", { name: "Member list" })
          .getByText("Permission changed"),
      ).toHaveCount(0);
      await expect(page.locator(".buzz-toast")).toHaveCount(0);
      await expect(
        members.getByRole("button", { name: /Open profile for Morgan/ }),
      ).toBeVisible();
      const errorBox = await error.boundingBox();
      const listBox = await members
        .getByRole("region", { name: "Member list" })
        .boundingBox();
      expect(errorBox.y + errorBox.height).toBeLessThanOrEqual(listBox.y);
      for (const width of [390, 800, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(error).toBeInViewport({ ratio: 1 });
      }
    } else {
      await expect(
        members
          .getByRole("region", { name: "People", exact: true })
          .getByRole("button", { name: /Open profile for Morgan/ }),
      ).toHaveCount(0);
      // No member is left in the filtered list.
      await expect(search).toBeFocused();
      await expect(page.locator(".buzz-toast")).toHaveCount(0);
      await expect(members.getByRole("alert")).toHaveCount(0);
    }
    await expect(members.getByText("Member change confirmed.")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

// The step replaces the list: only a browser shows where the returning list
// paints its rows, and whether a shortened list keeps the focused row inside.
for (const outcome of ["confirmed", "rejected", "requested"]) {
  const rejected = outcome === "rejected";
  test(`a member change returns to its place on a later page (${outcome})`, async ({
    page,
  }) => {
    const { errors } = watchPageErrors(page);
    await page.goto(
      `${url}?administration&search-scale${
        { rejected: "&reject-removal", requested: "&pending-removal" }[
          outcome
        ] ?? ""
      }`,
    );
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const members = page.getByRole("dialog", {
      name: "Manage members",
      exact: true,
    });
    const list = members.getByRole("region", { name: "Member list" });
    await expect(list).toHaveAttribute("data-refreshing", "false");
    await members.getByRole("tab", { name: /^Agents ·/ }).click();
    const pages = list.getByRole("navigation", { name: "Agents member pages" });
    await pages.getByRole("button", { name: "Next", exact: true }).click();
    await expect(pages.getByText("2 of 2")).toBeVisible();
    const agents = list
      .getByRole("tabpanel", { name: /^Agents ·/ })
      .getByRole("button", { name: /^Actions for / });
    await expect(agents).toHaveCount(10);
    // The last row sits where an error above the list would clip it.
    const [previous, target] = await agents.evaluateAll((buttons) =>
      buttons.slice(-2).map((button) => button.getAttribute("aria-label")),
    );
    const targetActions = members.getByRole("button", {
      name: target,
      exact: true,
    });
    await page.evaluate(() => {
      // The shown list's offset and a row's top within it. The entering step
      // is scaled, so the top is measured in the list's own layout.
      window.listPlace = (name) => {
        const list = document.querySelector(
          '.buzz-dialog-step:not([aria-hidden]) [aria-label="Member list"]',
        );
        const row = list
          ?.querySelector(`[aria-label="${name}"]`)
          ?.closest("li");
        if (!list || !row) return undefined;
        const box = list.getBoundingClientRect();
        return {
          scrollTop: list.scrollTop,
          top:
            (row.getBoundingClientRect().top - box.top) /
            (box.height / list.offsetHeight),
        };
      };
    });
    // The member's Actions sit flush with the list's bottom edge, so any line
    // added above the list pushes them out of view.
    const offset = await list.evaluate((element, name) => {
      element.scrollTop = element.scrollHeight;
      const actions = element.querySelector(`[aria-label="${name}"]`);
      element.scrollTop +=
        actions.getBoundingClientRect().bottom -
        element.getBoundingClientRect().bottom;
      return element.scrollTop;
    }, target);
    expect(offset).toBeGreaterThan(0);
    const place = await page.evaluate((name) => window.listPlace(name), target);
    expect(place.scrollTop).toBe(offset);
    const leave = async (item, action) => {
      await expect(members.locator(".buzz-dialog-step")).toHaveCount(1);
      await targetActions.click();
      await page
        .getByRole(item === "Viewing only" ? "menuitemradio" : "menuitem", {
          name: item,
          exact: true,
        })
        .click();
      const confirmation = page.getByRole("dialog", {
        name:
          item === "Viewing only"
            ? "Change access to Viewing only?"
            : "Remove agent from channel",
        exact: true,
      });
      // Enter confirms a reversible change; a removal starts on Cancel.
      await expect(
        confirmation.getByRole("button", {
          name: item === "Viewing only" ? "Set to viewing only" : "Cancel",
          exact: true,
        }),
      ).toBeFocused();
      await expect(confirmation.locator(".buzz-dialog-step")).toHaveCount(1);
      // Sample every frame from before the step leaves until it has gone.
      await page.evaluate((name) => {
        window.listFrames = [];
        window.sampling = true;
        const sample = () => {
          const shown = window.listPlace(name);
          if (shown) window.listFrames.push(shown);
          if (window.sampling) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, target);
      await confirmation
        .getByRole("button", { name: action, exact: true })
        .click();
      await expect(targetActions).toBeFocused();
      await expect(members.locator(".buzz-dialog-step")).toHaveCount(1);
      const frames = await page.evaluate(() => {
        window.sampling = false;
        return window.listFrames;
      });
      expect(frames.length).toBeGreaterThan(0);
      for (const frame of frames) {
        expect(frame.scrollTop).toBe(offset);
        // Sub-pixel: the scale divides out of a transformed rectangle.
        expect(frame.top).toBeCloseTo(place.top, 0);
      }
      await expect(pages.getByText("2 of 2")).toBeVisible();
    };
    await leave("Viewing only", "Cancel");
    // A removal keeps focus on its member until the row leaves.
    await leave("Remove from channel", "Remove agent");
    await page.evaluate(() => window.focusFixture.published);
    await page.evaluate(() => window.focusFixture.confirm());
    if (rejected) {
      await expect(
        members.getByRole("alert").filter({ hasText: "Permission changed" }),
      ).toBeVisible();
      await expect(targetActions).toBeFocused();
      // The error above the list shortens it; the member's row stays inside.
      const listBox = await list.boundingBox();
      const focusedBox = await targetActions.boundingBox();
      expect(focusedBox.y).toBeGreaterThanOrEqual(listBox.y);
      expect(focusedBox.y + focusedBox.height).toBeLessThanOrEqual(
        listBox.y + listBox.height,
      );
    } else if (outcome === "requested") {
      // The receipt above the list shortens it; the member, still listed,
      // stays inside, and focus stays with it.
      await expect(members.getByRole("status").locator("p")).toBeVisible();
      await expect(targetActions).toBeFocused();
      const listBox = await list.boundingBox();
      const focusedBox = await targetActions.boundingBox();
      expect(focusedBox.y).toBeGreaterThanOrEqual(listBox.y);
      expect(focusedBox.y + focusedBox.height).toBeLessThanOrEqual(
        listBox.y + listBox.height,
      );
    } else {
      await expect(targetActions).toHaveCount(0);
      await expect(agents).toHaveCount(9);
      // The member was last, so the one before it takes focus.
      await expect(
        members.getByRole("button", { name: previous, exact: true }),
      ).toBeFocused();
      // The shorter list keeps its offset, or clamps it to its new end.
      const after = await list.evaluate((element) => ({
        scrollTop: element.scrollTop,
        end: element.scrollHeight - element.clientHeight,
      }));
      expect(after.scrollTop).toBe(Math.min(offset, after.end));
      await expect(members.getByRole("alert")).toHaveCount(0);
    }
    expect(errors).toEqual([]);
  });
}

// Paging is a browser layout: removing the only member on the last page
// moves the list back a page, where the member before it takes focus.
test("removing the last page's only member focuses the member before it", async ({
  page,
}) => {
  const { errors } = watchPageErrors(page);
  await page.goto(`${url}?administration&last-page-alone`);
  await page.getByRole("button", { name: "Access", exact: true }).click();
  const members = page.getByRole("dialog", {
    name: "Manage members",
    exact: true,
  });
  const list = members.getByRole("region", { name: "Member list" });
  await expect(list).toHaveAttribute("data-refreshing", "false");
  await members.getByRole("tab", { name: /^Agents ·/ }).click();
  const pages = list.getByRole("navigation", { name: "Agents member pages" });
  const agents = list
    .getByRole("tabpanel", { name: /^Agents ·/ })
    .getByRole("button", { name: /^Actions for / });
  await expect(agents).toHaveCount(50);
  const previous = await agents.last().getAttribute("aria-label");
  await pages.getByRole("button", { name: "Next", exact: true }).click();
  await expect(pages.getByText("2 of 2")).toBeVisible();
  await expect(agents).toHaveCount(1);
  const target = await agents.first().getAttribute("aria-label");
  await members.getByRole("button", { name: target, exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Remove from channel", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Remove agent from channel", exact: true })
    .getByRole("button", { name: "Remove agent", exact: true })
    .click();
  await page.evaluate(() => window.focusFixture.published);
  await page.evaluate(() => window.focusFixture.confirm());
  await expect(
    members.getByRole("button", { name: target, exact: true }),
  ).toHaveCount(0);
  await expect(agents).toHaveCount(50);
  await expect(
    members.getByRole("button", { name: previous, exact: true }),
  ).toBeFocused();
  expect(errors).toEqual([]);
});

// Native disabling/focus trapping differs from jsdom, especially in Chromium.
test("plugin additions retain Search focus unless it was deliberately moved", async ({
  page,
}) => {
  for (const action of ["pointer", "retry", "moved", "enter"]) {
    await test.step(action, async () => {
      await page.goto(`${url}?plugin`);
      await page.getByRole("button", { name: "Access", exact: true }).click();
      const dialog = page.getByRole("dialog", {
        name: "Manage members",
        exact: true,
      });
      const search = dialog.getByRole("searchbox");
      await search.fill("Morgan");
      const add = dialog.getByRole("button", { name: /^Add Morgan \(.*\)$/ });
      await expect(add).toBeEnabled();
      if (action === "enter") await search.press("Enter");
      else await add.click();
      await page.evaluate(() => window.focusFixture.published);
      await expect(add).toBeDisabled();
      await expect(search).toBeFocused();
      let attempt = 0;
      if (action === "retry") {
        await page.evaluate(() => window.focusFixture.settleAddition(0, true));
        await expect(
          dialog.getByText("Addition rejected", { exact: true }),
        ).toBeVisible();
        await expect(add).toBeEnabled();
        await add.click();
        await expect
          .poll(() => page.evaluate(() => window.focusFixture.additions.length))
          .toBe(2);
        attempt = 1;
      }
      // Search remains editable during the write; changing its focus is intentional.
      const moved = dialog.getByRole("button", {
        name: "Copy link",
        exact: true,
      });
      if (action === "moved") {
        await moved.focus();
        await expect(moved).toBeFocused();
      }
      await page.evaluate(
        (index) => window.focusFixture.settleAddition(index),
        attempt,
      );
      await expect(search).toHaveValue("");
      await expect(action === "moved" ? moved : search).toBeFocused();
      await expect(
        dialog.getByText("Morgan added.", { exact: true }),
      ).toHaveAttribute("role", "status");
    });
  }
});

// Browser layout is required to prove the helper inset and role-label geometry.
test("member helper aligns with content and Owner stays beside a person's name", async ({
  page,
}) => {
  for (const [mode, width, fontSize] of [
    ["light", 1280, 16],
    ["dark", 390, 20],
  ]) {
    await page.setViewportSize({ width, height: 832 });
    for (const visitor of [false, true]) {
      await page.goto(`${url}?administration${visitor ? "&visitor" : ""}`);
      await page.evaluate(
        ({ mode, fontSize }) => {
          document.documentElement.setAttribute("data-color-mode", mode);
          document.documentElement.style.fontSize = `${fontSize}px`;
        },
        { mode, fontSize },
      );
      await page.getByRole("button", { name: "Access" }).click();
      const dialog = page.getByRole("dialog", {
        name: "Manage members",
        exact: true,
      });
      const heading = dialog.getByRole("heading", { name: /^People ·/ });
      if (visitor) {
        // A visitor cannot read the roster, so no empty People group renders.
        const helper = dialog.getByText(
          "Join this channel to add people and agents.",
        );
        await expect(helper).toBeVisible();
        const note = dialog.getByText("No members to show.");
        await expect(note).toBeVisible();
        expect((await helper.boundingBox()).x).toBeCloseTo(
          (await note.boundingBox()).x,
          0,
        );
      } else {
        await expect(heading).toBeVisible();
        const row = dialog
          .getByRole("listitem")
          .filter({ hasText: "Carl (you)" });
        const name = row.getByText("Carl (you)", { exact: true });
        const owner = row.getByText("Owner", { exact: true });
        await expect(owner).toBeVisible();
        const avatar = row.locator("[data-avatar-shape]");
        const inset = await heading.evaluate((node) =>
          Number.parseFloat(getComputedStyle(node).paddingLeft),
        );
        expect((await heading.boundingBox()).x + inset).toBeCloseTo(
          (await avatar.boundingBox()).x,
          0,
        );
        // Measure the settled layout, not the dialog's open transition.
        await animationsSettled(dialog, { subtree: true });
        const nameBounds = await name.boundingBox();
        const ownerBounds = await owner.boundingBox();
        expect(ownerBounds.x).toBeGreaterThan(nameBounds.x + nameBounds.width);
        // WebKit rounds the caption and body line boxes separately.
        expect(
          Math.abs(
            ownerBounds.y +
              ownerBounds.height / 2 -
              (nameBounds.y + nameBounds.height / 2),
          ),
        ).toBeLessThanOrEqual(1);
      }
      expect(
        await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
    }
  }
});

// Browser-only: native focus and rendered add/roster geometry after membership confirmation.
test("Solo adds an agent with pointer or Enter and retains the search focus", async ({
  page,
}) => {
  for (const [mode, width, keyboard] of [
    ["light", 1280, false],
    ["dark", 390, true],
  ]) {
    await page.setViewportSize({ width, height: 832 });
    await page.goto(`${url}?solo`);
    await page.evaluate(
      (mode) => document.documentElement.setAttribute("data-color-mode", mode),
      mode,
    );
    await page.getByRole("button", { name: "Access" }).click();
    const dialog = page.getByRole("dialog", {
      name: "Share access",
      exact: true,
    });
    const search = dialog.getByRole("searchbox", {
      name: "Search people, agents and channels",
    });
    await expect(search).toBeFocused();
    await expect(search).toHaveAccessibleDescription("");
    const add = dialog.getByRole("button", { name: /Add Morgan/ });
    await expect(add).toHaveCount(0);
    await expect(dialog).toHaveAccessibleDescription("");
    await search.fill("Morgan");
    await expect(add).toBeEnabled();
    await expect(
      dialog.getByRole("region", { name: "People", exact: true }),
    ).toHaveCount(0);
    await expect(dialog.locator("mark")).toHaveCount(0);
    if (keyboard) {
      await search.fill("Morgan");
      await search.press("Enter");
    } else await add.click();
    await expect(add).toHaveAttribute("aria-disabled", "true");
    await expect
      .poll(() => page.evaluate(() => window.focusFixture.additions.length))
      .toBe(1);
    await page.evaluate(() => window.focusFixture.confirm());
    await expect(
      dialog.getByText("Morgan added.", { exact: true }),
    ).toBeAttached();
    await expect(search).toHaveValue("");
    await expect(
      dialog.getByRole("tabpanel", { name: "People · 1" }),
    ).toContainText("Carl");
    await expect(search).toBeFocused();
    await dialog.getByRole("tab", { name: "Agents · 1" }).click();
    await expect(
      dialog.getByRole("tabpanel", { name: "Agents · 1" }),
    ).toContainText("Morgan");
    await expect(add).toHaveCount(0);
    expect(
      await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
  }
});
