import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { test, expect } from "./fixture.mjs";
import { communitySwitcher } from "./navigation.mjs";
import { open } from "./timeline.mjs";

// Both fixture communities list an Alpha with the same ID.
test.use({
  historyCounts: { alpha: 3, beta: 0 },
});

test("a link that names its community opens there, never here", async ({
  page,
  app,
}) => {
  const linked = finalizeEvent(
    {
      kind: 9,
      content: "Only in the secondary community",
      created_at: app.histories.get("secondary/alpha").at(-1).created_at + 1,
      tags: [["h", "alpha"]],
    },
    generateSecretKey(),
  );
  app.histories.get("secondary/alpha").push(linked);
  const link = (host) =>
    `<buzz://message?channel=alpha&id=${linked.id}&relay=${encodeURIComponent(`wss://${host}`)}>`;
  await open(page, app);
  const post = async (text) => {
    const { id } = app.append("primary", "alpha", text);
    return page
      .locator(`[data-channel-timeline] [data-message-id="${id}"]`)
      .getByRole("link");
  };
  const unjoined = await post(`Elsewhere ${link("unjoined.example")}`);
  const joined = await post(`See ${link("secondary.example")}`);
  await joined.click();
  await expect(communitySwitcher(page, "Secondary")).toBeVisible();
  await expect(page.getByText(linked.content).first()).toBeVisible();
  // This community never heard of the other's message.
  expect(
    app.report.queries.filter(
      ({ community, filter }) =>
        community === "primary" && JSON.stringify(filter).includes(linked.id),
    ),
  ).toEqual([]);

  await page.goBack();
  await expect(communitySwitcher(page, "Primary")).toBeVisible();
  await unjoined.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("You don’t have access to this")).toBeVisible();
});
