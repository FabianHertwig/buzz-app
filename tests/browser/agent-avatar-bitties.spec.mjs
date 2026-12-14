import { inflateSync } from "node:zlib";
import { test, expect } from "./source-fixture.mjs";

// The pixels of a PNG `data:` URL, decoded here in Node rather than in the
// page, so no engine's image decoding or colour management can drift.
const pngPixels = (url) => {
  const png = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  const compressed = [];
  let width = 0;
  let height = 0;
  let channels = 0;
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      channels = { 2: 3, 6: 4 }[data[9]] ?? 0;
      if (data[8] !== 8 || !channels || data[12] !== 0)
        throw new Error("Expected an 8-bit RGB(A) PNG without interlacing.");
    }
    if (type === "IDAT") compressed.push(data);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(compressed));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) throw new Error(`Unknown PNG filter ${filter}.`);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const corner =
        x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      const guess = left + up - corner;
      const [a, b, c] = [left, up, corner].map((v) => Math.abs(guess - v));
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter];
      pixels[y * stride + x] =
        (raw[y * (stride + 1) + 1 + x] + predicted) & 255;
    }
  }
  return { size: [width, height], channels, pixels };
};

// The saved PNG's size and a few decoded pixels.
const savedPixels = async (page) => {
  const saved = page.getByRole("img", { name: "Saved avatar" });
  await expect(saved).toBeVisible();
  return saved.evaluate(async (image) => {
    await image.decode();
    const bitmap = await createImageBitmap(image);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0);
    const pixel = (x, y) => [...context.getImageData(x, y, 1, 1).data];
    return {
      size: [bitmap.width, bitmap.height],
      corner: pixel(0, 0),
      center: pixel(bitmap.width / 2, bitmap.height / 2),
    };
  });
};
const selectedSource = (page) =>
  page.getByRole("img", { name: "Selected avatar" }).locator("img");
// The stored file itself, not a redraw: redraws can drift by engine.
const storedSave = async (page) => {
  const saved = page.getByRole("img", { name: "Saved avatar" });
  await expect(saved).toBeVisible();
  return saved.evaluate(
    (image) =>
      new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open("GET", image.src);
        request.responseType = "blob";
        request.onerror = () => reject(new Error("Could not read the save."));
        request.onload = () => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.readAsDataURL(request.response);
        };
        request.send();
      }),
  );
};
// Holds the next 480 px encode: it runs now, but its PNG reaches the picker
// only on `window.releaseBitty()`; `window.heldBitty` is that PNG.
const holdNextBitty = (page) =>
  page.evaluate(() => {
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
      if (this.width !== 480) return toBlob.call(this, callback, ...args);
      HTMLCanvasElement.prototype.toBlob = toBlob;
      toBlob.call(
        this,
        (blob) => {
          const reader = new FileReader();
          reader.onload = () => {
            window.heldBitty = reader.result;
            window.releaseBitty = () => callback(blob);
          };
          reader.readAsDataURL(blob);
        },
        ...args,
      );
    };
  });
const heldBitty = async (page) => {
  await expect
    .poll(() => page.evaluate(() => typeof window.releaseBitty))
    .toBe("function");
  return page.evaluate(() => window.heldBitty);
};

