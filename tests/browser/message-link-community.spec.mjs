import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { channels, test, expect } from "./fixture.mjs";
import {
  communitySwitcher,
  openPage,
  openSettings,
  selectCommunity,
  settingsDialog,
} from "./navigation.mjs";
import { open, settle } from "./timeline.mjs";

// Both fixture communities hold an Alpha with the same channel ID, so a link
// without a community names a channel each of them lists.
test.use({
  historyCounts: { alpha: 3, beta: 0 },
  video: "on",
});

/** A message only the secondary community's history holds. */
function secondaryMessage(app, content, channel = "alpha") {
  const history = app.histories.get(`secondary/${channel}`);
  const event = finalizeEvent(
    {
      kind: 9,
      content,
      created_at: (history.at(-1)?.created_at ?? 1_700_000_000) + 1,
      tags: [["h", channel]],
    },
    generateSecretKey(),
  );
  history.push(event);
  return event;
}

const composer = (page) =>
  page.getByRole("textbox", { name: "Message #Alpha", exact: true });
const linkRow = (page, id) =>
  page.locator(`[data-channel-timeline] [data-message-id="${id}"]`);
// The visit on screen, as the browser host keeps it in history.
const visit = (page) =>
  page.evaluate(() => ({ href: location.href, length: history.length }));

test("a message link from another joined community opens there, and a miss keeps the chat", async ({
  page,
  app,
}) => {
  const missing = "f".repeat(64);
  const elsewhere = secondaryMessage(app, "Only in the secondary community");
  await open(page, app);
  await composer(page).fill("Half-written reply");
  const miss = app.append(
    "primary",
    "alpha",
    `Lost link <buzz://message?channel=alpha&id=${missing}>`,
  );
  await expect(linkRow(page, miss.id)).toBeVisible();
  const before = await visit(page);
  await linkRow(page, miss.id).getByRole("link").first().click();
  const notice = page.getByText(
    "We couldn’t find this message in your communities",
    { exact: true },
  );
  await expect(notice).toBeVisible();
  // The chat, its draft and its history entry stay as they were.
  expect(await visit(page)).toEqual(before);
  await expect(composer(page)).toHaveText("Half-written reply");
  await expect(communitySwitcher(page, "Primary")).toBeVisible();
  await expect(page.getByText("This link doesn’t work")).toHaveCount(0);
  // Dismissed from the keyboard.
  await page.getByRole("button", { name: "Dismiss notification" }).focus();
  await page.keyboard.press("Enter");
  await expect(notice).toHaveCount(0);

  const found = app.append(
    "primary",
    "alpha",
    `See <buzz://message?channel=alpha&id=${elsewhere.id}>`,
  );
  await expect(linkRow(page, found.id)).toBeVisible();
  await linkRow(page, found.id).getByRole("link").first().click();
  await expect(communitySwitcher(page, "Secondary")).toBeVisible();
  await expect(
    page.getByText("Only in the secondary community").first(),
  ).toBeVisible();
  await settle(page);
});

test("a local message link opens in this community without asking another", async ({
  page,
  app,
}) => {
  await open(page, app);
  const local = app.histories.get("primary/alpha").at(0);
  const message = app.append(
    "primary",
    "alpha",
    `Earlier <buzz://message?channel=alpha&id=${local.id}>`,
  );
  await linkRow(page, message.id).getByRole("link").first().click();
  await expect
    .poll(async () => decodeURIComponent((await visit(page)).href))
    .toContain(local.id);
  await expect(communitySwitcher(page, "Primary")).toBeVisible();
  // Nothing about the link reached the other community.
  expect(
    app.report.queries.filter(
      ({ community, filter }) =>
        community === "secondary" && JSON.stringify(filter).includes(local.id),
    ),
  ).toEqual([]);
});

/** The native shell's deep-link queue, the boundary the OS fills. Links held
 * before the page starts are what a cold launch delivers. */
