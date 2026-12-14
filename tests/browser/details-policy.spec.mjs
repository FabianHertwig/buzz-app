import { test, expect } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { anchor, end, expectAnchor, open, settle, wheel } from "./timeline.mjs";

// fixture.details-policy opens details messages that start "Policy brief" in
// a channel, "Solo policy brief" in a Solo chat and "DM policy brief" in a DM.
test.use({
  productionBroker: true,
  readState: true,
  pluginFixtures: true,
  historyCounts: { alpha: 120, beta: 1 },
});

const filler = "More of the write-up follows here. ".repeat(12);
let clock = Math.floor(Date.now() / 1000);
// Someone else's details message, which only a policy opens.
const post = (app, content) =>
  app.append(
    "primary",
    "alpha",
    content,
    true,
    false,
    undefined,
    undefined,
    [["audience", "details"]],
    ++clock,
  );
const timeline = (page) => page.locator("[data-channel-timeline]");
const row = (page, event) =>
  timeline(page).locator(`[data-message-id="${event.id}"]`);
const history = (page) =>
  page.getByRole("region", { name: "Channel message history" });

test("a plugin policy opens earlier details messages, and the latest still shows from its start after older rows remount", async ({
  page,
  app,
}) => {
  await open(page, app);
  const older = [1, 2, 3].map((n) =>
    post(app, `Policy brief ${n}\n\n${filler}`),
  );
  for (const event of older)
    await expect(
      row(page, event).getByRole("button", { name: "Show less", exact: true }),
    ).toBeVisible();
  const other = post(app, `Other brief\n\n${filler}`);
  await expect(
    row(page, other).getByRole("button", { name: "Show more", exact: true }),
  ).toBeVisible();
  // Taller than the view, the latest shows from its brief, not its end.
  const tall = post(
    app,
    `Policy brief tall\n\n${`${filler}\n\n`.repeat(24)}Tall ending`,
  );
  const brief = row(page, tall).getByText("Policy brief tall", {
    exact: true,
  });
  await expect(brief).toBeInViewport();
  await expect(row(page, tall).getByText("Tall ending")).not.toBeInViewport();
  // Scrolled away far enough for the list to drop them, the older rows come
  // back open when the reader scrolls back to them, after the latest, and
  // remounting them does not move the reader.
  await page.getByRole("textbox", { name: "Message #Alpha" }).focus();
  await expect
    .poll(async () => {
      await history(page).evaluate((element) => {
        element.scrollTop = 0;
      });
      return row(page, older[0]).count();
    })
    .toBe(0);
  await end(page);
  await settle(page);
  await history(page).hover();
  await expect
    .poll(async () => {
      if (await row(page, older[2]).count()) return true;
      await wheel(page, -400);
      return false;
    })
    .toBe(true);
  await expect(
    row(page, older[2]).getByRole("button", { name: "Show less", exact: true }),
  ).toHaveCount(1);
  await settle(page);
  const held = await anchor(page);
  await settle(page);
  await expectAnchor(page, held);
});

test("a details message a policy opens above the view does not move the reader", async ({
  page,
  app,
}) => {
  await open(page, app);
  // The viewer's own message, so the viewer can edit it.
  const above = app.append(
    "primary",
    "alpha",
    `Plain brief\n\n${filler}`,
    true,
    true,
    undefined,
    undefined,
    [["audience", "details"]],
    ++clock,
  );
  for (let n = 0; n < 30; n++)
    app.append(
      "primary",
      "alpha",
      `Later message ${n}`,
      true,
      false,
      undefined,
      undefined,
      [],
      ++clock,
    );
  await expect(
    timeline(page).getByText("Later message 29", { exact: true }),
  ).toBeVisible();
  // The reader scrolls up, so the timeline stops following, until the
  // folded message sits just above the view.
  await history(page).hover();
  await wheel(page, -300);
  await expect
    .poll(
      async () =>
        history(page).evaluate((element, id) => {
          const found = element.querySelector(
            `[data-message-id="${CSS.escape(id)}"]`,
          );
          if (!found) {
            element.scrollTop -= 300;
            return false;
          }
          const gap =
            element.getBoundingClientRect().top -
            found.getBoundingClientRect().bottom;
          if (gap >= 20 && gap <= 200) return true;
          element.scrollTop -= gap - 60;
          return false;
        }, above.id),
      { timeout: 20_000 },
    )
    .toBe(true);
  await settle(page);
  const held = await anchor(page);
  // An edit makes it one the policy opens.
  app.edit("primary", "alpha", above, `Policy brief edited\n\n${filler}`);
  clock += 1;
  await expect(
    row(page, above).getByText("Policy brief edited", { exact: true }),
  ).toHaveCount(1);
  await expect(
    row(page, above).getByRole("button", { name: "Show less", exact: true }),
  ).toHaveCount(1);
  await settle(page);
  await expectAnchor(page, held);
});

