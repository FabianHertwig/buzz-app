import { createHash } from "node:crypto";
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ pluginFixtures: true, enabledPlugins: ["fixture.chips"] });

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
  await composer.pressSequentially("Please review ");
  await page.getByRole("button", { name: "Attach plan" }).click();
  const chip = composer.getByRole("button", {
    name: "Launch plan",
    exact: true,
  });
  await expect(chip).toBeVisible();
  await expect(chip.locator("svg")).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("chip.png") });

  await page.getByRole("button", { name: "Revise plan" }).click();
  const revised = composer.getByRole("button", {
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
    .getByRole("button", { name: "Remove Notify partners on Monday" })
    .click();
  await expect(popover.locator("[data-plan-item]")).toHaveCount(2);
  await page.waitForFunction(() =>
    document.getAnimations().every((motion) => motion.playState !== "running"),
  );
  const after = await popover.boundingBox();
  expect(Math.abs((after?.x ?? 0) - (before?.x ?? 0))).toBeLessThan(2);
  expect(
    Math.abs(
      (after?.y ?? 0) +
        (after?.height ?? 0) -
        ((before?.y ?? 0) + (before?.height ?? 0)),
    ),
  ).toBeLessThan(2);
  expect(await page.evaluate(() => globalThis.planItemsRemoved)).toEqual([
    "notify",
  ]);
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(
    composer.getByRole("button", { name: "Launch plan v2, 2 items" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Send message" }).click();
  const messages = () => published.filter((event) => event.kind === 9);
  await expect.poll(() => messages().length).toBe(1);
  const [sent] = messages();
  expect(sent.content).toBe("Please review Launch plan v2");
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
    composer.getByRole("button", { name: "Launch plan v2" }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Attach plan" })).toBeVisible();

  // The sent message shows the same chip, its list read-only.
  // The draft is empty now, so the only such chip is the sent one.
  const sentChip = page.getByRole("button", {
    name: "Launch plan v2, 2 items",
  });
  await expect(sentChip).toBeVisible();
  await sentChip.click();
  const readOnly = page.getByRole("dialog", { name: "Launch plan v2" });
  await expect(readOnly.locator("[data-plan-item]")).toHaveText([
    "Ship the revised launch plan",
    "Publish the release notes",
  ]);
  await expect(readOnly.getByRole("button")).toHaveCount(0);
});