async function nativeLinks(page, links = []) {
  await page.addInitScript((links) => {
    window.isTauri = true;
    let next = 0;
    const callbacks = new Map();
    window.__TAURI_INTERNALS__ = {
      transformCallback(callback, once = false) {
        const id = ++next;
        callbacks.set(id, (value) => {
          if (once) callbacks.delete(id);
          callback?.(value);
        });
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      invoke: async (command, args) => {
        if (command === "deep_link_take") {
          const delivered = links.splice(0);
          if (delivered.length)
            window.takenLinkCount =
              (window.takenLinkCount ?? 0) + delivered.length;
          return delivered;
        }
        if (command === "deep_link_watch") {
          let index = 0;
          window.deliverLink = (url) => {
            links.push(url);
            callbacks.get(args.onEvent.id)({
              index: index++,
              message: { pending: links.length },
            });
          };
          return;
        }
        if (command === "plugin_catalog")
          return {
            status: "ready",
            externalPluginsPaused: false,
            catalog: {
              profile: "fixture",
              location: "isolated IPC",
              plugins: ["channels", "inbox"].map((name) => ({
                manifest: { id: `buzz.${name}`, name, apiVersion: 1 },
                source: "bundled",
                enabled: true,
                revision: "bundled",
                previous: null,
                reloadable: false,
                error: null,
              })),
            },
          };
        if (command === "app_agent_state_load") return {};
        if (command === "app_agent_state_set") return;
        if (command === "credential_pairing_communities") return;
        throw new Error(`Unexpected command ${command}`);
      },
    };
  }, links);
}

test("a deep link opens another community's message when it launches the app and while it runs", async ({
  page,
  app,
}) => {
  const cold = secondaryMessage(app, "Launched into secondary");
  const warm = secondaryMessage(app, "Delivered to a running app");
  await nativeLinks(page, [`buzz://message?channel=alpha&id=${cold.id}`]);
  await page.goto(app.origin);
  await expect(communitySwitcher(page, "Secondary")).toBeVisible();
  await expect(page.getByText("Launched into secondary").first()).toBeVisible();
  await selectCommunity(page, "Primary");
  await expect(composer(page)).toBeVisible();
  await composer(page).fill("Still here");
  await page.evaluate(
    (url) => window.deliverLink(url),
    `buzz://message?channel=alpha&id=${warm.id}`,
  );
  await expect(communitySwitcher(page, "Secondary")).toBeVisible();
  await expect(
    page.getByText("Delivered to a running app").first(),
  ).toBeVisible();
});

test("links in a thread reply and HTTPS links to a joined community open in that community", async ({
  page,
  app,
}) => {
  const fromReply = secondaryMessage(app, "Linked from a reply");
  const fromHttps = secondaryMessage(app, "Linked by its address");
  await open(page, app);
  const root = app.append("primary", "alpha", "Thread root");
  const reply = app.append(
    "primary",
    "alpha",
    `Reply <buzz://message?channel=alpha&id=${fromReply.id}>`,
    true,
    true,
    root.id,
  );
  await linkRow(page, root.id)
    .getByRole("button", { name: "Reply", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  const thread = page.getByRole("complementary", { name: "Thread" });
  await thread
    .locator(`[data-message-id="${reply.id}"]`)
    .getByRole("link")
    .first()
    .click();
  await expect(communitySwitcher(page, "Secondary")).toBeVisible();
  await expect(page.getByText("Linked from a reply").first()).toBeVisible();

  await selectCommunity(page, "Primary");
  const https = app.append(
    "primary",
    "alpha",
    `See https://secondary.example/open/message?channel=alpha&id=${fromHttps.id}`,
  );
  await linkRow(page, https.id).getByRole("link").first().click();
  await expect(communitySwitcher(page, "Secondary")).toBeVisible();
  await expect(page.getByText("Linked by its address").first()).toBeVisible();
});

test.describe("a channel only another community has", () => {
  const only = "bb112233-4455-4677-8999-aabbccddeeff";
  test.use({
    channelIds: [...channels, only],
    unlistedChannels: { primary: [only] },
  });

  test("a message link to it opens there, though this community withholds it", async ({
    page,
    app,
  }) => {
    const target = secondaryMessage(
      app,
      "Only Secondary has this channel",
      only,
    );
    await open(page, app);
    const message = app.append(
      "primary",
      "alpha",
      `[Destination](buzz://message?channel=${only}&id=${target.id})`,
    );
    const link = linkRow(page, message.id).getByRole("link").first();
    await expect(link).toBeVisible();
    await settle(page);
    await expect(link).not.toHaveAttribute("aria-disabled", "true");
    await link.click();
    await expect(communitySwitcher(page, "Secondary")).toBeVisible();
    await expect(
      page.getByText("Only Secondary has this channel").first(),
    ).toBeVisible();
  });
});

/** Holds Secondary's read of `id` until the returned release runs. */
async function holdSecondaryRead(page, id) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const held = { reached: false, settled: false };
  await page.route("**/api/relay/secondary/query", async (route) => {
    const mine = route.request().postData()?.includes(id);
    if (mine) {
      held.reached = true;
      await gate;
    }
    await route.continue().catch(() => {});
    if (mine) held.settled = true;
  });
  return { held, release };
}

test("a modifier pressed while the link is looked up doesn't cancel it", async ({
  page,
  app,
}) => {
  const target = secondaryMessage(app, "Secondary keyboard target");
  await open(page, app);
  const message = app.append(
    "primary",
    "alpha",
    `[Open message](buzz://message?channel=alpha&id=${target.id})`,
  );
  const link = linkRow(page, message.id).getByRole("link").first();
  await expect(link).toBeVisible();
  const { held, release } = await holdSecondaryRead(page, target.id);
  try {
    await link.press("Enter");
    await expect.poll(() => held.reached).toBe(true);
    await page.keyboard.press("Shift");
  } finally {
    release();
  }
  await expect(communitySwitcher(page, "Secondary")).toBeVisible();
  await expect(
    page.getByText("Secondary keyboard target").first(),
  ).toBeVisible();
});

test("typing while the link is looked up keeps the chat", async ({
  page,
  app,
}) => {
  const target = secondaryMessage(app, "Never shown over the draft");
  await open(page, app);
  const message = app.append(
    "primary",
    "alpha",
    `[Open message](buzz://message?channel=alpha&id=${target.id})`,
  );
  const link = linkRow(page, message.id).getByRole("link").first();
  await expect(link).toBeVisible();
  const { held, release } = await holdSecondaryRead(page, target.id);
  try {
    await link.press("Enter");
    await expect.poll(() => held.reached).toBe(true);
    await composer(page).focus();
    await page.keyboard.type("Typing on");
  } finally {
    release();
  }
  await expect(composer(page)).toHaveText("Typing on");
  // The answer arrives, or its read is dropped, and changes nothing.
  await expect.poll(() => held.settled).toBe(true);
  await settle(page);
  await expect(communitySwitcher(page, "Primary")).toBeVisible();
  await expect(page.getByText("Never shown over the draft")).toHaveCount(0);
});

test.describe("a channel another community lists later", () => {
  const later = "cc112233-4455-4677-8999-aabbccddeeff";
  test.use({
    productionBroker: true,
    channelIds: [...channels, later],
    unlistedChannels: { primary: [later], secondary: [later] },
  });

  test("a link already shown becomes usable once that community lists it", async ({
    page,
    app,
  }) => {
    const target = secondaryMessage(app, "Listed after the link", later);
    await open(page, app);
    const message = app.append(
      "primary",
      "alpha",
      `[Destination](buzz://message?channel=${later}&id=${target.id})`,
    );
    const link = linkRow(page, message.id).getByRole("link").first();
    await expect(link).toHaveAttribute("aria-disabled", "true");
    // Secondary's next roster read lists the channel.
    app.listChannel("secondary", later);
    app.relay.disconnect("secondary");
    await expect(link).not.toHaveAttribute("aria-disabled", "true");
    await link.press("Enter");
    await expect(communitySwitcher(page, "Secondary")).toBeVisible();
    await expect(page.getByText("Listed after the link").first()).toBeVisible();
  });
});

test.describe("a public channel this community's roster omits", () => {
  const publicChannel = "6f70656e-0000-4000-8000-000000000001";
  test.use({
    openSearch: true,
    channelIds: [...channels, publicChannel],
    // Secondary lists the same channel ID, so the link looks for it there.
    unlistedChannels: { primary: [publicChannel] },
  });

  test("a deep link to it opens here without asking another community", async ({
    page,
    app,
  }) => {
    const root = app.histories.get(`primary/${publicChannel}`)[0];
    await nativeLinks(page);
    await open(page, app);
    await page.evaluate(
      (url) => window.deliverLink(url),
      `buzz://message?channel=${publicChannel}&id=${root.id}`,
    );
    await expect(
      page.getByText("Public conversation root").first(),
    ).toBeVisible();
    await expect(communitySwitcher(page, "Primary")).toBeVisible();
    await expect(
      page.getByText("We couldn’t find this message in your communities"),
    ).toHaveCount(0);
    expect(
      app.report.queries.filter(
        ({ community, filter }) =>
          community === "secondary" && JSON.stringify(filter).includes(root.id),
      ),
    ).toEqual([]);
  });
});

test.describe("a link's menu and Activity", () => {
  test.use({
    productionBroker: true,
    readState: true,
    threadUnread: true,
    historyCounts: { alpha: 2, beta: 1 },
  });

  test("Open link in a message link's menu looks in other communities too", async ({
    page,
    app,
  }) => {
    const target = secondaryMessage(app, "Opened from the menu");
    await open(page, app);
    const message = app.append(
      "primary",
      "alpha",
      `[Menu destination](buzz://message?channel=alpha&id=${target.id})`,
    );
    const link = linkRow(page, message.id).getByRole("link").first();
    await link.focus();
    await link.press("Shift+F10");
    await page
      .getByRole("menu")
      .getByRole("menuitem", { name: "Open link", exact: true })
      .click();
    await expect(communitySwitcher(page, "Secondary")).toBeVisible();
    await expect(page.getByText("Opened from the menu").first()).toBeVisible();
  });

  test("a link in an Activity conversation looks in other communities too", async ({
    page,
    app,
  }) => {
    const target = secondaryMessage(app, "Opened from Activity");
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
    await expect(
      detail.getByRole("textbox", { name: "Reply to thread", exact: true }),
    ).toBeVisible();
    const root = app.histories
      .get("primary/alpha")
      .find((event) => event.content === "Thread root 0");
    const reply = app.append(
      "primary",
      "alpha",
      `[Activity destination](buzz://message?channel=alpha&id=${target.id})`,
      true,
      true,
      root.id,
    );
    const link = detail
      .locator(`[data-message-id="${reply.id}"]`)
      .getByRole("link")
      .first();
    await link.focus();
    await link.press("Enter");
    await expect(communitySwitcher(page, "Secondary")).toBeVisible();
    await expect(page.getByText("Opened from Activity").first()).toBeVisible();
  });
});

test.describe("a withheld link's menu", () => {
  const only = "dd112233-4455-4677-8999-aabbccddeeff";
  test.use({
    channelIds: [...channels, only],
    unlistedChannels: { primary: [only] },
  });

  test("Open link is offered when another community may hold the channel", async ({
    page,
    app,
  }) => {
    const target = secondaryMessage(app, "Withheld here, opened there", only);
    await open(page, app);
    const message = app.append(
      "primary",
      "alpha",
      `[Withheld destination](buzz://message?channel=${only}&id=${target.id})`,
    );
    const link = linkRow(page, message.id).getByRole("link").first();
    await expect(link).not.toHaveAttribute("aria-disabled", "true");
    // It isn't described as one it can't open, either.
    await expect(link).not.toHaveAttribute("aria-description", /Private/);
    await link.focus();
    await link.press("Shift+F10");
    const item = page
      .getByRole("menu")
      .getByRole("menuitem", { name: "Open link", exact: true });
    await expect(item).toBeEnabled();
    await item.click();
    await expect(communitySwitcher(page, "Secondary")).toBeVisible();
    await expect(
      page.getByText("Withheld here, opened there").first(),
    ).toBeVisible();
  });
});

test.describe("a joined community no badge has room for", () => {
  test.use({ productionBroker: true, iconCongestion: 1 });

  test("doesn't hold back a link's miss until the deadline", async ({
    page,
    app,
  }) => {
    const missing = "e".repeat(64);
    const reads = () =>
      app.report.queries
        .filter(({ filter }) => filter.ids?.includes(missing))
        .map(({ community }) => community)
        .sort();
    // Background sessions start in a fixed order.
    await page.addInitScript(() => {
      Math.random = () => 0.5;
    });
    await open(page, app);
    await expect
      .poll(() =>
        app.report.queries.some(
          ({ community, filter }) =>
            community === "secondary" && filter.kinds?.includes(39000),
        ),
      )
      .toBe(true);
    const message = app.append(
      "primary",
      "alpha",
      `[Missing message](buzz://message?channel=alpha&id=${missing})`,
    );
    const link = linkRow(page, message.id).getByRole("link").first();
    await expect(link).toBeVisible();
    await page.clock.install();
    await link.press("Enter");
    await expect
      .poll(reads, { timeout: 4_000 })
      .toEqual(["primary", "secondary"]);
    // Well inside the lookup's 10s deadline.
    await page.clock.runFor(1_000);
    await expect(
      page.getByText("Open Saved 0, then try the link again.", {
        exact: true,
      }),
    ).toBeVisible({ timeout: 1_000 });
  });
});

test.describe("under Inline", () => {
  test.use({
    threadPlacement: "inline",
    productionBroker: true,
    readState: true,
    threadUnread: true,
    historyCounts: { alpha: 20, beta: 1 },
  });

  test("Open link on a reply this community holds reads its thread over the channel the reader is in", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const root = app.histories
      .get("primary/alpha")
      .find((row) => row.content === "Thread root 0");
    const reply = app.append(
      "primary",
      "alpha",
      "Linked inline reply",
      true,
      false,
      root.id,
    );
    await page.locator('button[data-channel-id="beta"]').click();
    await expect(
      page.getByRole("textbox", { name: "Message #Beta", exact: true }),
    ).toBeVisible();
    const message = app.append(
      "primary",
      "beta",
      `See <buzz://message?channel=alpha&id=${reply.id}&thread=${root.id}>`,
    );
    const link = linkRow(page, message.id).getByRole("link").first();
    await link.focus();
    await link.press("Shift+F10");
    await page
      .getByRole("menu")
      .getByRole("menuitem", { name: "Open link", exact: true })
      .click();
    const sheet = page
      .locator("[data-details-sheet-surface]")
      .and(page.getByRole("dialog", { name: "Thread", exact: true }));
    await expect(sheet.getByText("Linked inline reply")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => history.state.buzzNavigationV1.entry.target),
      )
      .toMatchObject({ channelId: "beta", inline: root.id });
    await expect(communitySwitcher(page, "Primary")).toBeVisible();
  });
});

