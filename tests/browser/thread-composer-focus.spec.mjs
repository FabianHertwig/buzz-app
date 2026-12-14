import { test, expect } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { activate, clickRow, frames, open, virtuaIdle } from "./timeline.mjs";

test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  pluginFixtures: true,
  companionFixture: true,
  enabledPlugins: ["fixture.side-panel"],
  video: "on",
  historyCounts: { alpha: 20, beta: 1 },
});

// Native focus, the sheet's inert handoff, and Enter's recipient need a browser.
for (const colorScheme of ["light", "dark"]) {
  test.describe(`inline reveal (${colorScheme})`, () => {
    test.use({ threadPlacement: "inline", colorScheme });

    for (const choice of [
      "untouched",
      "keyboard",
      "pointer",
      "focus only",
      "keyboard across openings",
    ]) {
      test(`preserves ${choice} focus through a held reveal`, async ({
        page,
        app,
      }, testInfo) => {
        await open(page, app);
        if (choice === "pointer")
          await page
            .getByRole("button", {
              name: "Toggle side panel fixture",
              exact: true,
            })
            .click();
        const root = app.histories
          .get("primary/alpha")
          .find((row) => row.content === "Thread root 0");
        let release;
        let started;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        const pending = new Promise((resolve) => {
          started = resolve;
        });
        await page.route("**/api/relay/primary/query", async (route) => {
          if (
            route
              .request()
              .postDataJSON()
              .some(
                (filter) =>
                  filter.thread_window && filter["#e"]?.includes(root.id),
              )
          ) {
            started();
            await held;
          }
          await route.continue().catch(() => {});
        });
        try {
          await clickRow(
            page,
            page
              .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
              .getByRole("button", { name: /^View thread:/ }),
          );
          await pending;
          const sheet = page.getByRole("dialog", {
            name: "Thread",
            exact: true,
          });
          await expect(sheet).toBeVisible();
          await expect(sheet).not.toHaveAttribute("data-revealed");
          const reply = sheet.locator(
            '[role="textbox"][aria-label="Reply to thread"]',
          );
          let target = reply;
          if (choice === "keyboard" || choice === "keyboard across openings") {
            await sheet
              .getByRole("button", { name: "Move to side panel", exact: true })
              .focus();
            await page.keyboard.press("Tab");
            target = sheet.getByRole("button", { name: "Close", exact: true });
            if (choice === "keyboard across openings") {
              await expect(target).toBeFocused();
              // With no control left focused, only the sheet remembers the key.
              await target.blur();
              target = page.locator("body");
              const changed = await page.evaluate(() => {
                const nav = window.fixtureNavigation;
                const { attempt, entry } = nav.snapshot();
                void nav.open(entry.target);
                return nav.snapshot().attempt.id !== attempt.id;
              });
              expect(changed).toBe(true);
              await frames(page);
              await expect(sheet).not.toHaveAttribute("data-revealed");
            }
          } else if (choice === "pointer") {
            target = page.getByRole("textbox", {
              name: "Link to open from the panel",
              exact: true,
            });
            await target.click();
            await target.fill("buzz://channel/beta");
          } else if (choice === "focus only") {
            target = page.getByRole("button", {
              name: "Your profile",
              exact: true,
            });
            await target.focus();
          }
          if (choice !== "untouched") await expect(target).toBeFocused();
          await target.evaluate((element) => {
            document.addEventListener(
              "keydown",
              (event) => {
                if (event.key !== "Enter") return;
                document.documentElement.dataset.enterRecipient =
                  event.target === element ? "chosen" : "other";
                document.documentElement.dataset.enterTarget = JSON.stringify({
                  tag: event.target.tagName,
                  role: event.target.getAttribute("role"),
                  label: event.target.getAttribute("aria-label"),
                });
              },
              { once: true, capture: true },
            );
          });
          release();
          await expect(sheet).toHaveAttribute("data-revealed", "");
          // The handoff is queued by reveal; drain its commit and passive effects.
          await frames(page);
          await page.screenshot({ path: testInfo.outputPath("revealed.png") });
          await page.keyboard.press("Enter");
          await testInfo.attach("enter-dispatch.json", {
            body: await page.locator("html").getAttribute("data-enter-target"),
            contentType: "application/json",
          });
          await expect(page.locator("html")).toHaveAttribute(
            "data-enter-recipient",
            "chosen",
          );
          if (choice === "untouched") {
            await page.keyboard.type("Saved inline draft");
            await page.keyboard.press("Escape");
            await expect(sheet).toHaveCount(0);
            await page.setViewportSize({ width: 900, height: 950 });
            await page.evaluate(() => {
              document.documentElement.style.fontSize = "125%";
            });
            await clickRow(
              page,
              page
                .locator(
                  `[data-channel-timeline] [data-message-id="${root.id}"]`,
                )
                .getByRole("button", { name: /^View thread:/ }),
            );
            await expect(reply).toBeFocused();
            await expect(reply).toHaveText("Saved inline draft");
            // Explicit reply actions still own focus after an opening's default expires.
            const row = sheet.locator(`[data-message-id="${root.id}"]`);
            await hoverMessage(row);
            await row
              .getByRole("button", { name: "Reply", exact: true })
              .click();
            await expect(reply).toBeFocused();
            await expect(reply).toHaveText("Saved inline draft");
            await page.keyboard.press("Escape");
            await expect(sheet).toHaveCount(0);
            await page.locator('button[data-channel-id="beta"]').click();
            await expect(
              page.getByRole("textbox", { name: "Message #Beta", exact: true }),
            ).toBeFocused();
            // The channel's own automatic composer handoff is not user input.
            await page.evaluate(
              (id) =>
                window.fixtureNavigation.open(
                  {
                    version: 1,
                    kind: "conversation",
                    scope: history.state.buzzNavigationV1.entry.target.scope,
                    channelId: "alpha",
                    inline: id,
                  },
                  { focus: "composer" },
                ),
              root.id,
            );
            await expect(reply).toBeFocused();
            await expect(reply).toHaveText("Saved inline draft");
          }
        } finally {
          release();
        }
      });
    }
  });
}