test("an older details message a policy opens does not take the latest's placement", async ({
  page,
  app,
}) => {
  await open(page, app);
  // The viewer's own messages, so the viewer can edit them.
  const own = (content) =>
    app.append(
      "primary",
      "alpha",
      content,
      true,
      true,
      undefined,
      undefined,
      [["audience", "details"]],
      ++clock,
    );
  const older = own(`Plain brief\n\n${filler}`);
  const latest = own(`Policy brief latest\n\n${filler}`);
  await expect(
    row(page, latest).getByRole("button", { name: "Show less", exact: true }),
  ).toBeVisible();
  // The older one opens on its own after the latest did.
  app.edit("primary", "alpha", older, `Policy brief older\n\n${filler}`);
  await expect(
    row(page, older).getByRole("button", { name: "Show less", exact: true }),
  ).toHaveCount(1);
  // The latest then grows taller than the view: it still shows from its
  // brief, not its end.
  app.edit(
    "primary",
    "alpha",
    latest,
    `Policy brief latest\n\n${`${filler}\n\n`.repeat(24)}Latest ending`,
  );
  clock += 1;
  const brief = row(page, latest).getByText("Policy brief latest", {
    exact: true,
  });
  await expect(row(page, latest).getByText("Latest ending")).toHaveCount(1);
  await settle(page);
  await expect(brief).toBeInViewport();
  await expect(
    row(page, latest).getByText("Latest ending"),
  ).not.toBeInViewport();
});

test("in a thread, an older reply a policy opens does not take the latest's placement", async ({
  page,
  app,
}) => {
  await open(page, app);
  // The viewer's own messages, so the viewer can edit them.
  const own = (content, root) =>
    app.append(
      "primary",
      "alpha",
      content,
      true,
      true,
      root?.id,
      undefined,
      root ? [["audience", "details"]] : [],
      ++clock,
    );
  const root = own("Thread for policy briefs");
  await hoverMessage(row(page, root));
  await row(page, root)
    .getByRole("button", { name: "Reply", exact: true })
    .click();
  const older = own(`Plain brief\n\n${filler}`, root);
  const latest = own(`Policy brief latest\n\n${filler}`, root);
  const thread = page.locator("[data-thread-rows]");
  const reply = (event) => thread.locator(`[data-message-id="${event.id}"]`);
  await expect(
    reply(latest).getByRole("button", { name: "Show less", exact: true }),
  ).toBeVisible();
  app.edit("primary", "alpha", older, `Policy brief older\n\n${filler}`);
  await expect(
    reply(older).getByRole("button", { name: "Show less", exact: true }),
  ).toHaveCount(1);
  app.edit(
    "primary",
    "alpha",
    latest,
    `Policy brief latest\n\n${`${filler}\n\n`.repeat(24)}Latest ending`,
  );
  clock += 1;
  await expect(reply(latest).getByText("Latest ending")).toHaveCount(1);
  await settle(page);
  await expect(
    reply(latest).getByText("Policy brief latest", { exact: true }),
  ).toBeInViewport();
  await expect(reply(latest).getByText("Latest ending")).not.toBeInViewport();
});

test.describe("in a Solo chat and a DM", () => {
  const solo = "66666666-6666-4666-8666-666666666666";
  const dm = "dm-policy";
  test.use({
    channelIds: ["alpha", solo],
    channelNames: { [solo]: "Solo notes" },
    soloChannels: [solo],
    ownSoloChannels: [solo],
    dmMembers: { [dm]: [0] },
    historyCounts: { alpha: 1, [solo]: 1, [dm]: 1 },
  });

  test("a plugin policy is told which kind of conversation a message shows in", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const say = (channel, content) =>
      app.append(
        "primary",
        channel,
        `${content}\n\n${filler}`,
        true,
        false,
        undefined,
        undefined,
        [["audience", "details"]],
        ++clock,
      );
    const shows = (event, name) =>
      expect(
        row(page, event).getByRole("button", { name, exact: true }),
      ).toBeVisible();
    for (const [channel, opens, folds] of [
      [solo, "Solo policy brief", ["DM policy brief", "Policy brief"]],
      [dm, "DM policy brief", ["Solo policy brief", "Policy brief"]],
    ]) {
      await page.locator(`[data-channel-id="${channel}"]`).first().click();
      const folded = folds.map((content) => say(channel, content));
      const opened = say(channel, opens);
      await shows(opened, "Show less");
      for (const event of folded) await shows(event, "Show more");
    }
  });
});
