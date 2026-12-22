import { test, expect } from "./source-fixture.mjs";

test("verified profiles keep the public key available behind identity details", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/profiles.html?verified-name&no-full-name");
  await page
    .getByRole("button", { name: "View Viewer profile", exact: true })
    .click();
  const panel = page.getByRole("region", { name: "Profile details" });
  const key = panel.getByRole("button", { name: "Copy npub" });
  const details = panel.getByRole("button", { name: "Identity details" });
  await expect(details).toBeVisible();
  await expect(key).toBeHidden();
  await details.click();
  await expect(key).toBeVisible();
  await expect(panel.getByText("Name verified by Example")).toBeVisible();
  await details.click();
  await expect(key).toBeHidden();
});
