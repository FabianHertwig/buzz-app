import { generateSecretKey } from "nostr-tools";
import { test, expect } from "./fixture.mjs";
import { clickSidebarHeadingAction, openPage } from "./navigation.mjs";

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
  await openPage(page, "Messages");
  await clickSidebarHeadingAction(
    page.getByRole("button", { name: "New Solo chat", exact: true }),
  );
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
  expect(create.tags).toContainEqual(["t", "buzz.chat"]);
  const id = create.tags.find(([tag]) => tag === "h")[1];
  await openPage(page, "Messages");
  const chat = page.locator(
    `[data-sidebar-section="solo"] button[data-channel-id="${id}"]`,
  );
  await expect(chat).toBeVisible();
  await chat.click();
  const sent = app.report.publications.find(
    ({ event }) => event.kind === 9,
  ).event;
  const message = page.locator(`[data-message-id="${sent.id}"]`);
  const reply = message.getByRole("button", { name: "Reply", exact: true });
  const pill = page.getByRole("button", { name: /Change agents$/ });
  await expect(pill).toBeVisible();
  await message.hover();
  await expect(reply).toHaveCount(0);
  const composer = page.getByRole("textbox", { name: /^Message / });
  await composer.fill("Keep going");
  await composer.press("Enter");
  await expect
    .poll(
      () =>
        app.report.publications.find(
          ({ event }) => event.content === "Keep going",
        )?.event.tags,
    )
    .toContainEqual(["p", app.soloAgents[0].pubkey]);
  await composer.fill("Before the audience changed");
  app.setChannelMetadata(id, [
    ["name", "A shared draft"],
    ["t", "stream"],
    ["t", "buzz.chat"],
    ["P", app.viewer],
    ["public"],
  ]);
  const published = page.locator(
    `[data-sidebar-section="channels"] button[data-channel-id="${id}"]`,
  );
  await expect(published.getByTitle(/Public/)).toBeVisible();
  await expect(published).toHaveAccessibleDescription(/Public/);
  await expect(chat).toHaveCount(0);
  await expect(pill).toHaveCount(0);
  await message.hover();
  await expect(reply).toBeVisible();
  await composer.press("Enter");
  const warning = page.getByRole("alertdialog", {
    name: "Send to a wider audience?",
  });
  await expect(warning).toContainText("Everyone in the community");
  await warning.getByRole("button", { name: "Cancel" }).click();
  await expect(composer).toHaveText("Before the audience changed");
  const sentDraft = () =>
    app.report.publications.filter(
      ({ event }) => event.content === "Before the audience changed",
    );
  expect(sentDraft()).toHaveLength(0);
  await page.reload();
  await openPage(page, "Messages");
  await expect(published).toBeVisible();
  await published.click();
  await expect(composer).toHaveText("Before the audience changed");
  // The editor can reopen from cache before the live access check completes.
  await expect(
    page.getByRole("button", { name: /^Public chat\. .* Share$/ }),
  ).toBeVisible();
  await expect(composer).toHaveAttribute("contenteditable", "true");
  await composer.press("Enter");
  await expect(warning).toContainText("Everyone in the community");
  expect(sentDraft()).toHaveLength(0);
  await warning.getByRole("button", { name: "Send anyway" }).click();
  await expect.poll(sentDraft).toHaveLength(1);
  await expect
    .poll(
      () =>
        app.report.publications.filter(
          ({ event }) => event.kind === 9 && event.content === "A shared draft",
        ).length,
    )
    .toBe(1);
});

for (const visibility of ["private", "open"]) {
  test(`New group chat creates one ${visibility} chat with selected members before any message`, async ({
    page,
    app,
  }) => {
    const person = app.serveProfile(generateSecretKey(), {
      name: "Avery Chen",
    });
    await page.goto(app.origin);
    await openPage(page, "Messages");
    await clickSidebarHeadingAction(
      page.getByRole("button", { name: "New group chat", exact: true }),
    );
    const dialog = page.getByRole("dialog", { name: "New group chat" });
    const name = dialog.getByRole("textbox", { name: "Name" });
    await expect(name).toBeFocused();
    const toggle = dialog.getByRole("switch", { name: "Public" });
    await expect(toggle).not.toBeChecked();
    const create = dialog.getByRole("button", {
      name: /^Create (public )?chat$/,
    });
    await expect(create).toBeDisabled();
    const ongoing = dialog.getByRole("radio", { name: "Ongoing" });
    await expect(ongoing).toBeChecked();
    if (visibility === "private") {
      await ongoing.press("ArrowDown");
      await dialog.getByRole("button", { name: "Decrease duration" }).click();
    }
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
    await toggle.click();
    await expect(dialog).toHaveAccessibleDescription(
      /Everyone in this community/,
    );
    await expect(create).toHaveAccessibleName("Create public chat");
    if (visibility === "private") {
      await toggle.click();
      await expect(create).toHaveAccessibleName("Create chat");
    }
    await create.click();
    await expect(dialog).toBeHidden();
    await expect(
      page.getByRole("region", { name: "Channel message history" }),
    ).toBeVisible();
    const row = page
      .getByRole("navigation", { name: "Subscribed channels" })
      .locator(`[data-sidebar-section="channels"]`)
      .getByRole("button", { name: /^Launch team/ });
    await expect(row).toHaveAttribute("aria-current", "page");
    const creates = app.report.publications.filter(
      ({ event }) => event.kind === 9007,
    );
    expect(creates).toHaveLength(1);
    const { tags } = creates[0].event;
    expect(tags).toEqual(
      expect.arrayContaining([
        ["name", "Launch team"],
        ["visibility", visibility],
        ["channel_type", "stream"],
      ]),
    );
    expect(tags.some(([tag]) => tag === "t")).toBe(false);
    expect(tags.filter(([tag]) => tag === "ttl")).toEqual(
      visibility === "private" ? [["ttl", "86400"]] : [],
    );
    expect(tags.filter(([tag]) => tag === "p")).toEqual([
      ["p", person.pubkey],
      ["p", app.soloAgents[0].pubkey],
    ]);
    expect(app.report.publications.some(({ event }) => event.kind === 9)).toBe(
      false,
    );
    await firstSentence(page, app, tags);
    await page.reload();
    await openPage(page, "Messages");
    await expect(row).toBeVisible();
    if (visibility === "private")
      await expect(
        row.getByRole("img", { name: /Temporary.*1 day/ }),
      ).toBeVisible();
  });
}

