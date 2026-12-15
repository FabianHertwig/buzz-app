import { generateSecretKey } from "nostr-tools";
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
  const create = app.report.publications.find(
    ({ event }) => event.kind === 9007,
  ).event;
  expect(create.tags).toContainEqual(["channel_type", "stream"]);
  expect(create.tags).not.toContainEqual(["t", "buzz.solo"]);
  await expect
    .poll(
      () =>
        app.report.publications.filter(
          ({ event }) => event.kind === 9 && event.content === "A shared draft",
        ).length,
    )
    .toBe(1);
});

test("New group chat opens a named private chat with the selected members before any message", async ({
  page,
  app,
}) => {
  const person = app.serveProfile(generateSecretKey(), { name: "Avery Chen" });
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await page.getByRole("button", { name: "New options", exact: true }).click();
  await page.getByRole("menuitem", { name: "New group chat" }).click();
  const dialog = page.getByRole("dialog", { name: "New group chat" });
  const name = dialog.getByRole("textbox", { name: "Name" });
  await expect(name).toBeFocused();
  const create = dialog.getByRole("button", { name: "Create chat" });
  await expect(create).toBeDisabled();
  const picker = dialog.getByRole("combobox", { name: "Message recipients" });
  await picker.fill("Avery");
  await page.getByRole("option", { name: /Avery Chen/ }).click();
  await picker.press("Tab");
  await expect(create).toBeFocused();
  await expect(create).toBeDisabled();
  await name.fill("Launch team");
  await picker.fill("Honey");
  await expect(create).toBeDisabled();
  await page.getByRole("option", { name: /Owned Honey/ }).click();
  await create.click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("region", { name: "Channel message history" }),
  ).toBeVisible();
  const row = page
    .getByRole("navigation", { name: "Subscribed channels" })
    .locator('[data-sidebar-section="channels"]')
    .getByRole("button", { name: "Launch team", exact: true });
  await expect(row).toHaveAttribute("aria-current", "page");
  const creates = app.report.publications.filter(
    ({ event }) => event.kind === 9007,
  );
  expect(creates).toHaveLength(1);
  const { tags } = creates[0].event;
  expect(tags).toEqual(
    expect.arrayContaining([
      ["name", "Launch team"],
      ["visibility", "private"],
      ["channel_type", "stream"],
    ]),
  );
  expect(tags.some(([tag]) => tag === "t" || tag === "ttl")).toBe(false);
  expect(tags.filter(([tag]) => tag === "p")).toEqual([
    ["p", person.pubkey],
    ["p", app.soloAgents[0].pubkey],
  ]);
  expect(app.report.publications.some(({ event }) => event.kind === 9)).toBe(
    false,
  );
});
