import { test, expect } from "./source-fixture.mjs";

// Browser-only: what fits depends on real layout, and a dialog or popover's
// focus on the browser.
test("a narrow composer folds an installed plugin's buttons, and brings one back while it is in use", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/installed-tools.html");
  const form = page.getByRole("form").first();
  const button = (name) => form.getByRole("button", { name, exact: true });
  const input = page.getByRole("textbox", { name: "Message #design" });
  const more = button("More tools");
  const menu = page.getByRole("menu");
  const pick = async (name) => {
    await more.click();
    await menu.getByRole("menuitem", { name, exact: true }).click();
  };
  const width = (px) =>
    form.evaluate((el, px) => {
      el.style.width = `${px}px`;
      return new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    }, px);
  const row = () =>
    form
      .locator("[data-composer-toolbar] button:visible")
      .evaluateAll((all) => {
        // A tool's own popup sits inside its part of the row.
        const buttons = all.filter((item) => !item.closest("[role=dialog]"));
        const boxes = buttons.map((item) => item.getBoundingClientRect());
        return {
          names: buttons.map(
            (item) => item.getAttribute("aria-label") ?? item.textContent,
          ),
          lines: new Set(
            boxes.map((box) => Math.round(box.top + box.height / 2)),
          ).size,
        };
      });
  await expect(button("Stamp")).toBeVisible();
  await expect(more).toHaveCount(0);

  // Even without a popup, focus follows a button that folds away.
  await button("Stamp").focus();
  await expect(button("Stamp")).toBeFocused();
  await width(130);
  await expect(more).toBeFocused();

  // Each tool leaves. The tool that draws nothing gets no row.
  await more.click();
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Locked tool",
    "Poll tool",
    "Record tool",
    "Snippet tool",
    "Stamp tool",
  ]);
  // One whose only enabled button the plugin hides has nothing to press.
  await expect(
    menu.getByRole("menuitem", { name: "Locked tool" }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
  const folded = await row();
  expect(folded.lines).toBe(1);
  expect(folded.names).not.toContain("Poll");

  // Even if a button overrides inherited visibility, Tab skips the folded
  // tool. The keyboard shortcut and pressing it from the menu still work.
  const stamp = form.locator('button[aria-label="Stamp"]');
  await stamp.evaluate((el) => {
    el.style.visibility = "visible";
  });
  await button("Toggle formatting").focus();
  await page.keyboard.press("Tab");
  await expect(more).toBeFocused();
  await stamp.evaluate((el) => el.style.removeProperty("visibility"));

  // A popup: its button is back, just before the menu's, until it closes. This
  // one takes no focus, so the button does and the keyboard can go on into it.
  await pick("Poll tool");
  const poll = page.getByRole("dialog", { name: "New poll" });
  await expect(poll).toBeVisible();
  await expect(button("Poll")).toBeFocused();
  const open = await row();
  expect(open.lines).toBe(1);
  expect(open.names.indexOf("Poll")).toBe(open.names.indexOf("More tools") - 1);
  await page.keyboard.press("Escape");
  await expect(poll).toBeHidden();
  await expect(button("Poll")).toBeHidden();
  await expect(more).toBeFocused();
  expect(await row()).toEqual(folded);

  // A toggle stays while it is on.
  await pick("Record tool");
  await expect(button("Record")).toHaveAttribute("aria-pressed", "true");
  await input.click();
  await expect(button("Record")).toBeVisible();
  expect((await row()).lines).toBe(1);
  await button("Record").click();
  await input.click();
  await expect(button("Record")).toBeHidden();

  // A tool that opens nothing acts and is never painted.
  await form.evaluate((el) => {
    window.stampPainted = false;
    const stamp = [...el.querySelectorAll("button")].find(
      (item) => item.getAttribute("aria-label") === "Stamp",
    );
    const watch = () => {
      if (getComputedStyle(stamp).visibility === "visible")
        window.stampPainted = true;
      window.stampWatch = requestAnimationFrame(watch);
    };
    watch();
  });
  await pick("Stamp tool");
  await expect(input).toHaveText("Stamped");
  await expect(button("Stamp")).toBeHidden();
  expect(await page.evaluate(() => window.stampPainted)).toBe(false);

  // Folded, a tool's own shortcut still works, dialog and focus included.
  await input.click();
  await page.keyboard.press("F9");
  await expect(page.getByRole("dialog", { name: "New snippet" })).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Snippet text" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button("Snippet")).toBeHidden();
  await expect(input).toBeFocused();
  expect(await row()).toEqual(folded);

  // A tool that starts drawing a button must fold with the others.
  await form.locator('button[aria-label="Quiet"]').evaluate((el) => {
    el.style.display = "inline-flex";
  });
  await more.click();
  await expect(
    menu.getByRole("menuitem", { name: "Quiet tool" }),
  ).toBeEnabled();
  await page.keyboard.press("Escape");

  // With room again, all are on the row.
  await width(700);
  await expect(more).toHaveCount(0);
  await expect(button("Poll")).toBeVisible();
  await expect(button("Stamp")).toBeVisible();
});