async function firstSentence(page, app, tags) {
  await expect(
    page.locator("[data-message-composer] [role=textbox]:focus"),
  ).toBeVisible();
  await page.keyboard.type("Ready note");
  await page.keyboard.press("Enter");
  const events = (kind) =>
    app.report.publications.filter(({ event }) => event.kind === kind);
  await expect.poll(() => events(9).length).toBe(1);
  expect(events(9007)).toHaveLength(1);
  expect(events(9)[0].event.content).toBe("Ready note");
  expect(events(9)[0].event.tags).toContainEqual(
    tags.find(([key]) => key === "h"),
  );
}

for (const [startPrivate, toggle] of [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
]) {
  test(`New public chat keeps focus and sends to the created chat (start private: ${startPrivate}, toggle: ${toggle})`, async ({
    page,
    app,
  }) => {
    await page.addInitScript((enabled) => {
      localStorage.setItem(
        "buzz-new-channels-private.v1",
        enabled ? "on" : "off",
      );
    }, startPrivate);
    await page.goto(app.origin);
    await openPage(page, "Messages");
    await clickSidebarHeadingAction(
      page.getByRole("button", { name: "New public chat", exact: true }),
    );
    const dialog = page.getByRole("dialog");
    const privacy = dialog.getByRole("switch", { name: "Private" });
    await expect(privacy).toBeChecked({ checked: startPrivate });
    if (toggle) {
      await privacy.click();
      await dialog.getByRole("button", { name: "Continue" }).click();
    }
    await dialog.getByRole("textbox", { name: "Name" }).fill("Test room");
    await dialog.getByRole("button", { name: "Create channel" }).click();
    await expect(dialog).toBeHidden();
    const { tags } = app.report.publications.find(
      ({ event }) => event.kind === 9007,
    ).event;
    expect(tags).toContainEqual([
      "visibility",
      startPrivate !== toggle ? "private" : "open",
    ]);
    await firstSentence(page, app, tags);
  });
}

test.describe("custom chat sections", () => {
  test.use({ savedSidebar: true });
  test("the Team header opens channel creation and a workspace keeps a group as its access changes", async ({
    page,
    app,
  }) => {
    await page.goto(app.origin);
    await openPage(page, "Messages");
    const headings = page.locator(
      'summary:is([aria-label="Solo"],[aria-label="Team"],[aria-label="Public"])',
    );
    await expect(headings).toHaveCount(2);
    expect(
      await headings.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("aria-label")),
      ),
    ).toEqual(["Solo", "Team"]);
    await clickSidebarHeadingAction(
      page.getByRole("button", { name: "New public chat", exact: true }),
    );
    const channel = page.getByRole("dialog", { name: "Create a channel" });
    await expect(
      channel.getByRole("switch", { name: /Private/i }),
    ).not.toBeChecked();
    await page.keyboard.press("Escape");
    const work = page.locator('[data-sidebar-section="group:work"]');
    await clickSidebarHeadingAction(
      work.getByRole("button", { name: "New options in Work" }),
    );
    for (const name of [
      "New Solo chat",
      "New group chat",
      "New public chat",
      "New DM",
    ])
      await expect(
        page.getByRole("menuitem", { name, exact: true }),
      ).toBeVisible();
    await page.getByRole("menuitem", { name: "New group chat" }).click();
    const dialog = page.getByRole("dialog", { name: "New group chat" });
    await dialog.getByRole("textbox", { name: "Name" }).fill("Work planning");
    await dialog
      .getByRole("combobox", { name: "Message recipients" })
      .fill("Honey");
    await page.getByRole("option", { name: /Owned Honey/ }).click();
    await dialog.getByRole("button", { name: "Create chat" }).click();
    await expect(dialog).toBeHidden();
    const row = work.getByRole("button", {
      name: "Work planning",
      exact: true,
    });
    await expect(row).toBeVisible();
    const id = await row.getAttribute("data-channel-id");
    app.setChannelMetadata(id, [
      ["name", "Work planning"],
      ["t", "stream"],
      ["P", app.viewer],
      ["public"],
    ]);
    await expect(row.getByTitle(/Public/)).toBeVisible();
    await page.reload();
    await openPage(page, "Messages");
    await expect(row.getByTitle(/Public/)).toBeVisible();
  });
});