test("a desktop link survives the older Messages visit recovering on reconnect", async ({
  page,
  app,
}) => {
  const target = secondaryMessage(app, "Newer desktop link during reconnect");
  const href = `buzz://message?channel=alpha&id=${target.id}`;
  const startup = "**/api/relay/primary/session";
  let refused = 0;
  let reconnecting = false;
  let reconnectRequest = false;
  let releasePrimary;
  const primaryGate = new Promise((resolve) => {
    releasePrimary = resolve;
  });
  await page.route(startup, async (route) => {
    if (reconnecting) {
      reconnectRequest = true;
      await primaryGate;
      await route.fallback().catch(() => {});
      return;
    }
    refused++;
    // The fixture admits the console errors of startup failures it injected.
    app.report.startupFailures ??= [];
    app.report.startupFailures.push(route.request().url());
    return route.fulfill({ status: 502, json: { error: "Fixture offline" } });
  });
  const { release } = await holdSecondaryRead(page, target.id);
  await nativeLinks(page);
  await page.clock.install();
  const destination = encodeURIComponent(
    JSON.stringify({
      version: 1,
      kind: "page",
      pluginId: "buzz.channels",
      pageId: "channels",
      scope: { viewer: app.viewer, communityOrigin: "https://primary.example" },
    }),
  );

  try {
    await page.goto(`${app.origin}/#buzz=${destination}`);
    await expect.poll(() => refused).toBeGreaterThan(0);
    await page.clock.runFor(16_000);
    await expect(
      page.getByRole("heading", { name: "Can’t connect" }),
    ).toBeVisible();

    // Start the retry and hold its response. The relay backoff can exceed the
    // link's exact-read allowance, so wait out the backoff before delivery.
    reconnecting = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect.poll(() => reconnectRequest, { timeout: 15_000 }).toBe(true);
    await expect(
      page.getByRole("heading", { name: "Can’t connect" }),
    ).toBeVisible();
    await page.evaluate((url) => window.deliverLink(url), href);
    await expect.poll(() => page.evaluate(() => window.takenLinkCount)).toBe(1);
    releasePrimary();
    await expect(
      page.getByRole("heading", { name: "Can’t connect" }),
    ).toHaveCount(0);
    // The older visit has recovered, but the incoming link must still own its
    // intent when the delayed exact read finishes.
  } finally {
    releasePrimary();
    release();
  }

  await expect(communitySwitcher(page, "Secondary")).toBeVisible();
  await expect(linkRow(page, target.id).first()).toBeVisible();
});

