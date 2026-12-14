import { test, expect } from "./fixture.mjs";
import { activate, open, settle } from "./timeline.mjs";
import { openPage } from "./navigation.mjs";
import { hoverMessage } from "./message-actions.mjs";

// Browser-only: a page claims a thread the reader opens from a channel row,
// the channel's activity card or Activity, as it claims a link to it, and
// Back returns to where it was opened. A declined thread opens as before.
test.use({
  pluginFixtures: true,
  enabledPlugins: ["fixture.message-link"],
  productionBroker: true,
  readState: true,
  threadUnread: true,
  threadUnreadMentions: true,
  threadPlacement: "inline",
  historyCounts: { alpha: 20, beta: 1 },
});

const state = (page) =>
  page.evaluate(() => window.fixtureNavigation.snapshot());
const offers = (page) => page.evaluate(() => window.fixtureMessageLinks.seen);
const decline = (page) =>
  page.evaluate(() => {
    window.fixtureMessageLinks.mode = "decline";
  });
const destination = (page) =>
  page.getByText("Contributed message destination", { exact: true });
const sheet = (page) =>
  page
    .locator("[data-details-sheet-surface]")
    .and(page.getByRole("dialog", { name: "Thread", exact: true }));
// Whether a thread sheet or tab was ever drawn after this call: a claimed
// thread must open straight to its page.
const watchDrawn = (page) =>
  page.evaluate(() => {
    const drawn = { sheet: false, tab: false };
    window.threadDrawn = drawn;
    const check = () => {
      drawn.sheet ||= !!document.querySelector("[data-details-sheet-surface]");
      drawn.tab ||= !!document.querySelector(
        '[role="tablist"][aria-label="Panel tabs"]',
      );
    };
    new MutationObserver(check).observe(document.body, {
      subtree: true,
      childList: true,
    });
  });
const drawn = (page) => page.evaluate(() => window.threadDrawn);
const roots = (app) =>
  app.histories
    .get("primary/alpha")
    .filter((row) => row.content.startsWith("Thread root"));
const viewThread = (page, root) =>
  page
    .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
    .getByRole("button", { name: /^View thread:/ });
const offered = (app, root) => ({
  scope: { viewer: app.viewer, communityOrigin: "https://primary.example" },
  channelId: "alpha",
  messageId: root.id,
  threadRootId: root.id,
});
const channel = async (page, id) => {
  await page.locator(`button[data-channel-id="${id}"]`).click();
  await expect
    .poll(async () => (await state(page)).entry.target.channelId)
    .toBe(id);
};

test("a page claims a thread opened from its row, and Back returns to the channel", async ({
  page,
  app,
}) => {
  await open(page, app);
  const [root] = roots(app);
  const origin = (await state(page)).entry;
  await watchDrawn(page);
  await activate(viewThread(page, root));
  await expect(destination(page)).toBeVisible();
  expect(await drawn(page)).toEqual({ sheet: false, tab: false });
  expect((await state(page)).entry.target).toMatchObject({ kind: "page" });
  await expect.poll(() => offers(page)).toEqual([offered(app, root)]);
  await page.goBack();
  await expect.poll(async () => (await state(page)).entry.id).toBe(origin.id);
  await expect(destination(page)).toHaveCount(0);
  await expect(viewThread(page, root)).toBeVisible();
  // Forward offers the visit again, before any sheet, as its opening did.
  await watchDrawn(page);
  await page.goForward();
  await expect(destination(page)).toBeVisible();
  expect(await drawn(page)).toEqual({ sheet: false, tab: false });
  await expect.poll(() => offers(page)).toHaveLength(2);
  await page.goBack();
  await expect.poll(async () => (await state(page)).entry.id).toBe(origin.id);

  // Declined, the thread reads inline over the channel as it always has.
  await decline(page);
  await activate(viewThread(page, root));
  await expect(sheet(page)).toBeVisible();
  await expect(destination(page)).toHaveCount(0);
  await expect.poll(() => offers(page)).toHaveLength(3);
});