test("draws the name's Bitty, pins a variant from the keyboard, and saves it", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/agent-avatar-picker.html?bitties");
  await page.getByRole("tab", { name: "Bitties", exact: true }).click();
  await expect(selectedSource(page)).toHaveAttribute(
    "src",
    /^data:image\/png;base64,/,
  );
  const named = await selectedSource(page).getAttribute("src");
  const lock = page.getByRole("button", {
    name: "Keep this avatar when the name changes",
  });
  await expect(lock).toHaveAttribute("aria-pressed", "false");
  await page.screenshot({
    path: test.info().outputPath("bitties-tab.png"),
  });

  // The strip is one Tab stop; arrows move within it.
  const strip = page.getByRole("group", { name: "Bitties for this name" });
  await expect(strip.getByRole("button")).toHaveCount(12);
  await strip.getByRole("button", { name: "Bitty 1", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  const third = strip.getByRole("button", { name: "Bitty 3", exact: true });
  await expect(third).toBeFocused();
  await expect(third).toHaveAttribute("tabindex", "0");
  await page.keyboard.press("Enter");
  await expect(third).toHaveAttribute("aria-pressed", "true");
  await expect(lock).toHaveAttribute("aria-pressed", "true");
  await expect(selectedSource(page)).not.toHaveAttribute("src", named);
  await page.screenshot({
    path: test.info().outputPath("bitties-pinned.png"),
  });

  await page.getByRole("button", { name: "Save" }).click();
  const { size, corner } = await savedPixels(page);
  // A square 480 px PNG with its background filled in; Avatar owns the mask.
  expect(size).toEqual([480, 480]);
  expect(corner[3]).toBe(255);
});

test("keeps the tab, its strip and the picker inside a narrow window", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.goto("/tests/fixtures/agent-avatar-picker.html?bitties");
  await page.getByRole("tab", { name: "Bitties", exact: true }).click();
  await expect(selectedSource(page)).toHaveAttribute(
    "src",
    /^data:image\/png;base64,/,
  );
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  // The strip scrolls within the dock to reach its last Bitty.
  const last = page.getByRole("button", { name: "Bitty 12" });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await page.getByRole("button", { name: "Shuffle" }).click();
  await expect(
    page.getByRole("button", {
      name: "Keep this avatar when the name changes",
    }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({
    path: test.info().outputPath("bitties-narrow.png"),
  });
});

test("saves the Bitty picked just before Save, after its encode finishes", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/agent-avatar-picker.html?bitties");
  await page.getByRole("tab", { name: "Bitties", exact: true }).click();
  await expect(selectedSource(page)).toHaveAttribute(
    "src",
    /^data:image\/png;base64,/,
  );
  // The preview is the pick's PNG read as a `data:` URL.
  const original = await selectedSource(page).getAttribute("src");
  // Hold the next encode, so Save starts before the new preview; that
  // PNG's pixels are what Save must store.
  await holdNextBitty(page);
  await page.getByRole("button", { name: "Bitty 3", exact: true }).focus();
  await page.keyboard.press("Enter");
  const held = await heldBitty(page);
  expect(held).toMatch(/^data:image\/png;base64,/);
  expect(held).not.toBe(original);
  await page.getByRole("button", { name: "Save" }).click();
  // Save waits for the held Bitty rather than saving the one shown.
  await page.evaluate(() => window.releaseBitty());
  const stored = await storedSave(page);
  // The upload drops the PNG's metadata, so compare the decoded pixels.
  const [savedImage, heldImage, originalImage] = [stored, held, original].map(
    pngPixels,
  );
  expect(savedImage.size).toEqual([480, 480]);
  const same = (other) =>
    other.channels === savedImage.channels &&
    other.pixels.equals(savedImage.pixels);
  expect({ held: same(heldImage), original: same(originalImage) }).toEqual({
    held: true,
    original: false,
  });
});

test("keeps a Bitty pinned just before the name changes, and saves it", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/agent-avatar-picker.html?bitties");
  await page.getByRole("tab", { name: "Bitties", exact: true }).click();
  await expect(selectedSource(page)).toHaveAttribute(
    "src",
    /^data:image\/png;base64,/,
  );
  // Bitty 3 is pinned, and the name changes before its picture lands.
  await holdNextBitty(page);
  await page.getByRole("button", { name: "Bitty 3", exact: true }).click();
  const held = await heldBitty(page);
  await page.getByRole("textbox", { name: "Name" }).fill("Nova Prime");
  await expect(
    page.getByRole("button", {
      name: "Keep this avatar when the name changes",
    }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => window.releaseBitty());
  await expect(selectedSource(page)).toHaveAttribute("src", held);
  await page.getByRole("button", { name: "Save" }).click();
  const [saved, pinned] = [await storedSave(page), held].map(pngPixels);
  expect(saved.pixels.equals(pinned.pixels)).toBe(true);
});
