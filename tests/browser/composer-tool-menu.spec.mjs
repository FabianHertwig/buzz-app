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

test("a tall draft gives emoji the same place from More tools as from the toolbar", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  const form = page.getByRole("form", { name: /Send a message to/ }).first();
  await page.setViewportSize({ width: 500, height: 500 });
  await form.evaluate((el) => {
    el.style.marginInlineStart = "auto";
  });
  const more = form.getByRole("button", { name: "More tools", exact: true });
  const picker = page.getByRole("dialog", { name: "Emoji picker" });
  const draft = page.getByRole("textbox", { name: /^Message/ });
  const open = async (width, press) => {
    await form.evaluate((el, width) => {
      el.style.width = `${width}px`;
    }, width);
    await press();
    await expect(picker).toBeVisible();
    await expect(picker).toHaveCSS("opacity", "1");
    const box = await picker.boundingBox();
    const draftBox = await form.boundingBox();
    expect(box.x + box.width).toBeGreaterThan(draftBox.x);
    expect(box.x).toBeLessThan(draftBox.x + draftBox.width);
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    return box.y;
  };
  await draft.click();
  await draft.evaluate((element) => {
    element.focus();
    document.execCommand(
      "insertText",
      false,
      Array(16).fill("draft").join("\n"),
    );
  });
  const fromToolbar = await open(260, () =>
    form.getByRole("button", { name: "Emoji and GIFS", exact: true }).click(),
  );
  const fromMenu = await open(140, async () => {
    await more.click();
    await page.getByRole("menuitem", { name: "Emoji and GIFs" }).click();
  });
  expect(fromMenu).toBeCloseTo(fromToolbar, 0);
});
