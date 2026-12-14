import { test, expect } from "./fixture.mjs";
import { newChat, openPage } from "./navigation.mjs";

test.use({
  pluginFixtures: true,
  productionBroker: true,
  channelLifecycle: true,
  newChatCreation: true,
  channelWriteKinds: [9, 9007, 30315],
  soloAgentNames: ["Owned Honey"],
  video: "on",
});

test("a native draft resumes in a plugin and starts one chat", async ({
  page,
  app,
}) => {
  await page.goto(`${app.origin}/?new-chat-fixture`);
  await newChat(page);
  await page
    .getByRole("textbox", { name: "Message your agents" })
    .fill("A shared draft");
  await openPage(page, "New chat fixture");
  const prompt = page.getByRole("textbox", { name: "Message your agents" });
  await expect(prompt).toHaveText("A shared draft");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(
    page.getByRole("heading", { name: "New chat", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator("[data-fixture-chat]")).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Channel message history" })
      .getByText("A shared draft", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(
      () =>
        app.report.publications.filter(({ event }) => event.kind === 9007)
          .length,
    )
    .toBe(1);
  await expect
    .poll(
      () =>
        app.report.publications.filter(
          ({ event }) => event.kind === 9 && event.content === "A shared draft",
        ).length,
    )
    .toBe(1);
});
