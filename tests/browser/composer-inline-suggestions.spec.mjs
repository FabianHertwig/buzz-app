import { test, expect } from "./source-fixture.mjs";
import { watchPageErrors } from "./page-errors.mjs";

test("typing in an empty code block with an inline suggestion keeps the text", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/mentions.html?inline-suggestion=empty");
  const input = page.getByRole("textbox");
  await input.click();
  await expect(input.locator("[data-inline-suggestion]")).toHaveText(
    "Sounds good!",
  );
  await page.keyboard.type("```");
  await expect(input.locator("pre")).toBeVisible();
  await expect(input.locator("[data-inline-suggestion]")).toHaveText(
    "Sounds good!",
  );
  const codeAlignment = await input.evaluate((element) => {
    const pre = element.querySelector("pre")?.getBoundingClientRect();
    const ghost = element
      .querySelector("[data-inline-suggestion]")
      ?.getBoundingClientRect();
    return {
      insideLeft: pre && ghost ? ghost.left > pre.left : false,
      insideTop: pre && ghost ? ghost.top > pre.top : false,
      insideBottom: pre && ghost ? ghost.bottom <= pre.bottom + 1 : false,
    };
  });
  expect(codeAlignment).toEqual({
    insideLeft: true,
    insideTop: true,
    insideBottom: true,
  });
  await page.keyboard.type("abc");
  await expect(input.locator("pre code")).toHaveText("abc");
  await expect(input).toHaveJSProperty("value", "abc");
  expect(errors.unexplained()).toEqual([]);
});

test("Shift+Enter then Home types on the new line while a suggestion shows", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/mentions.html?inline-suggestion=empty");
  const input = page.getByRole("textbox");
  await input.click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Shift+Enter");
  await expect(input.locator("[data-inline-suggestion]")).toHaveText(
    "second line",
  );
  const onSecondLine = await input.evaluate((element) => {
    const paragraph = element.querySelector("p");
    const ghost = element
      .querySelector("[data-inline-suggestion]")
      ?.getBoundingClientRect();
    const range = document.createRange();
    if (!paragraph?.firstChild || !ghost) return false;
    range.selectNodeContents(paragraph.firstChild);
    const firstLine = range.getBoundingClientRect();
    return ghost.top >= firstLine.bottom - 2;
  });
  expect(onSecondLine).toBe(true);
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+ArrowLeft" : "Home",
  );
  await page.keyboard.type("x");
  await expect(input).toHaveJSProperty("value", "hello\nx");
  expect(errors.unexplained()).toEqual([]);
});

test("a long suggestion on an empty line stays inside the composer width", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/mentions.html?inline-suggestion=long");
  const input = page.getByRole("textbox");
  await input.click();
  const suggestion = input.locator("[data-inline-suggestion]");
  await expect(suggestion).toBeVisible();
  const metrics = await input.evaluate((element) => {
    const ghost = element.querySelector("[data-inline-suggestion]");
    const inputRect = element.getBoundingClientRect();
    const ghostRect = ghost?.getBoundingClientRect();
    return {
      overflowX: element.scrollWidth - element.clientWidth,
      overflowY: element.scrollHeight - element.clientHeight,
      ghostRight: ghostRect ? ghostRect.right - inputRect.right : 0,
      ghostLeft: ghostRect ? ghostRect.left - inputRect.left : 0,
      ghostBottom: ghostRect ? ghostRect.bottom - inputRect.bottom : 0,
    };
  });
  expect(metrics.overflowX).toBeLessThanOrEqual(1);
  expect(metrics.overflowY).toBeLessThanOrEqual(1);
  expect(metrics.ghostRight).toBeLessThanOrEqual(1);
  expect(metrics.ghostLeft).toBeGreaterThanOrEqual(-1);
  expect(metrics.ghostBottom).toBeLessThanOrEqual(1);
  expect(errors.unexplained()).toEqual([]);
});

test("keyboard Tab focus passes Tab through until another key and describes the suggestion", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(
    "/tests/fixtures/mentions.html?test-controls&inline-suggestion=empty",
  );
  const input = page.getByRole("textbox");
  const before = page.getByRole("button", {
    name: "Focus composer",
    exact: true,
  });
  await before.focus();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await expect(input.locator("[data-inline-suggestion]")).toHaveText(
    "Sounds good!",
  );
  await expect(input).toHaveAccessibleDescription(/Sounds good!/);
  await expect(input).toHaveAccessibleDescription(/Tab/);
  await expect(input).toHaveAccessibleDescription(/Escape/);

  await page.keyboard.press("Tab");
  await expect(input).not.toBeFocused();
  await expect(input).toHaveJSProperty("value", "");

  await before.focus();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await expect(input.locator("[data-inline-suggestion]")).toHaveText(
    "Sounds good!",
  );
  await page.keyboard.press("ArrowRight");
  await expect(input).toHaveAccessibleDescription(/Tab to insert/i);
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await expect(input).toHaveJSProperty("value", "Sounds good!");
  await expect(input).toHaveAccessibleDescription("");
  expect(errors.unexplained()).toEqual([]);
});

test("Chromium IME composition commit and cancel update inline suggestions", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "CDP IME events are Chromium-only");
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/mentions.html?inline-suggestion=empty");
  const input = page.getByRole("textbox");
  await input.click();
  const cdp = await page.context().newCDPSession(page);

  await cdp.send("Input.imeSetComposition", {
    text: "か",
    selectionStart: 1,
    selectionEnd: 1,
  });
  await expect(input.locator("[data-inline-suggestion]")).toHaveCount(0);
  await cdp.send("Input.insertText", { text: "か" });
  await expect(input).toHaveJSProperty("value", "か");
  await expect(input.locator("[data-inline-suggestion]")).toHaveText("わいい");

  await input.press("ControlOrMeta+A");
  await input.press("Backspace");
  await page.keyboard.type("can");
  await expect(input.locator("[data-inline-suggestion]")).toHaveText(
    " you check?",
  );
  await cdp.send("Input.imeSetComposition", {
    text: "a",
    selectionStart: 1,
    selectionEnd: 1,
  });
  await expect(input.locator("[data-inline-suggestion]")).toHaveCount(0);
  await cdp.send("Input.imeSetComposition", {
    text: "",
    selectionStart: 0,
    selectionEnd: 0,
  });
  await expect(input.locator("[data-inline-suggestion]")).toHaveText(
    " you check?",
  );
  expect(errors.unexplained()).toEqual([]);
});
