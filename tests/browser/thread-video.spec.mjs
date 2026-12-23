import { hoverMessage } from "./message-actions.mjs";
import { fileURLToPath } from "node:url";
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ developmentReact: true });

// A broken image is visible too.
const expectPoster = (scope) =>
  expect
    .poll(() =>
      scope
        .locator("[data-video-preview] img")
        .evaluate((image) => image.naturalWidth),
    )
    .toBeGreaterThan(0);

test("channel thread hands off to a stable video viewer", async ({
  page,
  app,
}) => {
  await page.route("**/api/relay/primary/media?**", (route) =>
    route.fulfill({
      path: fileURLToPath(
        new URL(
          "../fixtures/message-gallery/assets/sample.mp4",
          import.meta.url,
        ),
      ),
      contentType: "video/mp4",
    }),
  );
  await open(page, app);
  const event = app.append(
    "primary",
    "alpha",
    "Thread video",
    true,
    true,
    undefined,
    undefined,
    [["imeta", "url https://primary.example/media/sample.mp4", "m video/mp4"]],
  );
  const row = page
    .getByRole("region", { name: "Channel message history" })
    .locator(`[data-message-id="${event.id}"]`);
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  await expect(thread.getByText("Thread video", { exact: true })).toBeVisible();
  await expectPoster(thread);
  await thread.locator("[data-video-preview]").hover();
  await expect
    .poll(() => thread.locator("video").evaluate((video) => video.readyState))
    .toBeGreaterThanOrEqual(1);
  await thread.getByRole("button", { name: "Open video fullscreen" }).click();
  const dialog = page.getByRole("dialog", { name: "Video review" });
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toHaveAttribute("data-review-opening");
  await expect(dialog).not.toHaveAttribute("data-review-pending");
  await expect
    .poll(() =>
      dialog
        .locator("video[data-review-media]")
        .evaluate((video) => video.currentTime),
    )
    .toBeGreaterThan(0.5);
  await dialog.getByRole("button", { name: "Close fullscreen viewer" }).click();
  await expect(dialog).toHaveCount(0);
});

test("a cross-origin clip keeps its preview after releasing the player", async ({
  page,
  app,
}) => {
  const url = "https://clips.example/preview.mp4";
  await page.route(url, (route) =>
    route.fulfill({
      path: fileURLToPath(
        new URL(
          "../fixtures/message-gallery/assets/sample.mp4",
          import.meta.url,
        ),
      ),
      contentType: "video/mp4",
    }),
  );
  await open(page, app);
  await page.mouse.move(0, 0);
  const clip = app.append(
    "primary",
    "alpha",
    "External clip",
    true,
    true,
    undefined,
    undefined,
    [["imeta", `url ${url}`, "m video/mp4", "dim 320x180"]],
  );
  const tile = page.locator(
    `[data-message-id="${clip.id}"] [data-video-preview]`,
  );
  await expect(tile.locator("img, canvas")).toBeVisible();
  await expect(tile.locator("video")).not.toHaveAttribute("src");
  await tile.hover();
  await tile.getByRole("button", { name: "Play video", exact: true }).click();
  await expect
    .poll(() => tile.locator("video").evaluate((video) => video.currentTime))
    .toBeGreaterThan(0.2);
});

