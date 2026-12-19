import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import {
  openSettings,
  closeSettings,
  selectSettingsSection,
} from "./navigation.mjs";

test.use({ productionBroker: true, historyCounts: { alpha: 1, beta: 1 } });

// Browser boundary: persisted Settings toggle -> real ProseMirror Vim editing,
// mode indicator, suggestion popup Escape precedence, and message send.
test("Vim composer mode persists across reload and supports Normal, Visual, Insert, and popups", async ({
  page,
  app,
}) => {
  await open(page, app);
  const input = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  const indicator = page.locator("[data-vim-indicator]");
  await expect(indicator).toHaveCount(0);

  // Enable Vim mode in Settings -> Shortcuts.
  await openSettings(page);
  await selectSettingsSection(page, "Shortcuts");
  const toggle = page.getByRole("switch", { name: "Vim mode in composer" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await closeSettings(page);
  await expect(indicator).toHaveAttribute("data-vim-indicator", "insert");
  await expect(indicator).toContainText("INSERT");

  // Reload to verify localStorage persistence.
  await page.reload();
  await expect(input).toBeVisible();
  await expect(indicator).toHaveAttribute("data-vim-indicator", "insert");

  // Type in Insert mode, then Escape -> Normal mode without blurring.
  await input.click();
  await page.keyboard.type("hello brave world");
  await expect(input).toHaveJSProperty("value", "hello brave world");
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await expect(indicator).toHaveAttribute("data-vim-indicator", "normal");
  await expect(indicator).toContainText("NORMAL");

  // Motions + operator + undo: move back to "brave", delete word with dw, undo with u.
  await page.keyboard.press("b");
  await page.keyboard.press("b");
  await page.keyboard.press("d");
  await page.keyboard.press("w");
  await expect(input).toHaveJSProperty("value", "hello world");
  await page.keyboard.press("u");
  await expect(input).toHaveJSProperty("value", "hello brave world");

  // Plain Enter in Normal mode must not send the message.
  await page.keyboard.press("Enter");
  await expect(input).toHaveJSProperty("value", "hello brave world");

  // Visual mode badge and Escape back to Normal.
  await page.keyboard.press("v");
  await expect(indicator).toHaveAttribute("data-vim-indicator", "visual");
  await expect(indicator).toContainText("VISUAL");
  await page.keyboard.press("Escape");
  await expect(indicator).toHaveAttribute("data-vim-indicator", "normal");

  // Return to Insert mode with i and send with Enter.
  await page.keyboard.press("i");
  await expect(indicator).toHaveAttribute("data-vim-indicator", "insert");
  await page.keyboard.press("Enter");
  await expect(input).toHaveJSProperty("value", "");
  await expect(
    page
      .locator("[data-channel-timeline] [data-message-id]")
      .filter({ hasText: "hello brave world" }),
  ).toBeVisible();

  // Escape dismisses an open suggestion popup before switching to Normal mode.
  await input.click();
  await page.keyboard.type(":smile");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(indicator).toHaveAttribute("data-vim-indicator", "insert");
  await page.keyboard.press("Escape");
  await expect(indicator).toHaveAttribute("data-vim-indicator", "normal");
  await input.fill("");

  // Disable Vim mode again and verify standard composer returns.
  await openSettings(page);
  await selectSettingsSection(page, "Shortcuts");
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await closeSettings(page);
  await expect(indicator).toHaveCount(0);
});
