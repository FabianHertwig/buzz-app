import { fileURLToPath } from "node:url";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { expect, test } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { openPage } from "./navigation.mjs";
import {
  populateThread,
  THREAD_CHANNEL,
  threadHistory,
} from "./perf/thread-corpus.mjs";
import { settle, virtuaIdle, walkRows, wheel } from "./timeline.mjs";

const MAX_BOUNDED_TOP_LEVEL = 60;

test.use({
  productionBroker: true,
  readState: true,
  inboxThreadWindow: true,
  channelIds: ["alpha", THREAD_CHANNEL],
  channelNames: { [THREAD_CHANNEL]: "Long thread" },
  historyCounts: { alpha: 1, [THREAD_CHANNEL]: 0 },
});

function expectNoThreadErrors(app) {
  expect(
    app.report.errors.filter((message) => /ResizeObserver loop/i.test(message)),
    "no ResizeObserver loop page errors",
  ).toEqual([]);
  expect(
    app.report.consoleErrors.filter((message) =>
      /ResizeObserver loop/i.test(message),
    ),
    "no ResizeObserver loop console errors",
  ).toEqual([]);
  expect(app.report.consoleErrors, "no console errors").toEqual([]);
}

function topLevelReplyIds(replies) {
  return replies
    .filter(
      (event) =>
        !event.tags.some(
          ([key, , , marker]) => key === "e" && marker === "root",
        ),
    )
    .map((event) => event.id);
}

async function openLongThread(
  page,
  app,
  { replies = 200, mutateReplies } = {},
) {
  const root = populateThread(app, { replies });
  const extra = mutateReplies?.(app.inboxWindow);
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await page.locator(`button[data-channel-id="${THREAD_CHANNEL}"]`).click();
  const channelTimeline = page.locator(
    `section[data-channel-timeline="${THREAD_CHANNEL}"]`,
  );
  const rootRow = channelTimeline.locator(`[data-message-id="${root.id}"]`);
  await expect(rootRow).toBeVisible();
  await virtuaIdle(page, channelTimeline);
  await hoverMessage(rootRow);
  const replyButton = page
    .locator('[role="group"][aria-label="Message actions"]:popover-open')
    .getByRole("button", { name: "Reply", exact: true });
  await expect(replyButton).toBeVisible();
  await replyButton.click();

  const scroller = page.getByRole("region", {
    name: "Thread messages",
    exact: true,
  });
  await expect(scroller).not.toHaveAttribute("data-positioning");
  await expect
    .poll(() => threadHistory(app, root).complete, {
      message: "relay served every page of the thread",
    })
    .toBe(true);
  await expect(
    scroller.locator(`[data-message-id="${app.inboxWindow.replies[0].id}"]`),
  ).toBeInViewport();
  await settle(page, scroller);
  return {
    root,
    scroller,
    topLevelIds: topLevelReplyIds(app.inboxWindow.replies),
    extra,
  };
}