// Hold speculative reads open. Choosing a clip should still play it, even
// if the browser has not loaded a single poster in the grid.
test("plays past stalled previews through the last clip of a gallery", async ({
  page,
  app,
}) => {
  const held = Promise.withResolvers();
  const selected = Promise.withResolvers();
  const reads = new Set();
  const path = fileURLToPath(
    new URL("../fixtures/message-gallery/assets/sample.mp4", import.meta.url),
  );
  await page.route("**/api/relay/primary/media?**", async (route) => {
    const url = new URL(route.request().url()).searchParams.get("url");
    reads.add(url);
    if (url.endsWith("clip-4.mp4")) await selected.promise;
    else if (!url.endsWith("clip-5.mp4") && !url.endsWith("clip-6.mp4"))
      await held.promise;
    await route.fulfill({ path, contentType: "video/mp4" });
  });
  await open(page, app);
  const root = app.append("primary", "alpha", "Clips", true);
  const video = (name) => [
    "imeta",
    `url https://primary.example/media/${name}.mp4`,
    "m video/mp4",
    "dim 320x180",
  ];
  for (let i = 0; i < 8; i++)
    app.append(
      "primary",
      "alpha",
      `Reply ${i}`,
      false,
      true,
      root.id,
      undefined,
      [video(`reply-${i}`)],
    );
  app.append(
    "primary",
    "alpha",
    "Six more",
    false,
    true,
    root.id,
    undefined,
    Array.from({ length: 6 }, (_, i) => video(`clip-${i + 1}`)),
  );
  const row = page
    .getByRole("region", { name: "Channel message history" })
    .locator(`[data-message-id="${root.id}"]`);
  try {
    await hoverMessage(row);
    await row.getByRole("button", { name: "Reply", exact: true }).click();
    const thread = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const more = thread.getByRole("link", { name: /^View all 6/ });
    // The reply button can end up over a tile when the drawer opens.
    // A hovered video requests playback separately from speculative reads.
    await page.mouse.move(0, 0);
    await more.scrollIntoViewIfNeeded();
    await expect.poll(() => reads.size).toBeGreaterThan(0);
    // Virtualization can cancel a read to make room for another as we
    // scroll. Only the previews still loading count toward the budget.
    const previews = thread.locator("video[src]");
    await expect(previews).toHaveCount(3);
    await more.click();
    const dialog = page.getByRole("dialog", { name: "Video review" });
    const shown = dialog.locator("video[data-review-media]");
    const waiting = dialog
      .getByRole("status")
      .filter({ hasText: /loading video/i });
    await expect(waiting).toBeVisible();
    selected.resolve();
    for (let index = 4; index <= 6; index++) {
      if (index > 4)
        await dialog.getByRole("button", { name: "Next media" }).click();
      await expect(shown).toHaveAttribute(
        "src",
        new RegExp(`clip-${index}\\.mp4`),
      );
      await expect
        .poll(() => shown.evaluate((v) => v.currentTime))
        .toBeGreaterThan(0.2);
      await expect(waiting).toHaveCount(0);
      if (index === 4) {
        await shown.hover();
        await dialog
          .locator("[data-video-controls][data-review-chrome]")
          .getByRole("button", { name: "Playback speed: 1x" })
          .click();
        await page.getByRole("menuitemradio", { name: "1.5x" }).click();
      }
      await expect.poll(() => shown.evaluate((v) => v.playbackRate)).toBe(1.5);
    }
  } finally {
    selected.resolve();
    held.resolve();
  }
});

test.describe("public channel preview", () => {
  test.use({ openSearch: true, productionBroker: true });

  test("keeps a thread reply video open without joining the channel", async ({
    page,
    app,
  }) => {
    await page.route("**/api/relay/primary/media?**", (route) =>
      route.fulfill({
        path: fileURLToPath(
          new URL(
            "../fixtures/message-gallery/assets/sample.mp4",
            import.meta.url,
          ),
        ),
        contentType: "video/mp4",
      }),
    );
    const root = app.searchTarget.tags.find(([key]) => key === "e")[1];
    app.append(
      "primary",
      app.openChannelId,
      "Public thread video",
      false,
      false,
      root,
      undefined,
      [
        [
          "imeta",
          "url https://primary.example/media/sample.mp4",
          "m video/mp4",
        ],
      ],
    );
    await page.goto(app.origin);
    await page
      .getByRole("button", { name: "Search Buzz", exact: true })
      .click();
    await page
      .getByRole("combobox", { name: "Search Buzz" })
      .fill("crew-search");
    await page
      .getByRole("option", { name: /crew-search exact public reply/ })
      .click();
    await expect(page.getByText("Join channel to send messages")).toHaveCount(
      2,
    );
    const thread = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    await expect(
      thread.getByText("Public thread video", { exact: true }),
    ).toBeVisible();
    await expectPoster(thread);
    await thread.locator("[data-video-preview]").hover();
    await thread.getByRole("button", { name: "Open video fullscreen" }).click();
    const dialog = page.getByRole("dialog", { name: "Video review" });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toHaveAttribute("data-review-opening");
    await expect
      .poll(() =>
        dialog
          .locator("video[data-review-media]")
          .evaluate((video) => video.currentTime),
      )
      .toBeGreaterThan(0.5);
    await dialog
      .getByRole("button", { name: "Close fullscreen viewer" })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(
      thread.getByRole("textbox", { name: "Reply to thread", exact: true }),
    ).toHaveCount(0);
    await expect(
      thread.getByRole("button", { name: "Join", exact: true }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("complementary", { name: "Sidebar", exact: true })
        .getByRole("button", { name: "open", exact: true }),
    ).toHaveCount(0);
  });
});
