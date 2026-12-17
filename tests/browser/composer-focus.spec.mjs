import { heldAnimations, trackAnimations } from "./animations.mjs";
import { openChannelDetails } from "./channel-details.mjs";
import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";
import { frames, open } from "./timeline.mjs";
import { createHash } from "node:crypto";

test.use({ productionBroker: true, dmLabels: true, developmentReact: true });

// Browser boundary: the real file chooser and ProseMirror selection must allow
// typing immediately at the retained caret after a successful picker upload.
test("a successful picker image upload returns focus with the existing caret", async ({
  page,
  app,
}) => {
  // A metadata-free GIF keeps the upload bytes identical in both engines.
  const bytes = Buffer.from(
    "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    "base64",
  );
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let release;
  let started;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const uploading = new Promise((resolve) => {
    started = resolve;
  });
  await page.route("**/api/relay/**/upload", async (route) => {
    started();
    await held;
    await route.fulfill({
      json: {
        name: "pixel.gif",
        url: `https://primary.example/media/${sha256}.gif`,
        sha256,
        type: "image/gif",
        size: bytes.length,
      },
    });
  });
  await page.route("**/api/relay/**/media?**", (route) =>
    route.fulfill({ contentType: "image/gif", body: bytes }),
  );
  try {
    await trackAnimations(page);
    // With motion on, so the motion the check below counts runs.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await open(page, app);
    const form = page.getByRole("form", {
      name: "Send a message to Alpha",
      exact: true,
    });
    const input = form.getByRole("textbox");
    await input.fill("hello world");
    await input.press("End");
    for (let i = 0; i < 5; i++) await input.press("ArrowLeft");
    const choosing = page.waitForEvent("filechooser");
    await form
      .getByRole("button", { name: "Attach files", exact: true })
      .click();
    await (await choosing).setFiles({
      name: "pixel.gif",
      mimeType: "image/gif",
      buffer: bytes,
    });
    await uploading;
    release();
    await expect(form.getByText(/Ready$/)).toHaveCount(1);
    await expect(input).toBeFocused();
    await page.keyboard.type("picked ");
    await expect(input).toHaveText("hello picked world");
    await form
      .getByRole("button", { name: "Remove pixel.gif", exact: true })
      .click();
    await expect(form.getByText(/Ready$/)).toHaveCount(0);
    // A removed attachment's motion must not keep it in memory.
    await expect.poll(() => heldAnimations(page)).toBe(0);
  } finally {
    release();
  }
});

// Browser boundary: real sidebar navigation must hand focus to the mounted
// ProseMirror editor, including after a warm return; typing must need no click.
test("selecting a channel or DM focuses its composer and retains drafts", async ({
  page,
  app,
}) => {
  await open(page, app);
  const sidebar = page.getByRole("navigation", { name: "Subscribed channels" });
  const conversation = page.getByRole("article", { name: "Conversation" });
  const input = conversation.getByRole("textbox");
  for (const [index, name] of [
    "Beta",
    "Alice Fixture",
    "Beta",
    "Alice Fixture",
  ].entries()) {
    await sidebar.getByRole("button", { name, exact: true }).click();
    await expect(input).toBeFocused();
    if (index < 2) {
      await page.keyboard.type(`Draft for ${name}`);
      await expect(input).toHaveText(`Draft for ${name}`);
    } else {
      await expect(input).toHaveText(`Draft for ${name}`);
      await page.keyboard.type(" continued");
      await expect(input).toHaveText(`Draft for ${name} continued`);
    }
  }
  await openChannelDetails(page);
  await expect(
    page.getByRole("tab", { name: "Channel settings", exact: true }),
  ).toBeFocused();
});

// The host can focus the editor while a typed character is in the DOM but not
// yet read by ProseMirror (native typing that refocuses the window does). The
// focus must not restore the caret from before that character.
test("a focus between a keystroke and its read keeps the caret after the typed text", async ({
  page,
  app,
}) => {
  await open(page, app);
  const input = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await input.click();
  await page.keyboard.type("hello ");
  await expect(input).toHaveText("hello");
  await input.evaluate((element) => {
    window.addEventListener(
      "input",
      () => {
        element.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        element.dispatchEvent(new FocusEvent("focus"));
      },
      { capture: true, once: true },
    );
  });
  await page.keyboard.type("any");
  await expect(input).toHaveText("hello any");
  await expect(input).toBeFocused();
});

