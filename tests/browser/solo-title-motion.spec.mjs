import { test, expect } from "./fixture.mjs";
import { newChat } from "./navigation.mjs";

const chat = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-8444-4444-444444444444";
const title = "Release planning and follow-up";
const titleSelector = "[data-solo-chat-title] > [aria-hidden]";

test.use({
  reducedMotion: "no-preference",
  pluginFixtures: true,
  productionBroker: true,
  channelIds: [chat, other],
  channelNames: { [chat]: "Alpha", [other]: "Beta" },
  soloChannels: [chat, other],
  ownSoloChannels: [chat, other],
  historyCounts: { [chat]: 0, [other]: 0 },
});

test("Solo local rename applies immediately without suppressing a later incoming return to the same name", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await newChat(page);
  const sidebar = page.getByRole("navigation", { name: "Subscribed channels" });
  const row = sidebar.locator(`[data-solo-destination-id="${chat}"]`);
  await row.click();
  const composer = page.getByRole("textbox", { name: "Message your agents" });
  await expect(composer).toBeFocused();
  const header = (name) =>
    page.locator("header").getByRole("button", {
      name: `Share access to ${name}`,
      exact: true,
    });
  await page.evaluate(() => {
    window.titleAnimations = new WeakMap();
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.closest("[data-solo-chat-title]")) {
        queueMicrotask(() => {
          animation.pause();
          animation.currentTime = 0;
          const animations = window.titleAnimations.get(this) ?? [];
          animations.push(animation);
          window.titleAnimations.set(this, animations);
        });
      }
      return animation;
    };
  });
  const rename = (name) =>
    app.setChannelMetadata(chat, [
      ["name", name],
      ["private"],
      ["t", "stream"],
      ["t", "buzz.solo"],
      ["t", "buzz.session.named"],
    ]);
  const titlesFor = (name) =>
    row.locator(titleSelector).or(header(name).locator(titleSelector));
  const finishPhase = (values) =>
    values.evaluateAll((nodes) => {
      for (const node of nodes.flatMap((node) => [node, ...node.children]))
        for (const animation of window.titleAnimations.get(node) ?? [])
          animation.finish();
    });

  const localTitle = "Local planning";
  await page.getByRole("button", { name: "Chat actions", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Chat settings", exact: true })
    .click();
  const settings = page.getByRole("dialog", { name: "Edit chat", exact: true });
  await settings.getByRole("textbox", { name: /^Chat name/ }).fill(localTitle);
  await settings
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(settings).toBeHidden();
  await expect(titlesFor(localTitle)).toHaveText([localTitle, localTitle]);
  const oldHeader = await header(localTitle).elementHandle();

  rename(title);
  const renamedHeader = header(title);
  const titles = titlesFor(title);
  await expect(row).toHaveAccessibleName(title);
  expect(
    await renamedHeader.evaluate((node, old) => node === old, oldHeader),
  ).toBe(true);
  await expect(composer).toBeFocused();
  await expect(titles).toHaveText([localTitle, localTitle]);
  await page.keyboard.type("Still typing");
  await expect(composer).toHaveText("Still typing");
  await finishPhase(titles);
  await page.keyboard.type(" through the rename");
  await finishPhase(titles);
  await expect(titles).toHaveText([title, title]);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText("Still typing through the rename");

  rename(localTitle);
  await expect(
    titlesFor(localTitle).and(page.locator("[data-exiting]")),
  ).toHaveText([title, title]);
  await row.dblclick();
  const inlineName = sidebar.getByRole("textbox", { name: "Chat name" });
  await inlineName.fill("Handoff notes");
  await inlineName.press("Enter");
  await expect(inlineName).toBeHidden();
  await expect(titlesFor("Handoff notes")).toHaveText([
    "Handoff notes",
    "Handoff notes",
  ]);
});
