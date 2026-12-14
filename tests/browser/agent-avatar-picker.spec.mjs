import { test, expect } from "./source-fixture.mjs";

// Read the saved PNG's decoded pixels; only a real canvas paints the emoji.
const savedAlpha = async (page) => {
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
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let painted = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]) painted++;
    return {
      size: [bitmap.width, bitmap.height],
      corner: data[3],
      center: data[(256 * 512 + 256) * 4 + 3],
      painted,
    };
  });
};

test("saves an emoji over a transparent background in a squircle", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/agent-avatar-picker.html");
  await page.getByRole("tab", { name: "Emoji", exact: true }).click();
  const artwork = page
    .getByRole("button", { name: "Choose emoji" })
    .locator("[data-avatar-shape]");
  await expect(artwork).toHaveAttribute("data-avatar-shape", "squircle");
  await page.screenshot({
    path: test.info().outputPath("agent-avatar-squircle.png"),
  });
  await page
    .getByRole("button", { name: "Use transparent background" })
    .click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  // A cold WebKit can read a just-decoded image as blank once; read again.
  let pixels;
  await expect
    .poll(async () => {
      pixels = await savedAlpha(page);
      return pixels.center;
    })
    .toBeGreaterThan(0);
  const { size, corner, painted } = pixels;
  expect(size).toEqual([512, 512]);
  expect(corner).toBe(0);
  expect(painted).toBeLessThan(512 * 512);
});

// Each tab's box, and the strip's, in page pixels.
const strip = (page) =>
  page
    .getByRole("tablist")
    .first()
    .evaluate((list) => {
      const box = list.getBoundingClientRect();
      return {
        client: list.clientWidth,
        scroll: list.scrollWidth,
        overflow: [...list.attributes].some(({ name }) =>
          name.startsWith("data-overflow"),
        ),
        box: [box.left, box.right],
        tabs: [...list.querySelectorAll('[role="tab"]')].map((tab) => {
          const { left, right } = tab.getBoundingClientRect();
          return [left, right];
        }),
      };
    });

test("shows every avatar tab whole when they fit", async ({ page }) => {
  await page.goto("/tests/fixtures/agent-avatar-picker.html?bitties");
  await expect(page.getByRole("tab")).toHaveCount(4);
  const { client, scroll, overflow, box, tabs } = await strip(page);
  // Tabs that fit never scroll, so no edge fades over one.
  expect(scroll).toBe(client);
  expect(overflow).toBe(false);
  for (const [left, right] of tabs) {
    expect(left).toBeGreaterThanOrEqual(box[0]);
    expect(right).toBeLessThanOrEqual(box[1]);
  }
});

test("the keyboard reaches avatar tabs that don't fit", async ({ page }) => {
  await page.goto("/tests/fixtures/agent-avatar-picker.html?bitties");
  const list = page.getByRole("tablist").first();
  await list.evaluate((element) => {
    const root = element.closest(".buzz-tabs");
    root.style.width = root.style.maxWidth = "96px";
  });
  await expect
    .poll(async () => {
      const { client, scroll } = await strip(page);
      return scroll - client;
    })
    .toBeGreaterThan(0);
  await page.getByRole("tab", { name: "Gloopies" }).focus();
  for (let step = 0; step < 3; step++) await page.keyboard.press("ArrowRight");
  const last = page.getByRole("tab", { name: "Bitties", exact: true });
  await expect(last).toBeFocused();
  await expect
    .poll(async () => {
      const { box, tabs } = await strip(page);
      const [left, right] = tabs.at(-1);
      return left >= box[0] - 0.5 && right <= box[1] + 0.5;
    })
    .toBe(true);
});
