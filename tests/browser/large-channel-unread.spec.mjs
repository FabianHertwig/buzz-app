import { test, expect } from "./fixture.mjs";
import { open, settle } from "./timeline.mjs";
import { readJournal } from "./reading.mjs";

const channelId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
test.use({
  productionBroker: true,
  channelLifecycle: true,
  lifecycleRole: "guest",
  readState: true,
  channelIds: [channelId, "beta"],
  channelNames: { [channelId]: "Alpha" },
  historyCounts: { [channelId]: 1, beta: 1 },
  sessionMembers: {
    "11111111-1111-4111-8111-111111111111": Array.from(
      { length: 2999 },
      (_, i) => (i + 1).toString(16).padStart(64, "0"),
    ),
  },
});

// Browser boundary: real guest-channel opening, focused timeline dwell, durable
// IndexedDB read intent and the sidebar badge. The 3,000-member roster protects
// the reported scale; the post predates the viewer's signed membership.
for (const entry of ["sidebar", "search"]) {
  test(`opening a joined guest channel from ${entry} reads its welcome post`, async ({
    page,
    app,
  }) => {
    const id = "11111111-1111-4111-8111-111111111111";
    const post = app.signRelay({
      kind: 9,
      tags: [["h", id]],
      content: "Welcome to the announcements channel",
      created_at: 1699999900,
    });
    const earlier = Array.from({ length: 20 }, (_, i) =>
      app.signRelay({
        kind: 9,
        tags: [["h", id]],
        content: `Announcement ${i}`,
        created_at: post.created_at - 20 + i,
      }),
    );
    app.histories.set(`primary/${id}`, [...earlier, post]);
    if (entry === "search")
      await page.emulateMedia({ reducedMotion: "no-preference" });
    await open(page, app, { cold: true });
    const channel = page.getByRole("button", { name: /^Lifecycle channel/ });
    await expect(channel.locator("[data-channel-unread]")).toHaveCount(1);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let requested = false;
    await page.route("**/query", async (route) => {
      const filters = route.request().postDataJSON();
      // Let Search preview the head. Its dialog hands focus to the history
      // container while the timeline is still waiting for the older page.
      if (
        filters.some(
          (filter) =>
            filter.top_level &&
            filter["#h"]?.includes(id) &&
            (entry === "sidebar" || filter.until !== undefined),
        )
      ) {
        requested = true;
        await gate;
      }
      await route.continue();
    });
    try {
      if (entry === "sidebar") await channel.click();
      else {
        await page
          .getByRole("button", { name: "Search Buzz", exact: true })
          .click();
        const search = page.getByRole("dialog", {
          name: "Search Buzz",
          exact: true,
        });
        await search
          .getByRole("combobox", { name: "Search Buzz" })
          .fill("Lifecycle channel");
        const result = search.getByRole("option", {
          name: /Lifecycle channel/,
        });
        await result.hover();
        await expect(
          search.getByText(post.content, { exact: true }).last(),
        ).toBeVisible();
        await result.click();
        await expect(search).toHaveCount(0);
      }
      await expect.poll(() => requested).toBe(true);
      if (entry === "sidebar")
        await expect(
          page.getByRole("status").filter({ hasText: "Loading messages…" }),
        ).toBeVisible();
    } finally {
      release();
    }
    await expect(
      page.getByRole("region", { name: "Read-only channel" }),
    ).toBeVisible();
    await settle(page);
    await expect(
      page.getByRole("region", { name: "Channel message history" }),
    ).toBeFocused();
    await expect
      .poll(async () => (await readJournal(page))?.state.frontiers[id])
      .toBe(post.created_at);
    await expect(channel.locator("[data-channel-unread]")).toHaveCount(0);
  });
}