// Browser-only: the popups fade out before they hand focus back.
test("a folded tool keeps its own menu's focus, and each of its buttons has a row", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/tests/fixtures/installed-tools.html?parts");
  const form = page.getByRole("form").first();
  const button = (name) => form.getByRole("button", { name, exact: true });
  const more = button("More tools");
  const menu = page.getByRole("menu").filter({ hasText: "Color tool" });
  const pick = async (name) => {
    await more.click();
    await menu.getByRole("menuitem", { name, exact: true }).click();
  };
  await expect(button("Color")).toBeVisible();
  // Just past the first fold, hiding one of the split button's actions
  // leaves room for every tool again without resizing the composer.
  const caret = form.locator('button[aria-label="Share options"]');
  await expect(caret).toBeVisible();
  await page.addStyleTag({
    content: ".hide-action { display: none !important }",
  });
  for (let px = 400; px >= 130; px -= 8) {
    await form.evaluate((el, width) => {
      el.style.width = `${width}px`;
      return new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      );
    }, px);
    if (await more.isVisible()) break;
  }
  await expect(more).toBeVisible();
  await expect(button("Share draft")).toBeHidden();
  await caret.evaluate((el) => el.classList.add("hide-action"));
  await expect(button("Share draft")).toBeVisible();
  await expect(more).toHaveCount(0);
  await caret.evaluate((el) => el.classList.remove("hide-action"));
  await form.evaluate((el) => {
    el.style.width = "130px";
  });
  await more.click();
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Color tool",
    "Note tool",
    "Preview tool",
    "Share tool: Share draft",
    "Share tool: Share options",
  ]);
  await page.keyboard.press("Escape");

  // Closed from the keyboard or with a click elsewhere, focus lands on More
  // tools once the tool has left, not on the page.
  await pick("Color tool");
  const red = page.getByRole("menuitem", { name: "Red" });
  await expect(red).toBeVisible();
  await expect(button("Color")).toBeVisible();
  await red.click();
  await expect(red).toBeHidden();
  await expect(button("Color")).toBeHidden();
  await expect(more).toBeFocused();

  await pick("Note tool");
  const note = page.getByRole("dialog", { name: "New note" });
  await expect(note).toBeVisible();
  await page.getByRole("heading", { name: "Design" }).click();
  await expect(note).toBeHidden();
  await expect(button("Note")).toBeHidden();
  await expect(more).toBeFocused();

  // The main action runs from its own row, and the caret's row opens its menu.
  await pick("Share tool: Share draft");
  await expect(
    page.getByRole("textbox", { name: "Message #design" }),
  ).toHaveText("Shared");
  await pick("Share tool: Share options");
  await page.getByRole("menuitem", { name: "Pause sharing" }).click();
  await expect(button("Share options")).toBeHidden();
  await more.click();
  await expect(
    menu.getByRole("menuitem", { name: "Share tool: Share draft" }),
  ).toBeDisabled();
  await expect(menu.getByRole("menuitem", { name: "Note tool" })).toBeEnabled();
});

// A plugin dialog opens without a trigger, and the toolbar can change while
// the dialog is up. Exercise focus return through the real modal and menu.
test("a plugin dialog returns focus to the available button", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const form = page.getByRole("form", { includeHidden: true }).first();
  const width = (px) =>
    form.evaluate((el, px) => {
      el.style.width = `${px}px`;
    }, px);
  const more = form.getByRole("button", { name: "More tools" });
  const preview = form.getByRole("button", { name: "Preview" });
  const dialog = page.getByRole("dialog", { name: "Preview draft" });
  const close = dialog.getByRole("button", { name: "Close" });
  const dismiss = async (wide, byEscape) => {
    await width(130);
    await more.click();
    await page.getByRole("menuitem", { name: "Preview tool" }).click();
    await expect(dialog.getByRole("textbox")).toBeFocused();
    if (wide) await width(700);
    if (byEscape) await page.keyboard.press("Escape");
    else await close.click();
    await expect(dialog).toBeHidden();
    await expect(wide ? preview : more).toBeFocused();
  };
  for (const expanded of ["", "&expanded"]) {
    const url = `/tests/fixtures/installed-tools.html?parts${expanded}`;
    await page.goto(url);
    // A directly pressed button can fold away during the dialog too.
    await width(700);
    await preview.click();
    await expect(dialog.getByRole("textbox")).toBeFocused();
    // Resize in the same frame as Escape, so focus can return just
    // before the browser makes the button inert.
    await form.evaluate((el) => {
      document.addEventListener(
        "keydown",
        () => {
          el.style.width = "130px";
        },
        { capture: true, once: true },
      );
    });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(more).toBeFocused();
    for (const wide of [false, true]) {
      for (const byEscape of [false, true]) await dismiss(wide, byEscape);
    }
    // Even if the press has settled by the time the dialog opens.
    await page.goto(`${url}&late`);
    await dismiss(true, false);
  }
});

// Browser-only: the portaled picker loses its anchor as the toolbar settles.
test("the model picker returns focus across a fold in either direction", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/installed-tools.html?model");
  const form = page.getByRole("form").first();
  const more = form.getByRole("button", { name: "More tools" });
  const effort = page.getByRole("slider", { name: /Effort for Honey/ });
  await form.getByRole("button", { name: /Model and effort/ }).click();
  await expect(effort).toBeFocused();
  await form.evaluate((el) => {
    el.style.width = "140px";
  });
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await more.click();
  await page.getByRole("menuitem", { name: /^Model/ }).click();
  await expect(effort).toBeFocused();
  await form.evaluate((el) => {
    el.style.removeProperty("width");
  });
  await page.keyboard.press("Escape");
  await expect(
    form.getByRole("textbox", { name: "Message #design" }),
  ).toBeFocused();
});
