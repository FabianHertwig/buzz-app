import { test, expect } from "./source-fixture.mjs";

test("verified profiles offer the username without a public key or identity controls", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/profiles.html?verified-name&no-full-name");
  await page
    .getByRole("button", { name: "View Viewer profile", exact: true })
    .click();
  const panel = page.getByRole("region", { name: "Profile details" });
  await expect(
    panel.getByRole("button", { name: "Copy username" }),
  ).toBeVisible();
  await expect(panel.getByRole("button", { name: "Copy npub" })).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "Identity details" }),
  ).toHaveCount(0);
  await expect(panel.getByText(/Name verified by/)).toHaveCount(0);
});