async function jumpToBottom(page, scroller, latestId) {
  const jump = scroller.locator("[data-jump-to-latest]");
  if (await jump.isVisible()) {
    await jump.click();
  } else {
    await scroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
  }
  await expect(
    scroller.locator(`[data-message-id="${latestId}"]`),
  ).toBeInViewport();
  await expect
    .poll(() =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThan(4);
  await expect(scroller).not.toHaveAttribute("data-jump-visible");
  await settle(page, scroller);
}

test("bounded DOM on a 200-reply thread, gapless scrolling, and direct Jump to latest", async ({
  page,
  app,
}) => {
  const { root, scroller, topLevelIds } = await openLongThread(page, app, {
    replies: 200,
  });
  const latestId = app.inboxWindow.replies.at(-1).id;
  const mountedRows = scroller.locator("ol [data-message-id]");
  const expectBoundedMountedRows = async () => {
    const count = await mountedRows.count();
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(MAX_BOUNDED_TOP_LEVEL);
  };

  await expectBoundedMountedRows();

  // Real wheel input advances through replies while keeping mounted rows bounded.
  const beforeWheelTop = await scroller.evaluate((el) => el.scrollTop);
  await scroller.hover();
  await wheel(page, 600, scroller);
  const afterWheelTop = await scroller.evaluate((el) => el.scrollTop);
  expect(afterWheelTop).toBeGreaterThan(beforeWheelTop);
  await expectBoundedMountedRows();

  // Walking from top to bottom reaches every top-level reply in display order
  // with zero gaps or duplicates while mounted rows stay bounded at the bottom.
  await walkRows(scroller, topLevelIds, "ol [data-message-id]");
  await expectBoundedMountedRows();

  // Far Jump to latest (> 2 viewports away): jumps directly into following.
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(page, scroller);
  const beforeFar = await scroller.evaluate((el) => ({
    remaining: el.scrollHeight - el.clientHeight - el.scrollTop,
    clientHeight: el.clientHeight,
  }));
  expect(beforeFar.remaining).toBeGreaterThan(2 * beforeFar.clientHeight);

  await scroller.locator("[data-jump-to-latest]").click();
  await expect(
    scroller.locator(`[data-message-id="${latestId}"]`),
  ).toBeInViewport();
  await expect
    .poll(() =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThan(4);
  await settle(page, scroller);
  await expect(scroller).not.toHaveAttribute("data-jump-visible");

  // Near Jump to latest (~1 viewport away): also jumps directly into following.
  const nearTargetDistance = await scroller.evaluate((el) =>
    Math.round(el.clientHeight * 1.0),
  );
  await scroller.evaluate((el, dist) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - dist);
  }, nearTargetDistance);
  await settle(page, scroller);
  const beforeNearRemaining = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  expect(beforeNearRemaining).toBeGreaterThanOrEqual(80);
  await expect(scroller.locator("[data-jump-to-latest]")).toBeVisible();

  await scroller.locator("[data-jump-to-latest]").click();
  await expect
    .poll(() =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThan(4);
  await expect(scroller).not.toHaveAttribute("data-jump-visible");
  await expect(
    scroller.locator(`[data-message-id="${latestId}"]`),
  ).toBeInViewport();
  await settle(page, scroller);

  // Pure proximity (< 80px): nudging up 40px stays in following without snapping
  // back while idle, and scrolls to the bottom when a live reply arrives.
  const beforeNudge = await scroller.evaluate((el) => el.scrollTop);
  await scroller.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 40);
  });
  await settle(page, scroller);
  await expect(scroller).not.toHaveAttribute("data-jump-visible");
  const nudgedRemaining = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  expect(nudgedRemaining).toBeGreaterThanOrEqual(35);
  expect(nudgedRemaining).toBeLessThan(80);
  expect(beforeNudge).toBeGreaterThan(0);

  const arrived = app.reply(root.id);
  await expect(
    scroller.locator(`[data-message-id="${arrived.id}"]`),
  ).toBeInViewport();
  await expect
    .poll(() =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThan(4);
  await expect(scroller).not.toHaveAttribute("data-jump-visible");

  // Scrolling >= 80px above bottom leaves following and shows Jump to latest.
  await scroller.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 120);
  });
  await settle(page, scroller);
  await expect(scroller).toHaveAttribute("data-jump-visible", "");
  const whileReading = app.reply(root.id);
  await expect(
    scroller.getByRole("button", { name: "1 new message", exact: true }),
  ).toBeVisible();
  expect(whileReading.id).toBeTruthy();

  expectNoThreadErrors(app);
});

