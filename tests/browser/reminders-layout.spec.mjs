import { expect, test } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

test.use({ video: "on" });

let server;
let directory;
let url;

test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  directory = await mkdtemp(join(tmpdir(), "buzz-reminders-layout-"));
  const config = {
    root,
    configFile: false,
    envFile: false,
    logLevel: "error",
    plugins: [react()],
    build: {
      rollupOptions: {
        input: join(root, "tests/browser/reminders-layout.html"),
      },
      outDir: join(directory, "dist"),
      emptyOutDir: true,
      target: "esnext",
    },
  };
  await build(config);
  server = await preview({
    ...config,
    preview: { host: "127.0.0.1", port: 0, strictPort: true },
  });
  url = `http://127.0.0.1:${server.httpServer.address().port}/tests/browser/reminders-layout.html`;
});
test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("Space and Enter mark a due item done, move focus to the next row, and updates Completed under reduced motion", async ({
  page,
}) => {
  const { errors } = watchPageErrors(page);
  await page.clock.setFixedTime(new Date("2026-10-14T12:00:00Z"));
  await page.goto(`${url}?width=900&demo`);
  const later = page.getByRole("region", { name: "Later", exact: true });
  const markDone = (region) =>
    region.getByRole("button", { name: /^Mark done/ });
  await markDone(page.getByRole("region", { name: "Due now" })).click();
  await expect(page.getByRole("region", { name: "Due now" })).toHaveCount(0);
  await markDone(later).first().click();
  const completed = page.getByRole("tab", { name: "Completed", exact: true });
  // Keyboard completion is immediate and focus stays on another actionable
  // row, whether Space (on release) or Enter (on press) marks it done.
  await markDone(later).first().focus();
  await page.keyboard.press("Space");
  await expect(markDone(later)).toHaveCount(2);
  await expect(markDone(later).first()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(markDone(later)).toHaveCount(1);
  await expect(markDone(later)).toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await markDone(later).click();
  await expect(
    page.getByRole("region", { name: "Later", exact: true }),
  ).toHaveCount(0);
  await completed.click();
  await expect(
    page.getByRole("region", { name: "Completed" }).getByRole("listitem"),
  ).toHaveCount(5);
  expect(errors).toEqual([]);
});

// These captions are hidden by CSS in empty grouped rows; jsdom cannot
// exercise that contract or the pin and reminder's shared line.
for (const theme of ["light", "dark"]) {
  test(`grouped message marks share a caption and empty captions collapse (${theme})`, async ({
    page,
  }) => {
    const { errors } = watchPageErrors(page);
    for (const width of [360, 900]) {
      for (const own of [false, true]) {
        await page.goto(
          `${url}?marks&theme=${theme}&width=${width}${own ? "&own" : ""}`,
        );
        const pinned = page.getByRole("region", { name: "Message b" });
        const pin = pinned.getByRole("img", { name: "Pinned", exact: true });
        const alarm = pinned.getByRole("img", { name: /^Reminder set for/ });
        await expect(pin).toBeVisible();
        await expect(alarm).toBeVisible();
        // Both marks must fit on the same caption, not two stacked lines.
        const pinBox = await pin.boundingBox();
        const alarmBox = await alarm.boundingBox();
        expect(Math.abs(pinBox.y - alarmBox.y)).toBeLessThan(3);
        await expect(alarm).toHaveAttribute(
          "title",
          await alarm.getAttribute("aria-label"),
        );
        const unmarked = page.getByRole("region", { name: "Message d" });
        await expect(unmarked.locator('[class*="marks"]')).toBeHidden();
        await expect(
          unmarked.getByText("Follow up on the release checklist", {
            exact: true,
          }),
        ).toBeVisible();
        await page.screenshot({
          path: test
            .info()
            .outputPath(`marks-${width}-${own ? "own" : "received"}.png`),
        });
      }
    }
    expect(errors).toEqual([]);
  });
}
