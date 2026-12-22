import { test, expect } from "./source-fixture.mjs";

test("verified profiles offer the username without a public key or identity controls", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/profiles.html?verified-name&no-full-name");
  const trigger = page.getByRole("button", {
    name: "View Viewer profile",
    exact: true,
  });
  await trigger.hover();
  const preview = page.getByRole("dialog", { name: "Viewer profile preview" });
  await expect(preview.getByText("Viewer", { exact: true })).toBeVisible();
  await expect(preview.getByText("@viewer", { exact: true })).toHaveCount(0);
  await preview.getByRole("button", { name: "View profile" }).click();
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

test("hover and opened profile both prefer the verified full name", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/profiles.html?verified-name");
  await page
    .getByRole("button", { name: "View Viewer profile", exact: true })
    .hover();
  const preview = page.getByRole("dialog", { name: "Viewer profile preview" });
  await expect(
    preview.getByText("Viewer Example", { exact: true }),
  ).toBeVisible();
  await preview.getByRole("button", { name: "View profile" }).click();
  await expect(
    page
      .getByRole("region", { name: "Profile details" })
      .getByRole("heading", { name: "Viewer Example", exact: true }),
  ).toBeVisible();
});
