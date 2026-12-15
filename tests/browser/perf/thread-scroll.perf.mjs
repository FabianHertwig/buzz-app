import { test, expect, repeats, timeline } from "./runner.mjs";
import { scrollCadence } from "./cadence.mjs";
import {
  populateThread,
  THREAD_CHANNEL,
  THREAD_REPLIES,
  threadHistory,
} from "./thread-corpus.mjs";
import { hoverMessage } from "../message-actions.mjs";
import { settle } from "../timeline.mjs";

// Browser-only: scrolling the thread history once the relay has served every
// reply. Rendering and scroll cost at that scale need a real engine; frame
// intervals reproduce the compositing stalls only in WebKit
// (docs/performance.md#thread-scrolling).
test.use({
  productionBroker: true,
  readState: true,
  inboxThreadWindow: true,
  channelIds: ["alpha", THREAD_CHANNEL],
  historyCounts: { alpha: 1, [THREAD_CHANNEL]: 0 },
});

const historySelector = '[aria-label="Thread messages"]';
// Upward is positive in Chromium's gesture distance, negative in wheel deltas.
const gestures = {
  "thread-scroll-fling": [[6000, 6000]],
  "thread-scroll-reverse": [
    [6000, 6000],
    [-3000, 6000],
    [3500, 8000],
  ],
};

async function openThread(page, app, perf) {
  const root = populateThread(app);
  const ids = [root.id, ...app.inboxWindow.replies.map((event) => event.id)];
  await perf.setup(THREAD_CHANNEL);
  const row = page
    .locator(timeline(THREAD_CHANNEL))
    .locator(`[data-message-id="${root.id}"]`);
  // Closed bars are laid out at opacity 0; click only the revealed one.
  await hoverMessage(row);
  const reply = page
    .locator('[role="group"][aria-label="Message actions"]:popover-open')
    .getByRole("button", { name: "Reply", exact: true });
  await expect(reply).toBeVisible();
  return { root, ids, row, reply };
}

const history = (page) =>
  page.getByRole("region", { name: "Thread messages", exact: true });

// Every reply is unread, so opening pages back to the first unread reply, the
// oldest. Loaded is the relay having been asked for that page and the reader
// seeing the reply, whatever rows a build mounts.
async function loaded(page, app, root) {
  const element = history(page);
  await expect(element).not.toHaveAttribute("data-positioning");
  expect(
    threadHistory(app, root).complete,
    "the relay was asked for every page of the thread",
  ).toBe(true);
  await expect(
    element.locator(`[data-message-id="${app.inboxWindow.replies[0].id}"]`),
  ).toBeInViewport();
  await settle(page, element);
}

for (const name of ["thread-scroll-open", ...Object.keys(gestures)])
  for (let i = 1; i <= repeats; i++)
    test(`${name} sample ${i}`, async ({ page, app, perf, browserName }) => {
      test.setTimeout(180_000);
      const { root, ids, reply } = await openThread(page, app, perf);
      const element = history(page);
      const mountedRows = () => element.locator("[data-message-id]").count();
      if (name === "thread-scroll-open") {
        const sample = await perf.measure(THREAD_CHANNEL, {
          click:
            '[role="group"][aria-label="Message actions"]:popover-open button[aria-label="Reply"]',
          selector: historySelector,
          ids,
          timeoutMs: 60_000,
          work: { replies: THREAD_REPLIES },
        });
        expect(
          await element.getAttribute("data-positioning"),
          "the measured opening had finished",
        ).toBeNull();
        await loaded(page, app, root);
        sample.work.mountedRows = await mountedRows();
        await perf.save(sample);
        return;
      }
      await reply.click();
      await loaded(page, app, root);
      // To the latest reply, as a reader goes there.
      await element.locator("[data-jump-to-latest]").click();
      await expect(
        element.locator(
          `[data-message-id="${app.inboxWindow.replies.at(-1).id}"]`,
        ),
      ).toBeInViewport();
      await settle(page, element);
      // A press in the empty right gutter sets pointer modality, as clicking
      // into a conversation does; the wheel then runs mid-pane, over replies.
      const box = await element.boundingBox();
      await page.mouse.click(box.x + box.width - 12, box.y + box.height / 2);
      const point = {
        x: Math.round(box.x + box.width / 2),
        y: Math.round(box.y + box.height / 2),
      };
      await page.mouse.move(point.x, point.y);
      expect(
        await page.evaluate(() =>
          document.documentElement.hasAttribute("data-keyboard-navigation"),
        ),
        "pointer modality",
      ).toBe(false);
      // Untraced warm-up: the first synthetic gesture waits for the main thread.
      await perf.cdp?.send("Input.synthesizeScrollGesture", {
        ...point,
        yDistance: 1,
        speed: 1000,
      });
      await settle(page, element);
      const pagesBefore = threadHistory(app, root).pages;
      const before = await element.evaluate((node) => node.scrollTop);
      const sample = await perf.measure(THREAD_CHANNEL, {
        selector: historySelector,
        ids,
        timeoutMs: 60_000,
        act: async () => {
          for (const [distance, speed] of gestures[name])
            if (perf.cdp)
              await perf.cdp.send("Input.synthesizeScrollGesture", {
                ...point,
                yDistance: distance,
                speed,
                gestureSourceType: "mouse",
              });
            // WebKit has no gesture synthesis: a train of wheel events, each
            // delivered after the previous rendering update. Trust its frame
            // intervals, not its duration or frame count.
            else
              for (let step = 0; step < Math.abs(distance) / 240; step++)
                await page.mouse.wheel(0, distance > 0 ? -240 : 240);
        },
        work: {
          engine: browserName,
          gestures: gestures[name],
          replies: THREAD_REPLIES,
          scrollTopBefore: before,
        },
      });
      const { frames, wheels } = sample.recording;
      const tops = frames.map((frame) => frame.top);
      const inside = frames.filter(
        (frame) =>
          frame.t > sample.recording.gestureStartMs &&
          frame.t < sample.recording.gestureEndMs,
      );
      Object.assign(sample.metrics, scrollCadence(sample.recording), {
        // Sampled DOM evidence, not painted pixels: no loaded reply intersects
        // the viewport. See the native harness for blank frames.
        domGapFrames: inside.filter((frame) => !frame.rows.length).length,
        scrollTopRangePx: Math.max(before, ...tops) - Math.min(before, ...tops),
      });
      Object.assign(sample.work, {
        wheels,
        mountedRows: await mountedRows(),
        olderReadsDuring: threadHistory(app, root).pages - pagesBefore,
      });
      await perf.save(sample);
      expect(wheels, "real wheel input").toBeGreaterThan(0);
      expect(sample.work.olderReadsDuring, "history was already loaded").toBe(
        0,
      );
      // By the replies passed, not by pixels: scroll offsets are a build's own.
      expect(
        new Set(frames.flatMap((frame) => frame.rows.map(([id]) => id))).size,
        "the gestures traverse history",
      ).toBeGreaterThan(10);
    });