// Browser-only: prove opener → retained portal → native editor focus, including
// pointer tab selection and the main pane's inert transition.
for (const pane of ["side", "main"]) {
  test(`opening and reopening a ${pane} thread resumes typing`, async ({
    page,
    app,
  }) => {
    await page.addInitScript(
      (pane) => localStorage.setItem("buzz-thread-placement.v1", pane),
      pane,
    );
    await open(page, app);
    const roots = app.histories
      .get("primary/alpha")
      .filter((row) => row.content.startsWith("Thread root"));
    const main = page.locator("[data-main-workspace]");
    const host = page.locator(
      pane === "main" ? "[data-main-workspace]" : "[data-panel-workspace]",
    );
    const reply = host.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    const tab = (root) =>
      host.locator(`[role="tab"][data-tab-value="thread:alpha:${root.id}"]`);
    const showConversation = async () => {
      const conversationTab = main.getByRole("tab", {
        name: "Alpha",
        exact: true,
      });
      if (pane === "main" && (await conversationTab.count()))
        await conversationTab.click();
    };
    const openThread = async (root, keyboard = false) => {
      await showConversation();
      const trigger = page
        .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
        .getByRole("button", { name: /^View thread:/ });
      if (keyboard) await activate(trigger);
      else await clickRow(page, trigger);
      await expect(reply).toBeFocused();
    };
    await openThread(roots[0]);
    await page.keyboard.type("First thread draft");
    await expect(reply).toHaveText("First thread draft");
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
    const selection = () =>
      reply.evaluate((editor) => [editor.selectionStart, editor.selectionEnd]);
    await expect.poll(selection).toEqual([12, 12]);
    await openThread(roots[1], true);
    await page.keyboard.type("Second thread draft");
    await expect(reply).toHaveText("Second thread draft");
    await tab(roots[0]).click();
    await expect(reply).toBeFocused();
    await expect(reply).toHaveText("First thread draft");
    await expect.poll(selection).toEqual([12, 12]);
    await openThread(roots[1]);
    await expect(reply).toHaveText("Second thread draft");
    // Reopen the selected thread too, without relying on a selection change.
    await openThread(roots[1], true);
    await expect(reply).toHaveText("Second thread draft");
    await expect(
      host.locator('[role="tab"][data-tab-value^="thread:"]'),
    ).toHaveCount(2);
    await openThread(roots[0]);
    await expect.poll(selection).toEqual([12, 12]);
    await page.keyboard.type("X");
    await expect(reply).toHaveText("First threadX draft");
    // Reopening the selected thread also keeps its existing caret.
    await openThread(roots[0], true);
    await expect.poll(selection).toEqual([13, 13]);
  });
}

