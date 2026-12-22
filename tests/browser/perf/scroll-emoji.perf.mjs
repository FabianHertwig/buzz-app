import { crc32, deflateSync } from "node:zlib";
import { test, expect, repeats, timeline } from "./runner.mjs";
import { scrollCadence } from "./cadence.mjs";

// Emoji grids as channels post them: up to 250 to a message, hardly any
// repeated, between ordinary messages.
const EMOJI_PER_MESSAGE = [250, 250, 0, 100, 250, 0];
const MESSAGES = 48;
const DISTANCE = 9600;
const STEP = 240;
const legs = [
  ["first", -1],
  ["back", 1],
  ["again", -1],
];

/** A 128px RGBA PNG, the size the relay serves emoji at. */
function png(seed) {
  const side = 128;
  const pixels = Buffer.alloc((side * 4 + 1) * side);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++)
      pixels.writeUInt32BE(
        ((((x * (seed + 3)) ^ (y * 5)) & 255) * 0x1000000 +
          (((x + y * seed) & 255) << 16) +
          ((seed * 37) & 255) * 256 +
          255) >>>
          0,
        y * (side * 4 + 1) + 1 + x * 4,
      );
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Emoji in view whose image has not loaded, sampled every frame on a grid: a
// smooth scroll past empty boxes is not a win.
function watchUnfilled(scroller) {
  const box = scroller.getBoundingClientRect();
  const seen = { emoji: 0, unfilled: 0, lastMs: 0 };
  const start = performance.now();
  let frame = requestAnimationFrame(function sample() {
    for (let i = 0; i < 24; i++) {
      const at = document.elementFromPoint(
        box.left + box.width * (0.2 + 0.1 * (i % 4)),
        box.top + 20 + ((box.height - 40) * i) / 23,
      );
      if (!at?.hasAttribute("data-copy-emoji")) continue;
      seen.emoji++;
      if (at.tagName === "IMG" && at.complete && at.naturalWidth) continue;
      seen.unfilled++;
      seen.lastMs = performance.now() - start;
    }
    frame = requestAnimationFrame(sample);
  });
  return () => {
    cancelAnimationFrame(frame);
    return seen;
  };
}

function unloadedInView(scroller) {
  const view = scroller.getBoundingClientRect();
  return [...scroller.querySelectorAll("[data-copy-emoji]")].filter((emoji) => {
    const { top, bottom } = emoji.getBoundingClientRect();
    return (
      bottom > view.top &&
      top < view.bottom &&
      !(emoji.tagName === "IMG" && emoji.complete && emoji.naturalWidth)
    );
  }).length;
}

for (const [index, [name, direction]] of legs.entries())
  test.describe(`scroll-emoji-${name}`, () => {
    test.use({
      historyCounts: { alpha: MESSAGES, beta: 1 },
      emojiCounts: EMOJI_PER_MESSAGE,
    });
    for (let i = 1; i <= repeats; i++)
      test(`scroll-emoji-${name} sample ${i}`, async ({ page, app, perf }) => {
        const images = Array.from({ length: 60 }, (_, seed) => png(seed));
        app.mediaFiles.get = (url) => {
          const id = /\/media\/([0-9a-f]{64})/.exec(url ?? "")?.[1];
          return (
            id && {
              contentType: "image/png",
              bytes: images[Number.parseInt(id, 16) % images.length],
            }
          );
        };
        await perf.setup("alpha");
        const scroller = page.locator(timeline("alpha"));
        const box = await scroller.boundingBox();
        await page.mouse.click(box.x + 6, box.y + box.height / 2);
        // Every emoji in view has its image, and nothing moves.
        const rest = async () => {
          await expect
            .poll(() => scroller.evaluate(unloadedInView), {
              message: "emoji in view load",
            })
            .toBe(0);
          await perf.settle("alpha");
        };
        // A train of wheel events in both engines, each delivered after the
        // previous rendering update; WebKit has no gesture synthesis.
        const scroll = async (towards) => {
          for (let moved = 0; moved < DISTANCE; moved += STEP)
            await page.mouse.wheel(0, towards * STEP);
        };
        for (const [, earlier] of legs.slice(0, index)) {
          await rest();
          await scroll(earlier);
        }
        await rest();
        const top = await scroller.evaluate((element) => element.scrollTop);
        const unfilled = await scroller.evaluateHandle(watchUnfilled);
        const sample = await perf.measure("alpha", {
          act: () => scroll(direction),
          timeoutMs: 60_000,
          work: { distance: DISTANCE, scrollTopBefore: top },
        });
        // Before the rest: frames after the gesture would only dilute it.
        const seen = await unfilled.evaluate((stop) => stop());
        await unfilled.dispose();
        await rest();
        const times = sample.recording.frames.map(({ t }) => t);
        Object.assign(sample.metrics, scrollCadence(sample.recording), {
          lateMs: times
            .slice(1)
            .reduce((sum, t, n) => sum + Math.max(0, t - times[n] - 17), 0),
          unfilledPct: (100 * seen.unfilled) / Math.max(1, seen.emoji),
          lastUnfilledMs: seen.lastMs,
        });
        await perf.save(sample);
        expect(seen.emoji, "emoji scrolled through view").toBeGreaterThan(0);
        expect(
          Math.abs(sample.recording.frames.at(-1).top - top),
          "the wheel traverses history",
        ).toBeGreaterThan(DISTANCE * 0.8);
      });
  });
