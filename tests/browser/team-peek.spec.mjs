import { test, expect } from "./source-fixture.mjs";

test("a team's tag previews everyone it named, however many", async ({
  page,
}) => {
  await page.setViewportSize({ width: 720, height: 560 });
  const preview = page.getByRole("dialog", { name: "Spy Kids team preview" });
  const agents = preview.getByRole("button", { name: /profile$/ });
  for (const members of [1, 5, 32]) {
    await page.goto(`/tests/fixtures/team-peek.html?members=${members}`);
    await page.getByRole("button", { name: "Team Spy Kids" }).focus();
    await expect(preview).toBeInViewport({ ratio: 1 });
    await expect(agents).toHaveCount(members);
  }
  // The last of 32 is reachable, and opening it leaves the preview.
  const last = agents.last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await last.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => window.teamPeekOpened)).toHaveLength(1);
});

test("a team's tag and its preview say who the message didn't notify", async ({
  page,
}) => {
  await page.setViewportSize({ width: 720, height: 560 });
  for (const notified of [6, 2, 0]) {
    await page.goto(
      `/tests/fixtures/team-peek.html?members=6&notified=${notified}`,
    );
    const chip = page.getByRole("button", { name: "Team Spy Kids" });
    await expect(chip).toHaveCSS("outline-style", notified ? "none" : "dashed");
    await chip.hover();
    const preview = page.getByRole("dialog", {
      name: "Spy Kids team preview",
    });
    await expect(
      preview.getByRole("button", { name: /, not notified$/ }),
    ).toHaveCount(6 - notified);
    if (!notified) {
      await preview.locator(".tabler-icon-bell-off").first().hover();
      await expect(page.getByRole("tooltip")).toHaveText("Not notified");
    }
  }
});

test("a team stays one chip in the composer, previews on hover and sends each member's name with one tag", async ({
  page,
}, testInfo) => {
  await page.goto("/tests/fixtures/mentions.html?teams");
  const input = page.getByRole("textbox", { name: "Message #General" });
  await input.pressSequentially("@the honey");
  await page.getByRole("option", { name: /The Honey Team/ }).click();
  await input.pressSequentially("hello");
  const chip = input.getByRole("img", { name: /^Team The Honey Team/ });
  await expect(chip).toHaveCount(1);
  await chip.hover();
  const preview = page.getByRole("dialog", {
    name: "The Honey Team team preview",
  });
  await expect(preview.getByRole("button", { name: /profile$/ })).toHaveCount(
    2,
  );
  await page.screenshot({ path: testInfo.outputPath("composer.png") });
  // Looking at the team leaves the draft and its caret alone.
  await page.mouse.move(2, 2);
  await expect(preview).toHaveCount(0);
  await expect(input).toBeFocused();
  await page.keyboard.press("Enter");
  const sent = () =>
    page.evaluate(() => {
      const { publications, first, second } = window.mentionFixture;
      const event = publications.find(({ kind }) => kind === 9);
      return (
        event && {
          content: event.content,
          team: event.tags.filter(([name]) => name === "buzz:team"),
          notified: event.tags.filter(([name]) => name === "p").length,
          members: [first, second],
        }
      );
    });
  await expect.poll(sent).toBeTruthy();
  const event = await sent();
  expect(event.content).toBe(
    `${event.members.map((key) => `@Honey (${key})`).join(" ")} hello`,
  );
  expect(event.team).toEqual([
    ["buzz:team", "The Honey Team", ...event.members],
  ]);
  expect(event.notified).toBe(2);
});

test("a team's chip looks like the agent's beside it while typing", async ({
  page,
}, testInfo) => {
  await page.goto("/tests/fixtures/mentions.html?teams&identity-names");
  const input = page.getByRole("textbox", { name: "Message #General" });
  await input.pressSequentially("@the honey");
  await page.getByRole("option", { name: /The Honey Team/ }).click();
  await input.pressSequentially("and @other");
  await page.getByRole("option", { name: /Other Honey/ }).click();
  const look = (chip) =>
    chip.evaluate((element) => ({
      fill: getComputedStyle(element).backgroundColor,
      weight: getComputedStyle(element.querySelector(".inline-chip-label"))
        .fontWeight,
    }));
  const team = input.locator('[data-kind="group"]');
  const agent = input.locator('[data-kind="agent"]');
  await expect(agent.locator(".inline-chip-avatar")).toHaveCount(1);
  await page.mouse.move(2, 2);
  await page.screenshot({ path: testInfo.outputPath("composer-beside.png") });
  expect(await look(team)).toEqual(await look(agent));
});