// Switching to another app blurs the focused editor while it stays the active
// element. Playwright can't deactivate the window, so this sends the blur and
// focus events the engine sends, without focusout or focusin. Back in Buzz,
// typing and clicking must both reach the editor.
test("the composer keeps its caret across a switch to another app", async ({
  page,
  app,
}) => {
  await open(page, app);
  const input = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await input.click();
  await page.keyboard.type("one");
  await expect(input).toHaveText("one");
  await input.evaluate((element) => {
    element.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new FocusEvent("blur"));
  });
  await input.evaluate((element) => {
    window.dispatchEvent(new FocusEvent("focus"));
    element.dispatchEvent(new FocusEvent("focus"));
  });
  await page.keyboard.type(" two");
  await expect(input).toHaveText("one two");
  // Away from the first click, which would otherwise make a double click.
  const box = await input.boundingBox();
  await input.click({ position: { x: box.width - 4, y: box.height / 2 } });
  await page.keyboard.type(" three");
  await expect(input).toHaveText("one two three");
});

// Real Base UI menus close when focus leaves them. A conversation that mounts
// while a menu is open, as at startup, must leave focus with that menu.
test("a conversation mounting behind an open menu keeps the menu open", async ({
  page,
  app,
}) => {
  await open(page, app);
  const input = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  // Settings is a modal over the retained conversation, so leave through a
  // page that replaces the conversation instead.
  await openPage(page, "Repository");
  await expect(input).toHaveCount(0);
  const trigger = page.getByRole("button", {
    name: "Your profile",
    exact: true,
  });
  const settings = page.getByRole("menuitem", {
    name: "Settings",
    exact: true,
  });
  for (const owner of [trigger, settings]) {
    await trigger.click();
    await expect(settings).toBeVisible();
    // Base UI places the menu's initial focus after it opens. Let that settle
    // so the explicit focus below is the last focus move before the mount.
    await expect(page.getByRole("menu").locator(":focus")).toHaveCount(1);
    await owner.focus();
    await page.evaluate(() => history.back());
    await expect(input).toBeVisible();
    await expect(owner).toBeFocused();
    await expect(settings).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await page.evaluate(() => history.forward());
    await expect(input).toHaveCount(0);
  }
});

// Real DOM selection and keyboard insertion cannot be proved by jsdom. Use the
// app's development StrictMode so editor teardown/recreation remains covered.
test.describe("retained agent focus", () => {
  test.use({ agentPeers: true });

  test("returning after a send appends after all retained agents with the same recipients", async ({
    page,
    app,
  }) => {
    await trackAnimations(page);
    // With motion on, so the motion the check below counts runs.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await open(page, app);
    const sidebar = page.getByRole("navigation", {
      name: "Subscribed channels",
    });
    const input = page
      .getByRole("article", { name: "Conversation" })
      .getByRole("textbox");
    const recipients = app.participants.slice(1);
    const publications = () =>
      app.report.publications.filter(({ event }) => event.kind === 9);
    // Default remembering is enabled. Select identities through the real picker,
    // then let successful delivery create the follow-up draft, rather than seed it.
    for (const pubkey of recipients) {
      await page
        .getByRole("button", { name: "Mention a member", exact: true })
        .click();
      await page
        .getByRole("dialog", { name: "Mention a member or agent" })
        .getByRole("button")
        .and(page.locator(`[data-mention-choice="${pubkey}"]`))
        .click();
    }
    await page.keyboard.type("First request");
    await page.keyboard.press("Enter");
    await expect.poll(() => publications().length).toBe(1);
    const first = publications()[0].event;
    expect(first.content).toBe("@Bob Fixture @Carol Fixture First request");
    expect(first.tags.filter(([tag]) => tag === "p")).toEqual(
      recipients.map((key) => ["p", key]),
    );
    await expect(page.locator(`[data-message-id="${first.id}"]`)).toBeVisible();
    const retained = "@Bob Fixture @Carol Fixture ";
    await expect(input).toHaveJSProperty("value", retained);
    await sidebar.getByRole("button", { name: "Beta", exact: true }).click();
    await sidebar.getByRole("button", { name: "Alpha", exact: true }).click();
    // No editor click/fill/focus/selection setter or sleep after navigation.
    // Inspect native caret without giving ProseMirror a chance to repair it.
    const caret = await input.evaluate((element) => {
      const selection = document.getSelection();
      const node = selection?.anchorNode;
      return {
        focused: document.activeElement === element,
        collapsed: selection?.isCollapsed,
        trailingSpace:
          node?.nodeType === Node.TEXT_NODE &&
          node.textContent === " " &&
          element.contains(node) &&
          node.parentNode === element.lastChild &&
          !node.nextSibling,
        offset: selection?.anchorOffset,
      };
    });
    await page.keyboard.type("Next request");
    await expect(input).toHaveJSProperty("value", `${retained}Next request`);
    expect(caret).toEqual({
      focused: true,
      collapsed: true,
      trailingSpace: true,
      offset: 1,
    });
    await page.keyboard.press("Enter");
    await expect.poll(() => publications().length).toBe(2);
    expect(publications()[1].event.content).toBe(`${retained}Next request`);
    expect(publications()[1].event.tags.filter(([tag]) => tag === "p")).toEqual(
      first.tags.filter(([tag]) => tag === "p"),
    );
    await expect(input).toHaveJSProperty("value", retained);
    // A replaced recipient's motion must not keep it in memory.
    await expect.poll(() => heldAnimations(page)).toBe(0);
  });
});