// Beta has never been opened, so its root cannot seed the reply editor from the
// timeline cache. Hold its read until a real gesture cancels the focus request.
for (const owner of [undefined, "page draft", "menu", "dialog"]) {
  test(`a late-mounted thread ${owner ? `preserves a later ${owner}` : "focuses its reply composer"}`, async ({
    page,
    app,
  }) => {
    await open(page, app, { cold: true });
    const root = app.histories.get("primary/beta")[0];
    let release;
    let started;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const pending = new Promise((resolve) => {
      started = resolve;
    });
    await page.route("**/api/relay/primary/query", async (route) => {
      if (
        route
          .request()
          .postDataJSON()
          .some((filter) => filter.ids?.includes(root.id))
      ) {
        started();
        await held;
      }
      await route.continue().catch(() => {});
    });
    try {
      await page.evaluate(
        (threadId) =>
          window.fixtureNavigation.open({
            version: 1,
            kind: "page",
            pluginId: "fixture.session",
            pageId: "thread-focus",
            route: { version: 1, params: threadId },
          }),
        root.id,
      );
      await page
        .getByRole("button", { name: "Open cold thread", exact: true })
        .click();
      await pending;
      // This is the late-mount boundary: neither cached history nor preview
      // has made an editor available to consume the opening's focus request.
      const reply = page.locator(
        '[aria-label="Reply to thread"][role="textbox"]',
      );
      await expect(reply).toHaveCount(0);
      let target;
      if (owner === "page draft") {
        target = page.getByRole("textbox", {
          name: "Page draft",
          exact: true,
        });
        await target.click();
        await page.keyboard.type("Keep my main draft");
      } else if (owner === "menu") {
        await page
          .getByRole("button", { name: "Your profile", exact: true })
          .click();
        target = page.getByRole("menuitem", { name: "Settings", exact: true });
        await target.focus();
      } else if (owner === "dialog") {
        await page
          .getByRole("button", { name: "Search Buzz", exact: true })
          .click();
        target = page.getByRole("combobox", {
          name: "Search Buzz",
          exact: true,
        });
        await expect(target).toBeFocused();
      }
      release();
      // The dialog correctly hides the workspace from the accessibility tree;
      // observe the retained editor DOM as the read-completion barrier.
      await expect(reply).toHaveCount(1);
      await expect(target ?? reply).toBeFocused();
      if (owner === "page draft")
        await expect(target).toHaveValue("Keep my main draft");
    } finally {
      release();
    }
  });
}

test("a link to a specific reply reveals it without focusing the composer", async ({
  page,
  app,
}) => {
  await open(page, app);
  const root = app.histories
    .get("primary/alpha")
    .find((row) => row.content === "Thread root 0");
  const target = app.reply(root.id, false, false);
  const message = app.append(
    "primary",
    "alpha",
    `<buzz://message?channel=alpha&id=${target.id}>`,
  );
  const link = page
    .locator(`[data-channel-timeline] [data-message-id="${message.id}"]`)
    .getByRole("link", { name: "Alice Fixture in #Alpha", exact: true });
  const thread = page.getByRole("region", {
    name: "Thread messages",
    exact: true,
  });
  const reply = page.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  // The appended row measures, and its link resolves the reply's byline, after
  // it mounts; the timeline follows both. A click before then retries through
  // forced scroll alignments, and a forced scroll whose event lands between
  // press and release starts Virtua's pointer-event hold, so the release misses
  // the link and the click opens nothing. Wait for the settled row.
  await expect(link).toBeVisible();
  await virtuaIdle(page);
  // Check both normal navigation and the link menu's workspace-local opener.
  for (const menu of [false, true]) {
    if (menu) {
      await link.click({ button: "right" });
      await page
        .getByRole("menuitem", { name: "Open link", exact: true })
        .click();
    } else await link.click();
    const row = thread.locator(`[data-message-id="${target.id}"]`);
    await expect(row).toBeInViewport();
    await expect(reply).toBeVisible();
    await expect(reply).not.toBeFocused();
  }
});
