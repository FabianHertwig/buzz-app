import { test, expect } from "./source-fixture.mjs";
import { hoverRow, virtuaIdle } from "./timeline.mjs";

test.use({ video: "on", viewport: { width: 740, height: 520 } });

test("a viewer can act on an expanded card and reopen minimized cards from either presentation", async ({
  page,
}) => {
  await page.goto(
    "/tests/fixtures/activity-groups.html?thread-title&gutter&cards",
  );
  const history = page.getByRole("region", { name: "Channel message history" });
  const button = (name) => page.getByRole("button", { name });
  const mark = button(/Forecast: Clear skies/);
  const invite = button(/Invitation: Saturday picnic/);
  await expect(mark).toBeVisible();
  await expect(invite).toHaveCount(0);
  await button("Accept invitation").press("Enter");
  await expect(invite).toBeFocused();
  await virtuaIdle(page, history);
  await hoverRow(page, mark, history);
  await button(/Show message: .*Clear skies/).click();
  const line = button(/Forecast by .*Clear skies/);
  await expect(line).toBeFocused();
  await expect(page.getByText(/Sunny from/)).toBeVisible();
  await line.press("Escape");
  await expect(line).toHaveCount(0);
  await button("Compact rows").click();
  await expect(mark).toHaveCount(0);
  await expect(line).toBeVisible();
  const invitation = button(/Invitation by .*Saturday picnic/);
  await invitation.click();
  await expect(page.getByText(/Meet by the boathouse/)).toBeVisible();
  await invitation.click();
  await expect(page.getByText(/Meet by the boathouse/)).toBeHidden();
});

test("a Solo gutter tray opens an existing thread but expands a reply-free title inline", async ({
  page,
}) => {
  await page.goto(
    "/tests/fixtures/activity-groups.html?thread-title&gutter&solo",
  );
  const button = (name) => page.getByRole("button", { name });
  await button("Channel actions").click();
  await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
  await page.keyboard.press("Escape");
  const history = page.getByRole("region", { name: "Channel message history" });
  await virtuaIdle(page, history);
  await hoverRow(page, button("2 updates"), history);
  await button(/Show message: .*Second thread title/).click();
  const line = button(/Message by .*Second thread title/);
  await expect(line).toBeFocused();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByText("Second thread title", { exact: true }),
  ).toHaveCount(2);
  await line.click();
  await expect(line).toHaveAttribute("aria-expanded", "false");
  await button(/Thread by .*Thread title fixture/).click();
  await expect(page.getByText(/Opened thread/)).toBeVisible();
});