test("a page claims a thread opened from the channel's activity card", async ({
  page,
  app,
}) => {
  await open(page, app);
  await channel(page, "beta");
  const origin = (await state(page)).entry;
  const unread = async () => {
    await page.locator('button[data-channel-id="alpha"]').hover();
    await page
      .getByRole("dialog", { name: "Activity in Alpha" })
      .getByRole("region", { name: "Unread threads" })
      .getByRole("button", { name: /^Open unread thread/ })
      .first()
      .click();
  };
  await page.locator('button[data-channel-id="alpha"]').hover();
  await watchDrawn(page);
  await unread();
  await expect(destination(page)).toBeVisible();
  expect(await drawn(page)).toEqual({ sheet: false, tab: false });
  const [seen] = await offers(page);
  expect(roots(app).map(({ id }) => offered(app, { id }))).toContainEqual(seen);
  await page.goBack();
  await expect.poll(async () => (await state(page)).entry.id).toBe(origin.id);
  await expect(destination(page)).toHaveCount(0);

  await decline(page);
  await unread();
  await expect(sheet(page)).toBeVisible();
  await expect(destination(page)).toHaveCount(0);
});

test("a page claims an Activity row's thread before its tab opens", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, app);
  await openPage(page, "Activity");
  const inbox = page.getByRole("region", { name: "Activity", exact: true });
  await expect(inbox.getByText("Checking recent activity…")).toHaveCount(0);
  const origin = (await state(page)).entry;
  const row = inbox
    .getByRole("list", { name: "Activity", exact: true })
    .getByRole("listitem")
    .filter({ hasText: "Unread reply 1" })
    .getByRole("button", { name: /^Open / });
  const side = inbox.getByRole("tablist", { name: "Panel tabs" });
  await watchDrawn(page);
  await row.click();
  await expect(destination(page)).toBeVisible();
  expect(await drawn(page)).toEqual({ sheet: false, tab: false });
  const root = roots(app)[1];
  await expect
    .poll(() => offers(page))
    .toEqual([
      {
        ...offered(app, root),
        messageId: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ]);
  await page.goBack();
  await expect.poll(async () => (await state(page)).entry.id).toBe(origin.id);
  await expect(destination(page)).toHaveCount(0);
  await expect(side).toHaveCount(0);

  await decline(page);
  await row.click();
  await expect(side.getByRole("tab")).toHaveText(["Thread root 1"]);
  await expect(destination(page)).toHaveCount(0);
});

test.describe("with a page that claims only links", () => {
  test.use({ enabledPlugins: ["fixture.message-link-only"] });

  test("a page that didn't opt in to thread opens isn't offered them, and still claims a link", async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page, app);
    const [first, second] = roots(app);
    // A reply count opens the thread inline at once.
    await activate(viewThread(page, first));
    await expect(sheet(page)).toBeVisible();
    await expect(destination(page)).toHaveCount(0);
    expect(await offers(page)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toHaveCount(0);

    // An Activity row opens its thread's tab at once.
    await openPage(page, "Activity");
    const inbox = page.getByRole("region", { name: "Activity", exact: true });
    await expect(inbox.getByText("Checking recent activity…")).toHaveCount(0);
    await inbox
      .getByRole("list", { name: "Activity", exact: true })
      .getByRole("listitem")
      .filter({ hasText: "Unread reply 1" })
      .getByRole("button", { name: /^Open / })
      .click();
    await expect(
      inbox.getByRole("tablist", { name: "Panel tabs" }).getByRole("tab"),
    ).toHaveText(["Thread root 1"]);
    await expect(destination(page)).toHaveCount(0);
    expect(await offers(page)).toEqual([]);

    // A link to a thread is still offered, and claimed.
    const url = `buzz://message?channel=alpha&id=${second.id}`;
    app.append("primary", "beta", `Task thread: <${url}>`);
    const activity = (await state(page)).entry.id;
    await page.goBack();
    await expect
      .poll(async () => (await state(page)).entry.id)
      .not.toBe(activity);
    await expect(inbox).toHaveCount(0);
    await channel(page, "beta");
    await activate(page.locator(`[data-channel-timeline] a[href="${url}"]`));
    await expect(destination(page)).toBeVisible();
    await expect.poll(() => offers(page)).toEqual([offered(app, second)]);
  });
});

