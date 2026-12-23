import { expect, test } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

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

// Recorded: the videos show the Undo window and where focus goes.
const recordedTest = test.extend({ video: "on" });
// A clock jump stalls a list's exit animation for about as long as the jump,
// so each test checks what leaves before it moves the clock.
// The demo bar counts the deletions that reached the fixture's relay.
const sent = (page, count) =>
  page.getByText(`Deletes sent: ${count}`, { exact: true });
recordedTest(
  "Delete takes a completed item away at once, Undo brings it back, and the delete goes out when the 15-second window ends",
  async ({ page }) => {
    const { errors } = watchPageErrors(page);
    await page.clock.install({ time: new Date("2026-10-14T12:00:00Z") });
    await page.goto(`${url}?width=900&demo&completed`);
    const rows = page
      .getByRole("region", { name: "Completed" })
      .getByRole("listitem");
    const deleteFirst = async () => {
      await rows
        .first()
        .getByRole("button", { name: /^More actions/ })
        .click();
      await page.getByRole("menuitem", { name: "Delete" }).click();
    };
    const toast = page.getByText("Item deleted", { exact: true });
    await page.getByRole("tab", { name: "Completed", exact: true }).click();
    await expect(rows).toHaveCount(3);
    await deleteFirst();
    await expect(rows).toHaveCount(2);
    await expect(toast).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(rows).toHaveCount(3);
    await expect(toast).toHaveCount(0);
    await deleteFirst();
    await expect(rows).toHaveCount(2);
    // Hovering the toast pauses its own countdown, not the Undo window.
    await toast.hover();
    await page.clock.runFor(10_000);
    await expect(sent(page, 0)).toBeVisible();
    await expect(toast).toBeVisible();
    await page.clock.runFor(5_000);
    await expect(sent(page, 1)).toBeVisible();
    await expect(toast).toHaveCount(0);
    await expect(rows).toHaveCount(2);
    expect(errors).toEqual([]);
  },
);

recordedTest(
  "Delete from the keyboard moves focus to the next row's More actions, then to the Completed tab once the list is empty",
  async ({ page }) => {
    const { errors } = watchPageErrors(page);
    await page.goto(`${url}?width=900&demo&completed`);
    const tab = page.getByRole("tab", { name: "Completed", exact: true });
    await tab.click();
    const completed = page.getByRole("region", { name: "Completed" });
    const rows = completed.getByRole("listitem");
    const more = completed.getByRole("button", { name: /^More actions/ });
    const deleteFromMenu = async () => {
      await page.keyboard.press("Enter");
      // The menu takes focus once it opens.
      await expect(
        page.getByRole("menuitem", { name: "Open message" }),
      ).toBeFocused();
      await page.keyboard.press("End");
      await expect(
        page.getByRole("menuitem", { name: "Delete" }),
      ).toBeFocused();
      await page.keyboard.press("Enter");
    };
    await more.first().focus();
    await deleteFromMenu();
    await expect(rows).toHaveCount(2);
    await expect(more.first()).toBeFocused();
    // The last row has no next one, so focus goes to the row before it.
    await more.last().focus();
    await deleteFromMenu();
    await expect(rows).toHaveCount(1);
    await expect(more.first()).toBeFocused();
    await deleteFromMenu();
    await expect(page.getByText("No completed items")).toBeVisible();
    await expect(tab).toBeFocused();
    expect(errors).toEqual([]);
  },
);