test("offscreen focus hold keeps focused row mounted until focus leaves", async ({
  page,
  app,
}) => {
  const {
    root,
    scroller,
    topLevelIds,
    extra: ownReply,
  } = await openLongThread(page, app, {
    replies: 199,
    mutateReplies: ({ root }) => app.reply(root.id, true, false),
  });
  expect(topLevelIds.at(-1)).toBe(ownReply.id);
  const prevId = topLevelIds.at(-2);
  const prev2Id = topLevelIds.at(-3);
  const firstId = topLevelIds[0];
  const secondId = topLevelIds[1];
  await jumpToBottom(page, scroller, ownReply.id);

  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const composer = thread.getByRole("textbox", { name: "Reply to thread" });
  await composer.click();
  await expect(composer).toBeFocused();

  // At the bottom, plain ArrowUp selects/focuses the newest reply row.
  await page.keyboard.press("ArrowUp");
  const ownRow = scroller.locator(`[data-message-id="${ownReply.id}"]`);
  const prevRow = scroller.locator(`[data-message-id="${prevId}"]`);
  const prev2Row = scroller.locator(`[data-message-id="${prev2Id}"]`);
  const rowHasFocus = (row) =>
    row.evaluate((node) => node.contains(document.activeElement));
  await expect.poll(() => rowHasFocus(ownRow)).toBe(true);

  // Scroll far up (> 3000px away, well past overscan): focused row stays mounted & active.
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(page, scroller);
  const distanceFromBottom = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  expect(distanceFromBottom).toBeGreaterThan(3000);
  await expect(ownRow).toHaveCount(1);
  expect(await rowHasFocus(ownRow)).toBe(true);

  // Pressing ArrowUp across the gap selects the immediately preceding reply
  // rather than jumping into the distant top window; a rapid second ArrowUp
  // steps directly to the reply before that.
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => rowHasFocus(prevRow)).toBe(true);
  await expect(prevRow).toBeInViewport();
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => rowHasFocus(prev2Row)).toBe(true);
  await expect(prev2Row).toBeInViewport();

  // ArrowDown back to the newest reply should resume following live replies.
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => rowHasFocus(prevRow)).toBe(true);
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => rowHasFocus(ownRow)).toBe(true);
  const peer = app.reply(root.id);
  const peerRow = scroller.locator(`[data-message-id="${peer.id}"]`);
  await expect(peerRow).toHaveCount(1);
  await settle(page, scroller);
  await expect(peerRow).toBeInViewport();
  await expect(scroller).not.toHaveAttribute("data-jump-visible");

  // Scroll back to the top. Once focus leaves, the held rows can unmount.
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(page, scroller);
  await expect(ownRow).toHaveCount(1);
  await expect(prevRow).toHaveCount(1);

  await composer.click();
  await expect(composer).toBeFocused();
  await settle(page, scroller);
  await expect(ownRow).toHaveCount(0);
  await expect(prevRow).toHaveCount(0);

  // Enter the visible replies without jumping to a buffered row or editing.
  const beforeUp = await scroller.evaluate((el) => el.scrollTop);
  await page.keyboard.press("ArrowUp");
  await settle(page, scroller);
  await expect(
    scroller.locator("ol [data-message-id] :focus"),
  ).toBeInViewport();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(beforeUp);
  await expect(
    thread.getByRole("textbox", { name: "Edit message" }),
  ).toHaveCount(0);

  // Symmetric ArrowDown across a gap: focus the root, scroll far to the bottom,
  // and step Down into the true first and second replies without skipping.
  const rootRow = scroller.locator(`[data-message-id="${root.id}"]`);
  const firstRow = scroller.locator(`[data-message-id="${firstId}"]`);
  const secondRow = scroller.locator(`[data-message-id="${secondId}"]`);
  await rootRow.evaluate((node) => {
    const target = node.querySelector(":scope > [data-layout]") ?? node;
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  });
  await expect.poll(() => rowHasFocus(rootRow)).toBe(true);
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await settle(page, scroller);
  const distanceFromTop = await scroller.evaluate((el) => el.scrollTop);
  expect(distanceFromTop).toBeGreaterThan(3000);
  await expect(firstRow).toHaveCount(1);

  await page.keyboard.press("ArrowDown");
  await expect.poll(() => rowHasFocus(firstRow)).toBe(true);
  await expect(firstRow).toBeInViewport();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => rowHasFocus(secondRow)).toBe(true);
  await expect(secondRow).toBeInViewport();

  expectNoThreadErrors(app);
});