test.describe("Side-pane thread placement", () => {
  test.use({ threadPlacement: "side" });

  test("a page claims a linked thread before its tab opens", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root] = roots(app);
    const url = `buzz://message?channel=alpha&id=${root.id}`;
    app.append("primary", "beta", `Task thread: <${url}>`);
    await channel(page, "beta");
    const origin = (await state(page)).entry;
    const link = page.locator(`[data-channel-timeline] a[href="${url}"]`);
    await watchDrawn(page);
    await activate(link);
    await expect(destination(page)).toBeVisible();
    expect(await drawn(page)).toEqual({ sheet: false, tab: false });
    await page.goBack();
    await expect.poll(async () => (await state(page)).entry.id).toBe(origin.id);
    // Forward offers it again, before any tab.
    await watchDrawn(page);
    await page.goForward();
    await expect(destination(page)).toBeVisible();
    expect(await drawn(page)).toEqual({ sheet: false, tab: false });
    await page.goBack();
    await expect.poll(async () => (await state(page)).entry.id).toBe(origin.id);

    await decline(page);
    await activate(link);
    await expect(
      page
        .getByRole("tablist", { name: "Panel tabs" })
        .getByRole("tab", { name: /Thread root 0/ }),
    ).toBeVisible();
    await expect(destination(page)).toHaveCount(0);
    await expect.poll(() => offers(page)).toHaveLength(3);
  });

  test("an open thread's tab is offered again, another tab chosen meanwhile keeps the selection, and a page out of time gets none", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [first, second] = roots(app);
    const tab = (name) =>
      page.getByRole("tablist", { name: "Panel tabs" }).getByRole("tab", {
        name,
      });
    const hold = () =>
      page.evaluate(() => {
        delete window.fixtureMessageLinks.release;
        window.fixtureMessageLinks.mode = "hold";
      });
    const holding = () =>
      expect
        .poll(() => page.evaluate(() => !!window.fixtureMessageLinks.release))
        .toBe(true);
    const aborted = () =>
      page.evaluate(() => window.fixtureMessageLinks.signal.aborted);
    await decline(page);
    await activate(viewThread(page, first));
    await expect(tab(/Thread root 0/)).toBeVisible();
    await activate(viewThread(page, second));
    await expect(tab(/Thread root 1/)).toHaveAttribute("aria-selected", "true");
    // A thread whose tab is open is offered again; declined, its tab shows.
    await activate(viewThread(page, first));
    await expect(tab(/Thread root 0/)).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => offers(page)).toHaveLength(3);
    await expect(destination(page)).toHaveCount(0);

    // Choosing another tab while a page decides ends the offer: a late claim
    // takes nothing, and the chosen tab keeps the selection and its reply box
    // the focus.
    const third = app.append("primary", "alpha", "Third root");
    app.threadSummary(third.id, [app.viewer], 1);
    await hold();
    await activate(viewThread(page, third));
    await holding();
    await tab(/Thread root 1/).click();
    await expect(tab(/Thread root 1/)).toHaveAttribute("aria-selected", "true");
    expect(await aborted()).toBe(true);
    await page.evaluate(() => window.fixtureMessageLinks.release());
    await expect.poll(async () => (await state(page)).status).toBe("opened");
    await expect(destination(page)).toHaveCount(0);
    await expect(tab(/Third root/)).toBeVisible();
    await expect(tab(/Thread root 1/)).toHaveAttribute("aria-selected", "true");
    await expect(
      page
        .getByRole("textbox", { name: "Reply to thread", exact: true })
        .and(page.locator(":focus")),
    ).toBeVisible();

    // Closing the side pane while a page decides is a choice too: the late
    // answer opens the thread's tab behind it, with the pane still closed.
    const fourth = app.append("primary", "alpha", "Fourth root");
    app.threadSummary(fourth.id, [app.viewer], 1);
    await hold();
    await activate(viewThread(page, fourth));
    await holding();
    await page
      .getByRole("button", { name: "Toggle tab pane", exact: true })
      .click();
    await expect(tab(/Thread root 1/)).toHaveCount(0);
    expect(await aborted()).toBe(true);
    await page.evaluate(() => window.fixtureMessageLinks.release());
    await expect.poll(async () => (await state(page)).status).toBe("opened");
    await expect(destination(page)).toHaveCount(0);
    await expect(tab(/Fourth root/)).toHaveCount(0);
    await page
      .getByRole("button", { name: "Toggle tab pane", exact: true })
      .click();
    await expect(tab(/Fourth root/)).toBeVisible();

    // A page out of time gets nothing; the thread's tab draws.
    await tab(/Thread root 0/).click();
    await page
      .locator(
        '.buzz-tabs-item:has([role="tab"][aria-selected="true"]) > button:not([role="tab"])',
      )
      .click();
    await expect(tab(/Thread root 0/)).toHaveCount(0);
    await hold();
    await activate(viewThread(page, first));
    await holding();
    await expect(tab(/Thread root 0/)).toHaveAttribute("aria-selected", "true");
    expect(await aborted()).toBe(true);
    await page.evaluate(() => window.fixtureMessageLinks.release());
    await expect(destination(page)).toHaveCount(0);
    await expect(tab(/Thread root 0/)).toHaveAttribute("aria-selected", "true");
  });

  test.describe("with a read thread", () => {
    // Read, a thread opens at its newest page alone.
    test.use({ threadUnreadMentions: false });

    test("a reply link another tab is chosen over reveals its reply when its tab is chosen", async ({
      page,
      app,
    }) => {
      await open(page, app);
      const [first, second] = roots(app);
      const tab = (name) =>
        page.getByRole("tablist", { name: "Panel tabs" }).getByRole("tab", {
          name,
        });
      // The linked reply is older than the thread's newest page.
      const replies = Array.from({ length: 40 }, () =>
        app.reply(second.id, false, false),
      );
      const linked = replies[2];
      const url = `buzz://message?channel=alpha&id=${linked.id}&thread=${second.id}`;
      app.append("primary", "alpha", `See <${url}>`);
      const other = app.append("primary", "alpha", "Other root");
      app.threadSummary(other.id, [app.viewer], 1);
      await decline(page);
      await activate(viewThread(page, first));
      await expect(tab(/Thread root 0/)).toBeVisible();
      await activate(viewThread(page, other));
      await expect(tab(/Other root/)).toHaveAttribute("aria-selected", "true");

      await page.evaluate(() => {
        delete window.fixtureMessageLinks.release;
        window.fixtureMessageLinks.mode = "hold";
      });
      await activate(page.locator(`[data-channel-timeline] a[href="${url}"]`));
      await expect
        .poll(() => page.evaluate(() => !!window.fixtureMessageLinks.release))
        .toBe(true);
      // Choosing the other open tab ends the offer.
      const chosen =
        (await tab(/Thread root 0/).getAttribute("aria-selected")) === "true"
          ? tab(/Other root/)
          : tab(/Thread root 0/);
      await chosen.click();
      await expect(chosen).toHaveAttribute("aria-selected", "true");
      expect(
        await page.evaluate(() => window.fixtureMessageLinks.signal.aborted),
      ).toBe(true);
      await page.evaluate(() => window.fixtureMessageLinks.release());
      await expect.poll(async () => (await state(page)).status).toBe("opened");
      await expect(destination(page)).toHaveCount(0);
      await expect(tab(/Thread root 1/)).toBeVisible();
      await expect(chosen).toHaveAttribute("aria-selected", "true");

      // Chosen from the keyboard, its tab opens at the linked reply, not the
      // thread's latest, and focus stays on the tab.
      await tab(/Other root/).click();
      await page.keyboard.press("ArrowRight");
      await expect(tab(/Thread root 1/)).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(tab(/Thread root 1/)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const region = page.getByRole("region", {
        name: "Thread messages",
        exact: true,
      });
      await expect(region).toHaveAttribute("aria-busy", "false");
      await settle(page, region);
      await expect(
        region.locator(`[data-message-id="${linked.id}"]`),
      ).toBeInViewport();
      await expect(
        region.locator(`[data-message-id="${replies.at(-1).id}"]`),
      ).not.toBeInViewport();
      await expect(tab(/Thread root 1/)).toBeFocused();
    });
  });

  test.describe("with a side launcher", () => {
    test.use({
      enabledPlugins: ["fixture.message-link", "fixture.side-panel"],
    });

    test("a side panel launched while a page decides ends the offer, though the emptied pane was still flagged open", async ({
      page,
      app,
    }) => {
      await open(page, app);
      const [first, second] = roots(app);
      const tabs = page.getByRole("tablist", { name: "Panel tabs" });
      await decline(page);
      await activate(viewThread(page, first));
      await expect(
        tabs.getByRole("tab", { name: /Thread root 0/ }),
      ).toHaveAttribute("aria-selected", "true");
      // Closing the last side tab empties the pane.
      await page
        .locator(
          '.buzz-tabs-item:has([role="tab"][aria-selected="true"]) > button:not([role="tab"])',
        )
        .click();
      await expect(
        tabs.getByRole("tab", { name: /Thread root 0/ }),
      ).toHaveCount(0);
      await page.evaluate(() => {
        delete window.fixtureMessageLinks.release;
        window.fixtureMessageLinks.mode = "hold";
      });
      await activate(viewThread(page, second));
      await expect
        .poll(() => page.evaluate(() => !!window.fixtureMessageLinks.release))
        .toBe(true);
      await page
        .getByRole("button", { name: "Toggle side panel fixture", exact: true })
        .click();
      expect(
        await page.evaluate(() => window.fixtureMessageLinks.signal.aborted),
      ).toBe(true);
      await page.evaluate(() => window.fixtureMessageLinks.release());
      await expect.poll(async () => (await state(page)).status).toBe("opened");
      await expect(destination(page)).toHaveCount(0);
      await expect(
        page.getByRole("region", { name: "Side fixture panel", exact: true }),
      ).toBeVisible();
      // The thread's tab, behind, leaves focus where the person put it.
      await expect(
        tabs.getByRole("tab", { name: /Thread root 1/ }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", {
          name: "Toggle side panel fixture",
          exact: true,
        }),
      ).toBeFocused();
    });

    test("a reply link's thread revealed behind a launched side panel leaves focus on the launcher", async ({
      page,
      app,
    }) => {
      await open(page, app);
      const [, second] = roots(app);
      const linked = app.reply(second.id, false, false);
      const url = `buzz://message?channel=alpha&id=${linked.id}&thread=${second.id}`;
      app.append("primary", "alpha", `See <${url}>`);
      const toggle = page.getByRole("button", {
        name: "Toggle side panel fixture",
        exact: true,
      });
      await page.evaluate(() => {
        delete window.fixtureMessageLinks.release;
        window.fixtureMessageLinks.mode = "hold";
      });
      await activate(page.locator(`[data-channel-timeline] a[href="${url}"]`));
      await expect
        .poll(() => page.evaluate(() => !!window.fixtureMessageLinks.release))
        .toBe(true);
      await toggle.click();
      expect(
        await page.evaluate(() => window.fixtureMessageLinks.signal.aborted),
      ).toBe(true);
      await page.evaluate(() => window.fixtureMessageLinks.release());
      await expect.poll(async () => (await state(page)).status).toBe("opened");
      await expect(destination(page)).toHaveCount(0);
      // The thread's tab, behind, reveals the reply without taking focus.
      const region = page.getByRole("region", {
        name: "Thread messages",
        exact: true,
      });
      await expect(
        region.locator(`[data-message-id="${linked.id}"]`),
      ).toBeVisible();
      await settle(page, region);
      await expect(toggle).toBeFocused();
    });
  });

  test("a declined thread opens in its tab as a choice does, and Reply opens it at once", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root] = roots(app);
    const tabs = page.getByRole("tablist", { name: "Panel tabs" });
    const reply = page.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    await decline(page);
    await activate(viewThread(page, root));
    await expect(
      tabs.getByRole("tab", { name: /Thread root 0/ }),
    ).toBeVisible();
    await expect(reply).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(tabs).toHaveCount(0);

    // Reply asks for the reply box: a page still deciding loses the visit.
    await page.evaluate(() => {
      window.fixtureMessageLinks.mode = "hold";
    });
    await activate(viewThread(page, root));
    await expect.poll(async () => (await offers(page)).length).toBe(2);
    const row = page.locator(
      `[data-channel-timeline] [data-message-id="${root.id}"]`,
    );
    await hoverMessage(row);
    await row.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(reply).toBeFocused();
    expect(
      await page.evaluate(() => window.fixtureMessageLinks.signal.aborted),
    ).toBe(true);
    await page.evaluate(() => window.fixtureMessageLinks.release());
    await expect(destination(page)).toHaveCount(0);
  });
});
