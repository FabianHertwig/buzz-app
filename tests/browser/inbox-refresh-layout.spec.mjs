import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";

test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  threadUnreadMentions: true,
  inboxDm: true,
  historyCounts: { alpha: 2, beta: 1 },
});

test("keyboard focus reveals Mark as read and marks the row read without opening it", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await openPage(page, "Activity");
  const inbox = page.getByRole("region", { name: "Activity", exact: true });
  const list = inbox.getByRole("list", { name: "Activity", exact: true });
  const rows = list.getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(inbox.getByText("Checking recent activity…")).toHaveCount(0);
  await expect(list).toHaveAttribute("aria-busy", "false");
  const row = rows.first();
  const openRow = row.getByRole("button", { name: /^Open / });
  const check = row.getByRole("button", { name: /^Mark as read / });
  await openRow.focus();
  await expect(check.locator("xpath=..")).toHaveCSS("opacity", "1");
  await expect(row.getByRole("img", { name: "Unread" })).toHaveCSS(
    "opacity",
    "0",
  );
  await expect(row.locator("[data-inbox-date]")).toHaveCSS("opacity", "1");
  await check.click();
  await expect(row.getByRole("img", { name: "Unread" })).toHaveCount(0);
  await expect(check).toHaveCount(0);
  await expect(rows).toHaveCount(3);
  await expect(row.locator("[data-inbox-date]")).toHaveCSS("opacity", "1");
  await expect(
    inbox.getByRole("region", { name: /^Conversation in / }),
  ).toHaveCount(0);
});
