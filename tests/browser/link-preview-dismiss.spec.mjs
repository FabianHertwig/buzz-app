import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ pluginFixtures: true, productionBroker: true });

const first = "https://tracker.example/ENG-1";
const second = "https://tracker.example/ENG-2";

const signIn = (page) =>
  page.evaluate(() => window.fixtureLinkSetup?.("ready"));
const rowOf = (page, message) =>
  page.locator(`[data-channel-timeline] [data-message-id="${message.id}"]`);
const edits = (app) =>
  app.report.publications.filter(({ event }) => event.kind === 40003);

test("an author removes one link preview with a single edit that does not mark the message edited", async ({
  page,
  app,
}) => {
  await open(page, app);
  const message = app.append(
    "primary",
    "alpha",
    `Tracker ${first} and ${second}`,
  );
  const row = rowOf(page, message);
  await signIn(page);

  const cards = row.locator("[data-tracker-card]");
  await expect(cards).toHaveCount(2);
  const removals = row.getByRole("button", { name: "Remove preview" });
  await expect(removals).toHaveCount(2);

  await removals.first().click();

  await expect(cards).toHaveCount(1);
  await expect(cards).toHaveText(/ENG-2/);
  await expect.poll(() => edits(app).length).toBe(1);
  const saved = edits(app)[0].event;
  expect(saved.content).toBe(`Tracker <${first}> and ${second}`);
  expect(saved.tags).toContainEqual(["e", message.id]);
  await expect(row).not.toContainText("(edited)");
  await row.screenshot({ path: test.info().outputPath("dismissed.png") });

  // Control: an ordinary edit of the same row does draw the mark.
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.click();
  await composer.press("Meta+ArrowUp");
  const editor = page.getByRole("textbox", {
    name: "Edit message",
    exact: true,
  });
  await expect(editor).toHaveJSProperty(
    "value",
    `Tracker <${first}> and ${second}`,
  );
  await editor.fill(`Tracker <${first}> and ${second} please`);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(row).toContainText("(edited)");
  await expect.poll(() => edits(app).length).toBe(2);
});

test("an author removes a labeled link's preview and keeps its label", async ({
  page,
  app,
}) => {
  await open(page, app);
  const message = app.append(
    "primary",
    "alpha",
    `See [the first issue](${first})`,
  );
  const row = rowOf(page, message);
  await signIn(page);

  await expect(row.locator("[data-tracker-card]")).toHaveCount(1);
  await row.getByRole("button", { name: "Remove preview" }).click();

  await expect(row.locator("[data-tracker-card]")).toHaveCount(0);
  await expect.poll(() => edits(app).length).toBe(1);
  expect(edits(app)[0].event.content).toBe(`See [the first issue](<${first}>)`);
  await expect(
    row.getByRole("link", { name: "the first issue", exact: true }),
  ).toBeVisible();
  await expect(row).not.toContainText("(edited)");
});

test("a message stored with one link in angle brackets draws one card after a reload", async ({
  page,
  app,
}) => {
  await open(page, app);
  const message = app.append(
    "primary",
    "alpha",
    `Tracker <${first}> and ${second}`,
  );
  await signIn(page);
  await expect(rowOf(page, message).locator("[data-tracker-card]")).toHaveCount(
    1,
  );

  await page.reload();
  await open(page, app);
  await signIn(page);
  const row = rowOf(page, message);
  await expect(row.locator("[data-tracker-card]")).toHaveCount(1);
  await expect(row.locator("[data-tracker-card]")).toHaveText(/ENG-2/);
  await expect(row).not.toContainText("(edited)");
});

test("someone else's message shows link previews without a remove button", async ({
  page,
  app,
}) => {
  await open(page, app);
  const message = app.append(
    "primary",
    "alpha",
    `Tracker ${first} and ${second}`,
    true,
    false,
  );
  const row = rowOf(page, message);
  await signIn(page);

  await expect(row.locator("[data-tracker-card]")).toHaveCount(2);
  await expect(row.getByRole("button", { name: "Remove preview" })).toHaveCount(
    0,
  );
  expect(edits(app)).toHaveLength(0);
});
