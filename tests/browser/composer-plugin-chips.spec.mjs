import { createHash } from "node:crypto";
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { hoverMessage } from "./message-actions.mjs";

test.use({ pluginFixtures: true, enabledPlugins: ["fixture.chips"] });

// A draft's plugin chips sit in a row above its text, never in it.
const draftRow = (page) => page.locator("[data-composer-dock]");

// True when an open popover sits wholly above the chip it opened from.
const above = async (popover, chip) => {
  const [p, c] = [await popover.boundingBox(), await chip.boundingBox()];
  return !!p && !!c && p.y + p.height <= c.y;
};

// True when a sent message draws the chip before its text.
const chipBeforeText = (chip, text) =>
  chip.evaluate((node, words) => {
    const row = node.closest("[data-message-id]");
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (walker.currentNode.textContent?.includes(words))
        return !!(
          node.compareDocumentPosition(walker.currentNode) &
          Node.DOCUMENT_POSITION_FOLLOWING
        );
    }
    return false;
  }, text);

test("a plugin's chip lists its items in the draft, removes one, and shows them read-only once sent", async ({
  page,
  app,
}) => {
  const published = [];
  await page.route("**/api/relay/primary/sign", (route) =>
    route.fulfill({ json: app.sign(route.request().postDataJSON()) }),
  );
  await page.route("**/api/relay/primary/publish", async (route) => {
    const event = route.request().postDataJSON();
    published.push(event);
    await route.fulfill({ json: { accepted: true, event_id: event.id } });
  });
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.click();
  await composer.pressSequentially("Please review");
  await page.getByRole("button", { name: "Attach plan" }).click();
  const chip = draftRow(page).getByRole("button", {
    name: "Launch plan",
    exact: true,
  });
  await expect(chip).toBeVisible();
  // The chip is in the row, not the text.
  await expect(composer.getByRole("button")).toHaveCount(0);
  await expect(composer).toHaveText("Please review");
  await expect(chip.locator("svg")).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("chip.png") });

  await page.getByRole("button", { name: "Revise plan" }).click();
  const revised = draftRow(page).getByRole("button", {
    name: "Launch plan v2, 3 items",
  });
  await expect(revised).toBeVisible();

  // Opened from the keyboard, the list takes focus, not a remove control.
  await revised.focus();
  await page.keyboard.press("Enter");
  const popover = page.getByRole("dialog", { name: "Launch plan v2" });
  await expect(popover).toBeVisible();
  await expect(popover).toBeFocused();
  await expect(popover.locator("[data-plan-item]")).toHaveText([
    "Ship the revised launch plan",
    "Notify partners on Monday",
    "Publish the release notes",
  ]);
  await expect(popover.getByRole("button", { name: "Done" })).toHaveCount(0);
  await page.waitForFunction(() =>
    document.getAnimations().every((motion) => motion.playState !== "running"),
  );
  await page.screenshot({ path: test.info().outputPath("popover.png") });

  // Removing a row keeps the popover open on the same chip, where it was.
  const before = await popover.boundingBox();
  await popover
    .getByRole("button", { name: "Remove: Notify partners on Monday" })
    .click();
  await expect(popover.locator("[data-plan-item]")).toHaveCount(2);
  await page.waitForFunction(() =>
    document.getAnimations().every((motion) => motion.playState !== "running"),
  );
  // It settles back on the chip within a few frames of measuring its new
  // height.
  const off = async () => {
    const box = await popover.boundingBox();
    return Math.max(
      Math.abs((box?.x ?? 0) - (before?.x ?? 0)),
      Math.abs(
        (box?.y ?? 0) +
          (box?.height ?? 0) -
          ((before?.y ?? 0) + (before?.height ?? 0)),
      ),
    );
  };
  await expect
    .poll(off, { intervals: [16, 16, 32], timeout: 300 })
    .toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => globalThis.planItemsRemoved)).toEqual([
    "notify",
  ]);
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(
    draftRow(page).getByRole("button", { name: "Launch plan v2, 2 items" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Send message" }).click();
  const messages = () => published.filter((event) => event.kind === 9);
  await expect.poll(() => messages().length).toBe(1);
  const [sent] = messages();
  expect(sent.content).toBe("Please review");
  const tag = sent.tags.find(([name]) => name === "buzz-tokens-v1");
  expect(JSON.parse(tag[1])).toEqual([
    {
      kind: "plugin",
      id: "launch",
      label: "Launch plan v2",
      owner: "fixture.chips/plans",
      items: [
        { id: "ship", text: "Ship the revised launch plan" },
        { id: "docs", text: "Publish the release notes" },
      ],
    },
  ]);
  // The chips are bound to the text they were signed with.
  expect(sent.tags).toContainEqual([
    "buzz-tokens-text",
    createHash("sha256").update(sent.content).digest("hex"),
  ]);
  await expect(
    draftRow(page).getByRole("button", { name: /Launch plan v2/ }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Attach plan" })).toBeVisible();

  // The sent message shows the same chip in a row before its text, its list
  // read-only. The draft is empty now, so the only such chip is the sent one.
  const sentChip = page.getByRole("button", {
    name: "Launch plan v2, 2 items",
  });
  await expect(sentChip).toBeVisible();
  expect(await chipBeforeText(sentChip, "Please review")).toBe(true);
  await sentChip.click();
  const readOnly = page.getByRole("dialog", { name: "Launch plan v2" });
  // It opens above the chip, leaving the message's text in view.
  await expect.poll(() => above(readOnly, sentChip)).toBe(true);
  expect(
    await above(
      readOnly,
      page
        .locator("[data-channel-timeline]")
        .getByText("Please review", { exact: true }),
    ),
  ).toBe(true);
  await expect(readOnly.locator("[data-plan-item]")).toHaveText([
    "Ship the revised launch plan",
    "Publish the release notes",
  ]);
  await expect(readOnly.getByRole("button")).toHaveCount(0);
});

test("a plugin draws its chip's items richer than text, in the draft and once sent", async ({
  page,
  app,
}) => {
  const published = [];
  await page.route("**/api/relay/primary/sign", (route) =>
    route.fulfill({ json: app.sign(route.request().postDataJSON()) }),
  );
  await page.route("**/api/relay/primary/publish", async (route) => {
    const event = route.request().postDataJSON();
    published.push(event);
    await route.fulfill({ json: { accepted: true, event_id: event.id } });
  });
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.click();
  await composer.pressSequentially("Here is my review of the plan");
  await page.getByRole("button", { name: "Attach comments" }).click();
  await draftRow(page)
    .getByRole("button", { name: "Comments, 3 items" })
    .click();
  const popover = page.getByRole("dialog", { name: "Comments" });
  const rows = popover.locator("[data-comment-item]");
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText("Line 12");
  await expect(rows.first()).toContainText(
    "We ship the redesign to everyone on Monday.",
  );
  await expect(rows.first()).toContainText(
    "Can we stage this behind a flag first?",
  );

  // Removing one leaves the label; the badge carries the count.
  await popover
    .getByRole("button", { name: "Remove: Support has the new macros ready." })
    .click();
  await page.keyboard.press("Escape");
  await expect(
    draftRow(page).getByRole("button", { name: "Comments, 2 items" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Send message" }).click();
  const messages = () => published.filter((event) => event.kind === 9);
  await expect.poll(() => messages().length).toBe(1);
  const [sent] = messages();
  expect(sent.content).toBe("Here is my review of the plan");
  const tag = sent.tags.find(([name]) => name === "buzz-tokens-v1");
  // Readers without the plugin get the same quote and note as text.
  expect(JSON.parse(tag[1])[0].items).toEqual([
    {
      id: "c1",
      text: "> We ship the redesign to everyone on Monday.\nCan we stage this behind a flag first?",
    },
    {
      id: "c3",
      text: "> Rollback takes about an hour.\nThat feels long. Do we have a faster path?",
    },
  ]);

  const sentChip = page.getByRole("button", { name: "Comments, 2 items" });
  expect(await chipBeforeText(sentChip, "Here is my review")).toBe(true);
  await sentChip.click();
  const readOnly = page.getByRole("dialog", { name: "Comments" });
  await expect.poll(() => above(readOnly, sentChip)).toBe(true);
  await expect(readOnly.locator("[data-comment-item]")).toHaveCount(2);
  await expect(readOnly.getByRole("button")).toHaveCount(0);
});

test("removing a row from the keyboard keeps focus in the popover", async ({
  page,
  app,
}) => {
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.click();
  await composer.pressSequentially("Please review");
  await page.getByRole("button", { name: "Attach plan" }).click();
  await page.getByRole("button", { name: "Revise plan" }).click();
  const chip = draftRow(page).getByRole("button", {
    name: "Launch plan v2, 3 items",
  });
  await chip.focus();
  await page.keyboard.press("Enter");
  const popover = page.getByRole("dialog", { name: "Launch plan v2" });
  await expect(popover).toBeFocused();
  const remove = (text) =>
    popover.getByRole("button", { name: `Remove: ${text}` });

  // Focus moves on to the next row's remove control.
  await page.keyboard.press("Tab");
  await expect(remove("Ship the revised launch plan")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(popover.locator("[data-plan-item]")).toHaveCount(2);
  await expect(popover).toBeVisible();
  await expect(remove("Notify partners on Monday")).toBeFocused();

  // With no row after it, focus goes back to the one before.
  await page.keyboard.press("Tab");
  await expect(remove("Publish the release notes")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(popover.locator("[data-plan-item]")).toHaveText([
    "Notify partners on Monday",
  ]);
  await expect(remove("Notify partners on Monday")).toBeFocused();
});

test("a sent chip's long list scrolls from the keyboard", async ({
  page,
  app,
}) => {
  const published = [];
  await page.route("**/api/relay/primary/sign", (route) =>
    route.fulfill({ json: app.sign(route.request().postDataJSON()) }),
  );
  await page.route("**/api/relay/primary/publish", async (route) => {
    const event = route.request().postDataJSON();
    published.push(event);
    await route.fulfill({ json: { accepted: true, event_id: event.id } });
  });
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.click();
  await composer.pressSequentially("Before launch");
  await page.getByRole("button", { name: "Attach checklist" }).click();
  await expect(
    draftRow(page).getByRole("button", { name: "Checklist, 24 items" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Send message" }).click();
  await expect
    .poll(() => published.filter((event) => event.kind === 9).length)
    .toBe(1);

  // The draft is empty now, so the only such chip is the sent one.
  const sent = page.getByRole("button", { name: "Checklist, 24 items" });
  await sent.focus();
  await page.keyboard.press("Enter");
  const popover = page.getByRole("dialog", { name: "Checklist" });
  await expect(popover).toBeFocused();
  const last = popover.getByText("Step 24", { exact: true });
  await expect(last).not.toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(
    popover.getByRole("list", { name: "Checklist items" }),
  ).toBeFocused();
  await page.keyboard.press("End");
  await expect(last).toBeInViewport();
});

test.describe("an edit of a sent message", () => {
  // The relay keeps what it publishes, so the message can be edited.
  test.use({ productionBroker: true });

  test("opens with its chip in the row and signs it, items and all, with the edited text", async ({
    page,
    app,
  }) => {
    const published = () => app.report.publications.map(({ event }) => event);
    await open(page, app);
    // The viewer's message with a plan chip, as the relay holds it.
    const content = "Please review";
    const plan = {
      kind: "plugin",
      id: "launch",
      label: "Launch plan v2",
      owner: "fixture.chips/plans",
      items: [
        { id: "ship", text: "Ship the revised launch plan" },
        { id: "notify", text: "Notify partners on Monday" },
        { id: "docs", text: "Publish the release notes" },
      ],
    };
    app.append("primary", "alpha", content, true, true, undefined, undefined, [
      ["buzz-tokens-v1", JSON.stringify([plan])],
      ["buzz-tokens-text", createHash("sha256").update(content).digest("hex")],
    ]);

    // The edit opens with the chip in the row above its text.
    const row = page.locator("[data-channel-timeline] [data-message-id]", {
      hasText: "Please review",
    });
    await hoverMessage(row);
    await row.getByRole("button", { name: "More message actions" }).click();
    await page
      .getByRole("menuitem", { name: "Edit message", exact: true })
      .click();
    const editor = page.getByRole("textbox", {
      name: "Edit message",
      exact: true,
    });
    await expect(editor).toBeFocused();
    await expect(
      draftRow(page).getByRole("button", { name: "Launch plan v2, 3 items" }),
    ).toBeVisible();
    await expect(editor.getByRole("button")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(" today");
    await page.getByRole("button", { name: "Save changes" }).click();
    const edits = () => published().filter((event) => event.kind === 40003);
    await expect.poll(() => edits().length).toBe(1);
    const [edit] = edits();
    expect(edit.content).toBe("Please review today");
    const tag = edit.tags.find(([name]) => name === "buzz-tokens-v1");
    expect(JSON.parse(tag[1])).toEqual([plan]);
    expect(edit.tags).toContainEqual([
      "buzz-tokens-text",
      createHash("sha256").update(edit.content).digest("hex"),
    ]);
    // The edited message still draws the chip before its text.
    const sentChip = page
      .locator("[data-channel-timeline]")
      .getByRole("button", { name: "Launch plan v2, 3 items" });
    await expect(sentChip).toBeVisible();
    expect(await chipBeforeText(sentChip, "Please review today")).toBe(true);
  });

  test("changes its chip in the row, whatever the text becomes", async ({
    page,
    app,
  }) => {
    const published = () => app.report.publications.map(({ event }) => event);
    await open(page, app);
    const content = "Have a look";
    const plan = {
      kind: "plugin",
      id: "launch",
      label: "Launch plan v2",
      owner: "fixture.chips/plans",
      items: [
        { id: "ship", text: "Ship the revised launch plan" },
        { id: "notify", text: "Notify partners on Monday" },
        { id: "docs", text: "Publish the release notes" },
      ],
    };
    app.append("primary", "alpha", content, true, true, undefined, undefined, [
      ["buzz-tokens-v1", JSON.stringify([plan])],
      ["buzz-tokens-text", createHash("sha256").update(content).digest("hex")],
    ]);
    const row = page.locator("[data-channel-timeline] [data-message-id]", {
      hasText: "Have a look",
    });
    await hoverMessage(row);
    await row.getByRole("button", { name: "More message actions" }).click();
    await page
      .getByRole("menuitem", { name: "Edit message", exact: true })
      .click();
    const editor = page.getByRole("textbox", {
      name: "Edit message",
      exact: true,
    });
    await expect(editor).toBeFocused();
    await expect(editor.getByRole("button")).toHaveCount(0);
    // The whole text replaced, the chip stays in the row.
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("Never mind");
    const chip = draftRow(page).getByRole("button", {
      name: "Launch plan v2, 3 items",
    });
    await expect(chip).toBeVisible();
    await chip.click();
    await page
      .getByRole("button", { name: "Remove: Ship the revised launch plan" })
      .click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Save changes" }).click();
    const edits = () => published().filter((event) => event.kind === 40003);
    await expect.poll(() => edits().length).toBe(1);
    const [edit] = edits();
    expect(edit.content).toBe("Never mind");
    const tag = edit.tags.find(([name]) => name === "buzz-tokens-v1");
    expect(JSON.parse(tag[1])).toEqual([
      { ...plan, items: plan.items.slice(1) },
    ]);
  });
});
