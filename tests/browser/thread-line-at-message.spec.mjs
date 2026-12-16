import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { holdReadingFocus, releaseReadingFocus } from "./reading.mjs";

// An opening at a message, from Activity, lands on that message and still
// marks where unread starts, whether the thread opens in a tab or inline.
test.describe.configure({ mode: "parallel" });

test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  threadUnreadJoined: true,
  threadUnreadMentions: true,
  historyCounts: { alpha: 20, beta: 1 },
  largeSidebar: true,
  pluginFixtures: true,
});

// Opens alpha's broadcast thread at "Broadcast descendant", a mention in a
// collapsed subthread, from its Activity row.
async function openMention(page, app, placement) {
  await page.clock.install();
  await holdReadingFocus(page);
  await open(page, app, { cold: true });
  const rootId = app.histories
    .get("primary/alpha")
    .find((row) => row.content === "Broadcast reply")
    .tags.find(([name]) => name === "e")[1]
    .toLowerCase();
  const unread = () =>
    page.evaluate(
      (rootId) =>
        window.fixtureRelay.snapshot().session.unread.snapshot({
          kind: "thread",
          channelId: "alpha",
          rootId,
        }).observedCount,
      rootId,
    );
  await expect.poll(unread).toBeGreaterThan(0);
  await page.locator('button[data-channel-id="alpha"]').hover();
  const item = page
    .getByRole("dialog", { name: "Activity in Alpha" })
    .getByRole("button", { name: /Open unread thread from/ })
    .filter({ hasText: "Broadcast descendant" });
  await releaseReadingFocus(page);
  await item.click();
  const panel =
    placement === "inline"
      ? page.getByRole("dialog", { name: "Thread", exact: true })
      : page.getByRole("complementary", { name: "Thread", exact: true });
  return {
    unread,
    mention: panel.getByText("Broadcast descendant", { exact: true }),
    line: panel.getByRole("separator", { name: "New messages" }),
  };
}

for (const placement of ["side", "inline"])
  test.describe(`${placement} thread`, () => {
    test.use({ threadPlacement: placement });

    test("an Activity mention opens at the mention with the line marking unread", async ({
      page,
      app,
    }) => {
      const { mention, line, unread } = await openMention(page, app, placement);
      await expect(mention).toBeInViewport();
      await expect(line).toBeAttached();
      await page.clock.runFor(1000);
      await expect.poll(unread).toBe(0);
    });
  });