// Browser boundary: a click on message text keeps reading focus in history,
// a click on the message box's empty frame resumes typing, and neither a real
// drag selection nor an open composition is carried off by a click.
test("only the message box's frame resumes typing; history keeps its focus", async ({
  page,
  app,
}) => {
  await open(page, app);
  const form = page.getByRole("form", {
    name: "Send a message to Alpha",
    exact: true,
  });
  const input = form.getByRole("textbox");
  const history = page.getByRole("region", {
    name: "Channel message history",
    exact: true,
  });
  // The first stretch of message text in the newest row, in page coordinates.
  const text = await history.evaluate((scroller) => {
    const rows = [...scroller.querySelectorAll("[data-message-id]")].reverse();
    for (const row of rows) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if ((node.textContent ?? "").trim().length < 4) continue;
        if (node.parentElement?.closest("button, a, time")) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const box = range.getClientRects()[0];
        if (box && box.width > 24)
          return { x: box.left, y: box.top + box.height / 2, width: box.width };
      }
    }
    return null;
  });
  expect(text, "history has selectable message text").not.toBeNull();
  // An empty point in the message box's frame: no control, not the editor.
  const gap = await form.evaluate((surface) => {
    const box = surface.getBoundingClientRect();
    for (let y = box.bottom - 4; y > box.top; y -= 4)
      for (let x = box.left + 4; x < box.right; x += 8) {
        const hit = document.elementFromPoint(x, y);
        if (
          hit &&
          surface.contains(hit) &&
          !hit.closest(
            'button, a, label, input, textarea, [role="button"], [role="textbox"], [contenteditable="true"]',
          )
        )
          return { x, y };
      }
    return null;
  });
  expect(gap, "the message box's frame has empty space").not.toBeNull();

  // The click leaves focus where the click put it, out of the message box.
  await page.mouse.click(text.x + 2, text.y);
  await frames(page);
  await expect(input).not.toBeFocused();

  await page.mouse.click(gap.x, gap.y);
  await expect(input).toBeFocused();
  await input.evaluate((node) => node.blur());

  await page.mouse.move(text.x + 1, text.y);
  await page.mouse.down();
  await page.mouse.move(text.x + text.width - 1, text.y, { steps: 5 });
  await page.mouse.up();
  await frames(page);
  await expect(input).not.toBeFocused();
  expect(
    await page.evaluate(() => String(document.getSelection()).length),
  ).toBeGreaterThan(0);

  // A composition still open (marked text left in an editor) is not carried
  // into the message box by a frame click; once it commits, the frame resumes.
  const compose = (type) =>
    input.evaluate(
      (node, type) =>
        node.dispatchEvent(new CompositionEvent(type, { bubbles: true })),
      type,
    );
  await input.click();
  await compose("compositionstart");
  await input.evaluate((node) => node.blur());
  await page.mouse.click(gap.x, gap.y);
  await frames(page);
  await expect(input).not.toBeFocused();
  await compose("compositionend");
  await page.mouse.click(gap.x, gap.y);
  await expect(input).toBeFocused();
});
