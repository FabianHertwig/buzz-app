import { test, expect } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

let server, directory, fixture;
// The real composer, built once and served as a bundle, as mentions.spec does.
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  directory = await mkdtemp(join(tmpdir(), "buzz-composer-instructions-"));
  const config = {
    root,
    configFile: false,
    envDir: false,
    logLevel: "error",
    plugins: [react()],
    define: {
      "import.meta.env.DEV": "true",
      "process.env.NODE_ENV": '"development"',
    },
    build: {
      rollupOptions: { input: join(root, "tests/fixtures/mentions.html") },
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
  fixture = `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/mentions.html?instructions`;
});
test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

// Browser-only: the real composer mounts the control for a tagged agent, and
// its portaled popover, drill-down and jump work with real focus and layout.
// The reader's blocks are the contract test's job.
test("tagging an agent shows its instructions, a block's text and a jump to edit it", async ({
  page,
}, testInfo) => {
  const errors = watchPageErrors(page);
  await page.goto(fixture);
  await expect(page.getByRole("textbox")).toBeVisible();
  const honey = await page.evaluate(() => window.mentionFixture.first);
  const trigger = page.getByRole("button", { name: /instruction block/ });
  await expect(trigger).toHaveCount(0);

  await page
    .getByRole("button", { name: "Mention a member", exact: true })
    .click();
  const picker = page.getByRole("dialog", {
    name: "Mention a member or agent",
  });
  await picker.getByRole("searchbox").fill("Honey");
  await picker.locator(`[data-mention-choice="${honey}"]`).click();
  await expect(picker).toHaveCount(0);

  await expect(trigger).toHaveAccessibleName("5 instruction blocks for Honey");
  await trigger.click();
  const popover = page.getByRole("dialog", { name: "Instructions for Honey" });
  await expect(popover.getByText("Set by you")).toBeVisible();
  await expect(popover.getByText("Kept by Honey")).toBeVisible();
  await expect(popover.getByText("From plugins")).toBeVisible();
  await expect(
    popover.getByText("Base instructions not customized"),
  ).toBeVisible();
  await popover.screenshot({ path: testInfo.outputPath("light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await popover.screenshot({ path: testInfo.outputPath("dark.png") });
  await page.emulateMedia({ colorScheme: "light" });

  // Keyboard focus stays in the popover through drilling in and Back.
  const agentRow = popover.getByRole("button", { name: /^Agent instructions/ });
  await agentRow.focus();
  await page.keyboard.press("Enter");
  const detail = page.getByRole("dialog", { name: "Agent instructions" });
  await expect(
    detail.getByText("Keep replies under five lines."),
  ).toBeVisible();
  const back = detail.getByRole("button", { name: "Back to all instructions" });
  await expect(back).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(agentRow).toBeFocused();
  await agentRow.click();
  await detail
    .getByRole("button", { name: /Edit in Honey’s settings/ })
    .click();
  await expect(detail).toHaveCount(0);
  expect(
    await page.evaluate(() => window.mentionFixture.instructionJumps),
  ).toEqual([{ kind: "agent", pubkey: honey }]);

  // The agent's core memory reads the same way, and opens its Memory tab.
  await trigger.click();
  await popover.getByRole("button", { name: /^Agent memory/ }).click();
  const memory = page.getByRole("dialog", { name: "Agent memory" });
  await expect(
    memory.getByText("I keep the example.org launch checklist current."),
  ).toBeVisible();
  await memory.getByRole("button", { name: /Open in Honey’s memory/ }).click();
  await expect(memory).toHaveCount(0);
  expect(
    await page.evaluate(() => window.mentionFixture.instructionJumps),
  ).toEqual([
    { kind: "agent", pubkey: honey },
    { kind: "memory", pubkey: honey },
  ]);

  // A narrow window: the popover spans the window above the composer, as
  // a sheet rising from it.
  await page.setViewportSize({ width: 390, height: 760 });
  await trigger.click();
  await expect(popover).toBeVisible();
  const [form, sheet] = await Promise.all([
    page.locator("form").first().boundingBox(),
    popover.boundingBox(),
  ]);
  expect(sheet.width).toBeGreaterThan(390 - 40);
  expect(sheet.y + sheet.height).toBeLessThanOrEqual(form.y);
  await page.screenshot({ path: testInfo.outputPath("narrow.png") });
  expect(errors.unexplained()).toEqual([]);
});
