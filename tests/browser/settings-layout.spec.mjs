import {
  openSettings,
  selectSettingsSection,
  settingsDialog,
} from "./navigation.mjs";
import { test, expect } from "./fixture.mjs";

test.use({ historyCounts: { alpha: 0, beta: 0 } });

test("Base instructions expose focusable reading areas and saved, disabled and enabled confirmations", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await openSettings(page);
  await selectSettingsSection(page, "Agent setup");
  const title = "Agent Memory";
  const instructions = settingsDialog(page).getByRole("region", {
    name: "Base instructions",
  });
  await instructions.getByRole("button", { name: /^Show all/ }).click();
  const row = instructions
    .locator('.buzz-accordion[data-variant="popout"]')
    .getByRole("button", { name: title, exact: true });
  await row.press("Enter");
  const panel = instructions.getByRole("region", { name: title, exact: true });
  const editor = panel.getByRole("textbox", { name: `Your text for ${title}` });
  const save = panel.getByRole("button", { name: "Save", exact: true });
  const cancel = panel.getByRole("button", { name: "Cancel", exact: true });
  const actions = panel.getByRole("button", {
    name: `Options for ${title}`,
  });

  await editor.fill("Report milestones.");
  await editor.press("ControlOrMeta+a");
  await editor.press("ControlOrMeta+b");
  await expect(editor.locator("strong")).toHaveText("Report milestones.");
  await save.click();
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("Instruction saved.")).toBeVisible();
  await expect(row).toBeFocused();
  await row.press("Enter");
  await expect(
    panel.getByRole("heading", { name: `${title} (Modified)` }),
  ).toBeVisible();
  await expect(editor.locator("strong")).toHaveText("Report milestones.");

  await actions.click();
  await page.getByRole("menuitem", { name: "Disable", exact: true }).click();
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("Instruction disabled.")).toBeVisible();
  await expect(row).toBeFocused();
  await row.press("Enter");
  await expect(
    panel.getByRole("heading", { name: `${title} (Disabled)` }),
  ).toBeVisible();
  const disabledText = panel.locator("[data-instruction-reading-area]");
  await row.press("Tab");
  await expect(disabledText).toBeFocused();
  await disabledText.press("End");
  await expect
    .poll(() => disabledText.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
  await expect(save).toBeDisabled();
  await expect(cancel).toBeVisible();

  await actions.press("Space");
  await page
    .getByRole("menuitem", { name: "Enable", exact: true })
    .press("Enter");
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("Instruction enabled.")).toBeVisible();
  await expect(row).toBeFocused();
  await row.press("Enter");
  await expect(editor).toBeEditable();
  await expect(save).toBeDisabled();

  const readOnly = instructions.getByRole("button", {
    name: "Trust",
    exact: true,
  });
  await readOnly.click();
  const readingPanel = instructions.getByRole("region", {
    name: "Trust",
    exact: true,
  });
  const readingBody = readingPanel.locator("[data-instruction-reading-area]");
  await expect(
    readingPanel.getByRole("button", { name: "Options for Trust" }),
  ).toHaveCount(0);
  await readOnly.press("Tab");
  await expect(readingBody).toBeFocused();
  await readingBody.press("End");
  await expect
    .poll(() => readingBody.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
});