test("a missed desktop link does not trap later community switches in Personal space", async ({
  page,
  app,
}) => {
  await nativeLinks(page);
  await open(page, app);
  await selectCommunity(page, "Secondary");
  await expect(composer(page)).toBeVisible();
  await selectCommunity(page, "Primary");
  await expect(composer(page)).toBeVisible();
  await selectCommunity(page, "Personal space");

  await page.evaluate(
    (url) => window.deliverLink(url),
    `buzz://message?channel=alpha&id=${"f".repeat(64)}`,
  );
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  await selectCommunity(page, "Primary");
  await retry.click();
  await expect(
    page.getByText("We couldn’t find this message in your communities", {
      exact: true,
    }),
  ).toBeVisible();
  await selectCommunity(page, "Secondary");
  await expect(composer(page)).toBeVisible();
});

test.describe("a desktop link's notice over Settings", () => {
  const tabKey = (browserName) =>
    browserName === "webkit" && process.platform === "darwin"
      ? "Alt+Tab"
      : "Tab";
  /** Fails the exact reads of `id` in each community while it is listed. */
  async function failReads(page, app, id, failing) {
    await page.route("**/api/relay/*/query", (route) => {
      const community = /\/api\/relay\/([^/]+)\/query/.exec(
        route.request().url(),
      )?.[1];
      if (!failing.has(community) || !route.request().postData()?.includes(id))
        return route.continue();
      // The fixture admits the console errors of failures it injected.
      app.report.startupFailures ??= [];
      app.report.startupFailures.push(route.request().url());
      return route.fulfill({ status: 502, json: { error: "Fixture offline" } });
    });
  }
  /** Delivers a link to `id` while Settings is open, and moves focus from
   * Settings to the notice titled `title` with F6, past its Dismiss. */
  async function reachNotice(page, app, browserName, id, title) {
    await nativeLinks(page);
    await open(page, app);
    await openSettings(page);
    await page.evaluate(
      (url) => window.deliverLink(url),
      `buzz://message?channel=alpha&id=${id}`,
    );
    const notice = page.getByRole("dialog", { name: title });
    // Failed reads give up by the lookup's 10-second deadline at the latest.
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await settingsDialog(page)
      .getByRole("button", { name: "Close Settings", exact: true })
      .focus();
    await page.keyboard.press("F6");
    const card = page.locator("[data-sonner-toast]", { has: notice });
    await expect(card).toBeFocused();
    await page.keyboard.press(tabKey(browserName));
    await expect(
      card.getByRole("button", { name: "Dismiss notification", exact: true }),
    ).toBeFocused();
    await page.keyboard.press(tabKey(browserName));
    return notice;
  }

  test("F6 reaches the community choice, and Enter opens the message there", async ({
    page,
    app,
    browserName,
  }) => {
    const target = secondaryMessage(app, "Chosen over Settings");
    // Primary can't answer, so the choice is the person's.
    await failReads(page, app, target.id, new Set(["primary"]));
    const notice = await reachNotice(
      page,
      app,
      browserName,
      target.id,
      "This message is in Secondary",
    );
    await expect(
      notice.getByRole("button", { name: "Open in Secondary", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(communitySwitcher(page, "Secondary")).toBeVisible();
    await expect(page.getByText("Chosen over Settings").first()).toBeVisible();
    await expect(settingsDialog(page)).toHaveCount(0);
  });

  test("F6 reaches Try again, and Enter finds the message once it can", async ({
    page,
    app,
    browserName,
  }) => {
    const target = secondaryMessage(app, "Retried over Settings");
    const failing = new Set(["primary", "secondary"]);
    await failReads(page, app, target.id, failing);
    const notice = await reachNotice(
      page,
      app,
      browserName,
      target.id,
      "Couldn’t find this message",
    );
    await expect(
      notice.getByRole("button", { name: "Try again", exact: true }),
    ).toBeFocused();
    failing.clear();
    await page.keyboard.press("Enter");
    await expect(communitySwitcher(page, "Secondary")).toBeVisible();
    await expect(page.getByText("Retried over Settings").first()).toBeVisible();
  });
});
