import { test, expect } from "./source-fixture.mjs";

test("profile verification checkmark follows the verified username when no full name is set", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/profiles.html?verified-name&no-full-name");
  await page
    .getByRole("button", { name: "View Viewer profile", exact: true })
    .click();
  const panel = page.getByRole("region", { name: "Profile details" });
  const name = panel.getByText("@viewer", { exact: true });
  const label = name.locator("..");
  const issuer = panel.getByText("Name verified by Example", { exact: true });
  await expect(name).toBeVisible();
  await expect(label.locator("svg")).toHaveCount(1);
  await expect(issuer.locator("svg")).toHaveCount(0);
});