test("Up in an empty composer leaves the newest reply's branch collapsed", async ({
  page,
  app,
}) => {
  const { scroller, topLevelIds } = await openLongThread(page, app, {
    replies: 31,
    mutateReplies: ({ root, replies, channelId }) => {
      const tomorrow = replies.at(-1).created_at + 86400;
      const post = (text, parent, time) =>
        app.append(
          "primary",
          channelId,
          text,
          false,
          false,
          root.id,
          parent,
          [],
          time,
        );
      const parent = post("Next day", root.id, tomorrow);
      replies.push(parent, post("Nested reply", parent.id, tomorrow + 1));
    },
  });
  const parentId = topLevelIds.at(-1);
  const newest = app.inboxWindow.replies.at(-1);
  const nested = scroller.locator(`[data-message-id="${newest.id}"]`);
  await jumpToBottom(page, scroller, parentId);
  await expect(nested).toHaveCount(0);
  const composer = page.getByRole("textbox", { name: "Reply to thread" });
  await composer.press("ArrowUp");
  await expect(
    scroller.locator(`[data-message-id="${parentId}"] :focus`),
  ).toBeInViewport();
  await expect(nested).toHaveCount(0);

  // Only the next day's divider is visible. Up must focus the previous reply.
  await composer.focus();
  const day = scroller.locator(`[data-message-id="${parentId}"] [data-day]`);
  await day.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await settle(page, scroller);
  await expect(day).toBeInViewport();
  await expect(
    scroller.getByText("Next day", { exact: true }),
  ).not.toBeInViewport();
  const before = await scroller.evaluate((el) => el.scrollTop);
  await composer.press("ArrowUp");
  await expect(
    scroller.locator(`[data-message-id="${topLevelIds.at(-2)}"] :focus`),
  ).toBeInViewport();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(before);
});

