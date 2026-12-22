import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ pluginFixtures: true });

const inView = (locator) =>
  locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= window.innerHeight;
  });

test("a draft's link previews share one row and never push the input or Send out of the window", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  const send = page.getByRole("button", { name: "Send message" });
  await composer.click();
  await composer.pressSequentially(
    [1, 2, 3, 4, 5, 6].map((n) => `https://pages.example/${n}`).join(" "),
  );
  const previews = page
    .locator("[data-link-previews]")
    .filter({ has: page.locator("[data-page-card]") });
  const cards = previews.locator("[data-page-card]");
  // A draft, like a message, previews only its first five links.
  await expect(cards).toHaveCount(5);
  expect(await inView(composer)).toBe(true);
  expect(await inView(send)).toBe(true);

  // The row scrolls sideways to its last card.
  await expect(cards.last()).not.toBeInViewport();
  await cards.last().scrollIntoViewIfNeeded();
  await expect(cards.last()).toBeInViewport({ ratio: 1 });
  expect(await inView(composer)).toBe(true);
  expect(await inView(send)).toBe(true);
});

test("a long draft with a link preview in a short window keeps the toolbar in view", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1280, height: 400 });
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.click();
  await composer.pressSequentially("https://pages.example/1 ");
  await expect(
    page.locator("[data-link-previews] [data-page-card]"),
  ).toHaveCount(1);
  await composer.evaluate((element, text) => {
    element.focus();
    document.execCommand("insertText", false, text);
  }, "long text ".repeat(600));
  await expect(composer).toContainText("long text long text");
  const form = page.locator("form[data-message-composer]");
  expect(await inView(form)).toBe(true);
  expect(await inView(page.getByRole("button", { name: "Send message" }))).toBe(
    true,
  );
});

test("removing a draft labeled link's preview keeps its label", async ({
  page,
  app,
}) => {
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.click();
  await composer.pressSequentially("See [docs](https://pages.example/1) ");
  const card = page.locator("[data-link-previews] [data-page-card]");
  await expect(card).toHaveCount(1);
  await card.getByRole("button", { name: "Remove preview" }).click();
  await expect(card).toHaveCount(0);
  await expect(composer).toHaveJSProperty(
    "value",
    "See [docs](<https://pages.example/1>) ",
  );
});
