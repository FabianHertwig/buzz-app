import { test, expect } from "./fixture.mjs";
import { newChat } from "./navigation.mjs";

// Browser-only: whether the toolbar fits depends on real layout.
test.use({ productionBroker: true, scheduledSends: true });

test("a narrow composer keeps one row, folding tools into More tools one at a time from the right", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  const form = page.getByRole("form", { name: /Send a message to/ }).first();
  const toolbar = (name) => form.getByRole("button", { name, exact: true });
  const more = toolbar("More tools");
  await expect(toolbar("Attach files")).toBeVisible();
  await expect(more).toHaveCount(0);

  await page.getByRole("textbox", { name: /^Message/ }).click();
  await page.keyboard.type("Ship notes");
  // The composer's own width decides, not the window's.
  // A resize folds before the next frame paints, so read after one.
  const width = (px) =>
    form.evaluate((el, px) => {
      el.style.width = `${px}px`;
      return new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    }, px);
  // The menu can still own focus when the row loses its trigger.
  await toolbar("Schedule send").click();
  const pickDate = page.getByRole("menuitem", { name: /^Pick date/ });
  await expect(pickDate).toBeVisible();
  await width(140);
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();

  // The date picker opens from either menu and outlives it.
  const draft = page.getByRole("textbox", { name: /^Message/ });
  for (const fromMore of [true, false]) {
    if (fromMore) {
      await more.click();
      await page.getByRole("menuitem", { name: "Schedule send" }).hover();
    } else await toolbar("Schedule send").click();
    await pickDate.click();
    const picker = page.locator("[data-schedule-popover]");
    await expect(picker).toBeVisible();
    await width(fromMore ? 780 : 140);
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(fromMore ? draft : more).toBeFocused();
  }
  await width(780);
  // Every visible control shares one row, with Send last.
  const oneRow = async () => {
    const boxes = await form
      .locator("[data-composer-toolbar] button:visible")
      .evaluateAll((buttons) =>
        buttons.map((button) => {
          const box = button.getBoundingClientRect();
          return { mid: box.top + box.height / 2, right: box.right };
        }),
      );
    const mids = new Set(boxes.map((box) => Math.round(box.mid)));
    expect(mids.size).toBe(1);
    const send = await toolbar("Send message").boundingBox();
    expect(Math.max(...boxes.map((box) => box.right))).toBe(
      (send?.x ?? 0) + (send?.width ?? 0),
    );
  };
  // The toolbar's buttons in order, left to right, past the recipients.
  const row = () =>
    form
      .locator("[data-composer-toolbar] button:visible")
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute("aria-label")),
      );
  const wide = await row();
  // Narrowing a pixel at a time, controls leave from the right end, the
  // first two together, and never come back while it narrows.
  const left = [];
  for (let px = 700; px >= 124; px -= 4) {
    await width(px);
    await oneRow();
    const now = await row();
    for (const name of wide.toReversed())
      if (!now.includes(name) && !left.includes(name)) left.push(name);
    for (const name of left) expect(now).not.toContain(name);
  }
  const leaving = wide.filter(
    (name) => name !== "Send message" && left.includes(name),
  );
  expect(left.slice(0, leaving.length)).toEqual(leaving.toReversed());
  await expect(page.getByRole("textbox", { name: /^Message/ })).toHaveText(
    "Ship notes",
  );

  // Emoji is the last to leave and leads the menu; its picker opens from
  // More tools and Escape returns there.
  await expect(toolbar("Emoji and GIFS")).toHaveCount(0);
  await more.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem").first()).toHaveText("Emoji and GIFs");
  await expect(
    menu.getByRole("menuitem", { name: "Attach files" }),
  ).toBeVisible();
  await menu.getByRole("menuitem", { name: "Emoji and GIFs" }).click();
  await expect(
    page.getByRole("dialog", { name: "Emoji picker" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();

  // If More tools disappears when the picker closes, the draft takes focus.
  await width(140);
  await more.click();
  await menu.getByRole("menuitem", { name: "Emoji and GIFs" }).click();
  await expect(
    page.getByRole("searchbox", { name: "Search emoji" }),
  ).toBeFocused();
  await width(450);
  await page.keyboard.press("Escape");
  await expect(more).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: /^Message/ })).toBeFocused();

  // Wider, emoji is back and schedule still opens from the menu.
  await width(260);
  await expect(toolbar("Emoji and GIFS")).toBeVisible();
  await more.click();
  await menu.getByRole("menuitem", { name: "Schedule send" }).hover();
  await expect(page.getByRole("menuitem", { name: /^Tomorrow/ })).toBeVisible();
  // Off the menu, so a menu that opens there again isn't hovered.
  await page.mouse.move(0, 0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem", { name: /^Tomorrow/ })).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  // Formatting from the menu by keyboard, and back to the folded row.
  await width(160);
  await expect(toolbar("Toggle formatting")).toHaveCount(0);
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    menu.getByRole("menuitem", { name: "Formatting" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(toolbar("Close formatting")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(more).toBeFocused();

  // With the mouse, typing goes on in the draft.
  await more.click();
  await menu.getByRole("menuitem", { name: "Formatting" }).click();
  await expect(toolbar("Close formatting")).toBeVisible();
  await page.keyboard.type(" today");
  await expect(page.getByRole("textbox", { name: /^Message/ })).toHaveText(
    "Ship notes today",
  );
  await toolbar("Close formatting").click();
  await expect(more).toBeVisible();

  // An open menu holds the fold until it closes.
  await more.click();
  await width(900);
  await expect(menu).toBeVisible();
  await expect(more).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toolbar("Attach files")).toBeVisible();
  await expect(more).toHaveCount(0);
});

test.describe("in Solo", () => {
  const agent = "Juniper of the Long Meadows";
  const workspace = "Community garden spring planning";
  test.use({
    channelLifecycle: true,
    newChatCreation: true,
    soloAgentNames: [agent],
    savedSidebar: [{ id: "garden", name: workspace, order: 1 }],
  });

  test("a long agent name shortens to keep Send inside, and tools come back when the workspace takes less room", async ({
    page,
    app,
  }) => {
    await page.goto(app.origin);
    await newChat(page);
    const draft = page.getByRole("textbox", { name: "Message your agents" });
    const form = page.locator("form").filter({ has: draft }).first();
    const button = (name) => form.getByRole("button", { name, exact: true });
    const pill = button(`Sending to ${agent}. Change agents`);
    const more = button("More tools");
    const width = (px) =>
      form.evaluate((el, px) => {
        el.style.width = `${px}px`;
        return new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      }, px);
    await expect(pill).toBeVisible();
    for (const px of [280, 240, 200]) {
      await width(px);
      const edge = await form.boundingBox();
      for (const control of [pill, button("Send message")]) {
        const box = await control.boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(edge.x);
        expect(box.x + box.width).toBeLessThanOrEqual(edge.x + edge.width);
      }
      // The name gives way before the tools take a second line.
      if (px < 240) continue;
      const mid = async (control) => {
        const box = await control.boundingBox();
        return Math.round(box.y + box.height / 2);
      };
      expect(await mid(more)).toBe(await mid(pill));
    }

    await width(900);
    await button("Add workspace").click();
    await expect(
      page.getByRole("menuitemradio", { name: workspace }),
    ).toBeVisible();
    await width(240);
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();

    await width(900);
    await button("Add workspace").click();
    await page.getByRole("menuitemradio", { name: workspace }).click();
    await expect(button(`Workspace: ${workspace}`)).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await width(560);
    await more.click();
    await page.getByRole("menuitem", { name: /^Workspace/ }).click();
    await page.getByRole("menuitemradio", { name: "No workspace" }).click();
    await expect(button("Add workspace")).toBeVisible();
    await expect(more).toHaveCount(0);
  });
});

test("More tools opens the emoji picker over a tall draft and returns to it after a pick", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  const form = page.getByRole("form", { name: /Send a message to/ }).first();
  await page.setViewportSize({ width: 500, height: 500 });
  await form.evaluate((el) => {
    el.style.marginInlineStart = "auto";
    el.style.width = "140px";
  });
  const more = form.getByRole("button", { name: "More tools", exact: true });
  const picker = page.getByRole("dialog", { name: "Emoji picker" });
  const draft = page.getByRole("textbox", { name: /^Message/ });
  await draft.click();
  await draft.evaluate((element) => {
    element.focus();
    document.execCommand(
      "insertText",
      false,
      Array(16).fill("draft").join("\n"),
    );
  });
  await more.click();
  await page.getByRole("menuitem", { name: "Emoji and GIFs" }).click();
  const search = picker.getByRole("searchbox", { name: "Search emoji" });
  await expect(search).toBeFocused();
  // In a short window the picker used to open entirely beside the composer.
  const box = await picker.boundingBox();
  const draftBox = await form.boundingBox();
  expect(
    box.x < draftBox.x + draftBox.width && box.x + box.width > draftBox.x,
  ).toBe(true);

  await search.fill("grinning");
  await picker.getByRole("button", { name: "😀", exact: true }).click();
  await expect(draft).toContainText("😀");
  await expect(draft).toBeFocused();
});