test("offscreen playing inline video holds its row mounted until paused", async ({
  page,
  app,
  browserName,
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

  const { scroller, extra: videoReply } = await openLongThread(page, app, {
    replies: 159,
    mutateReplies: ({ root, replies, channelId }) => {
      const videoAuthor = generateSecretKey();
      app.serveProfile(videoAuthor, { name: "Video Poster" });
      const event = finalizeEvent(
        {
          kind: 9,
          created_at: replies.at(-1).created_at + 30,
          content: "Inline thread video reply",
          tags: [
            ["h", channelId],
            ["e", root.id, "", "reply"],
            [
              "imeta",
              "url https://primary.example/media/sample.mp4",
              "m video/mp4",
            ],
          ],
        },
        videoAuthor,
      );
      replies.push(event);
      return event;
    },
  });

  await jumpToBottom(page, scroller, videoReply.id);
  const videoRow = scroller.locator(`[data-message-id="${videoReply.id}"]`);
  const video = videoRow.locator("video");
  await expect(video).toBeVisible();
  // Hover loads the player again after it has captured its poster.
  await videoRow.locator("[data-video-preview]").hover();
  await expect
    .poll(() => video.evaluate((el) => el.readyState))
    .toBeGreaterThanOrEqual(1);

  // Start looping muted playback so the 2s fixture clip never stops on its own,
  // and mark the live <video> node so we can prove it is never remounted.
  await video.evaluate(async (el) => {
    el.dataset.playingInstance = "active";
    el.muted = true;
    el.loop = true;
    await el.play();
  });
  await expect
    .poll(() =>
      video.evaluate((el) => ({ paused: el.paused, time: el.currentTime })),
    )
    .toEqual(
      expect.objectContaining({
        paused: false,
      }),
    );
  await expect
    .poll(() => video.evaluate((el) => el.currentTime))
    .toBeGreaterThan(0);

  // Scroll far up (> 3000px away from the video row, past overscan).
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(page, scroller);
  const remaining = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  expect(remaining).toBeGreaterThan(3000);

  // Video row stays mounted with the exact same unpaused <video> element across
  // offscreen scroll frames; Linux WebKitGTK suspends muted offscreen video
  // clock ticks while keeping playback active, so assert live time advancement
  // on Chromium where offscreen muted decoding stays clocked.
  await expect(videoRow).toHaveCount(1);
  const timeAfterScroll = await video.evaluate((el) => ({
    sameNode: el.dataset.playingInstance === "active",
    paused: el.paused,
    currentTime: el.currentTime,
  }));
  expect(timeAfterScroll.sameNode).toBe(true);
  expect(timeAfterScroll.paused).toBe(false);
  expect(timeAfterScroll.currentTime).toBeGreaterThan(0);

  await scroller.evaluate((el) => {
    el.scrollTop = 300;
  });
  await settle(page, scroller);
  await expect(videoRow).toHaveCount(1);
  expect(
    await video.evaluate((el) => ({
      sameNode: el.dataset.playingInstance === "active",
      paused: el.paused,
    })),
  ).toEqual({ sameNode: true, paused: false });

  if (browserName !== "webkit") {
    await expect
      .poll(() =>
        video.evaluate(
          (el, before) => !el.paused && el.currentTime !== before,
          timeAfterScroll.currentTime,
        ),
      )
      .toBe(true);
  }

  // Pausing releases the media pin and unmounts the offscreen row.
  await video.evaluate((el) => {
    el.pause();
  });
  await expect(videoRow).toHaveCount(0);

  expectNoThreadErrors(app);
});

test("channel parity: live arrivals keep following with open menus, retaining focused menu rows offscreen", async ({
  page,
  app,
}) => {
  const { root, scroller } = await openLongThread(page, app, { replies: 60 });
  let latestId = app.inboxWindow.replies.at(-1).id;
  let nextTimestamp = app.inboxWindow.replies.at(-1).created_at + 1;
  await jumpToBottom(page, scroller, latestId);

  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const composer = thread.getByRole("textbox", { name: "Reply to thread" });
  // Context menus mark background regions aria-hidden while open, so inspect
  // the scroller DOM directly while verifying open-menu behavior.
  const scrollerDom = page.locator('section[aria-label="Thread messages"]');

  const deliverBurst = async (label, count = 30) => {
    let newest;
    for (let i = 0; i < count; i++) {
      newest = app.append(
        "primary",
        THREAD_CHANNEL,
        `Burst ${label} ${i}\n\nParagraph two for height.\n\nParagraph three for height.`,
        true,
        false,
        root.id,
        undefined,
        [],
        nextTimestamp++,
      );
    }
    const newestRow = scrollerDom.locator(`[data-message-id="${newest.id}"]`);
    await expect(newestRow, `${label}: newest burst reply mounted`).toHaveCount(
      1,
    );
    await expect
      .poll(
        () =>
          scrollerDom.evaluate(
            (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
          ),
        { message: `${label}: stays pinned to bottom while following` },
      )
      .toBeLessThan(4);
    await settle(page, scrollerDom);
    await expect(
      scrollerDom,
      `${label}: does not show jump pill while following`,
    ).not.toHaveAttribute("data-jump-visible");
    latestId = newest.id;
    return newest;
  };

  // Case A: overflow menu (⋯) keeps its row mounted offscreen via focus while
  // live arrivals scroll the thread normally.
  {
    const targetId = latestId;
    const targetRow = scrollerDom.locator(`[data-message-id="${targetId}"]`);
    await hoverMessage(targetRow);
    await page
      .locator('[role="group"][aria-label="Message actions"]:popover-open')
      .getByRole("button", { name: "More message actions", exact: true })
      .click();
    await expect(page.getByRole("menu")).toBeVisible();

    await deliverBurst("overflow");

    await expect(
      targetRow,
      "overflow menu: originating row stays mounted offscreen",
    ).toHaveCount(1);
    const offscreenDistance = await scrollerDom.evaluate((pane, id) => {
      const row = pane.querySelector(`[data-message-id="${id}"]`);
      return row
        ? pane.getBoundingClientRect().top - row.getBoundingClientRect().bottom
        : 0;
    }, targetId);
    expect(
      offscreenDistance,
      "overflow menu: row scrolled well past overscan above viewport",
    ).toBeGreaterThan(1500);
    await expect(page.getByRole("menu")).toHaveCount(1);

    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await composer.click();
    await expect(composer).toBeFocused();
    await expect(
      targetRow,
      "overflow menu: offscreen row unmounts once focus leaves",
    ).toHaveCount(0);
  }

  // Case B: right-click context menu keeps its row mounted offscreen via focus
  // and stays open while live arrivals scroll the thread normally.
  {
    const targetId = latestId;
    const targetRow = scrollerDom.locator(`[data-message-id="${targetId}"]`);
    await targetRow
      .locator("[data-message-action-anchor] p")
      .first()
      .click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();

    await deliverBurst("context");

    await expect(
      targetRow,
      "context menu: originating row stays mounted offscreen",
    ).toHaveCount(1);
    const offscreenDistance = await scrollerDom.evaluate((pane, id) => {
      const row = pane.querySelector(`[data-message-id="${id}"]`);
      return row
        ? pane.getBoundingClientRect().top - row.getBoundingClientRect().bottom
        : 0;
    }, targetId);
    expect(
      offscreenDistance,
      "context menu: row scrolled well past overscan above viewport",
    ).toBeGreaterThan(1500);
    await expect(page.getByRole("menu")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await composer.click();
    await expect(composer).toBeFocused();
    await expect(
      targetRow,
      "context menu: offscreen row unmounts once focus leaves",
    ).toHaveCount(0);
  }

  expectNoThreadErrors(app);
});

test.describe("Tall latest details remount", () => {
  test.use({ agentMessageDeletion: true });

  test("Jump to latest lands at bottom in one click after a tall latest details reply unmounts or arrives offscreen", async ({
    page,
    app,
  }) => {
    const { root, scroller } = await openLongThread(page, app, { replies: 60 });
    const latestId = app.inboxWindow.replies.at(-1).id;
    let nextTimestamp = app.inboxWindow.replies.at(-1).created_at + 1;
    await jumpToBottom(page, scroller, latestId);

    const filler = "More of the write-up follows here. ".repeat(12);
    const postOwnerDetails = (title, ending) => {
      const event = app.signOwnerAgent({
        kind: 9,
        content: `${title}\n\n${`${filler}\n\n`.repeat(24)}${ending}`,
        created_at: nextTimestamp++,
        tags: [
          ["h", THREAD_CHANNEL],
          ["audience", "details"],
          ["e", root.id, "", "root"],
          ["e", root.id, "", "reply"],
        ],
      });
      app.relay.publish("primary", event);
      return event;
    };

    // 1. Tall latest details auto-opens at its start while following, then
    // unmounts when the reader scrolls up past overscan.
    const tallOne = postOwnerDetails(
      "Tall details one",
      "Tall details one ending",
    );
    const tallOneRow = scroller.locator(`[data-message-id="${tallOne.id}"]`);
    await expect(
      tallOneRow.getByRole("button", { name: "Show less", exact: true }),
    ).toHaveCount(1);
    await expect(
      tallOneRow.getByText("Tall details one", { exact: true }),
    ).toBeInViewport();
    await expect(
      tallOneRow.getByText("Tall details one ending"),
    ).not.toBeInViewport();

    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(tallOneRow).toHaveCount(0);
    await expect(scroller).toHaveAttribute("data-jump-visible");

    // One click on Jump to latest must stay at the bottom and resume following
    // instead of re-aligning to the remounted card's top.
    await scroller.locator("[data-jump-to-latest]").click();
    await expect(
      tallOneRow.getByText("Tall details one ending"),
    ).toBeInViewport();
    await settle(page, scroller);
    await expect
      .poll(() =>
        scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(4);
    await expect(scroller).not.toHaveAttribute("data-jump-visible");

    const peerOne = app.append(
      "primary",
      THREAD_CHANNEL,
      "Peer after remount jump",
      true,
      false,
      root.id,
      undefined,
      [],
      nextTimestamp++,
    );
    await expect(
      scroller.locator(`[data-message-id="${peerOne.id}"]`),
    ).toBeInViewport();
    await expect
      .poll(() =>
        scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(4);

    // 2. A second tall details reply arrives offscreen while reading far up;
    // one Jump to latest click must land at the bottom without being ambushed.
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(scroller).toHaveAttribute("data-jump-visible");
    await settle(page, scroller);

    const tallTwo = postOwnerDetails(
      "Tall details two",
      "Tall details two ending",
    );
    const tallTwoRow = scroller.locator(`[data-message-id="${tallTwo.id}"]`);
    await expect(tallTwoRow).toHaveCount(0);

    await scroller.locator("[data-jump-to-latest]").click();
    await expect(
      tallTwoRow.getByText("Tall details two ending"),
    ).toBeInViewport();
    await settle(page, scroller);
    await expect
      .poll(() =>
        scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(4);
    await expect(scroller).not.toHaveAttribute("data-jump-visible");

    const peerTwo = app.append(
      "primary",
      THREAD_CHANNEL,
      "Peer after offscreen jump",
      true,
      false,
      root.id,
      undefined,
      [],
      nextTimestamp++,
    );
    await expect(
      scroller.locator(`[data-message-id="${peerTwo.id}"]`),
    ).toBeInViewport();
    await expect
      .poll(() =>
        scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(4);

    expectNoThreadErrors(app);
  });
});
