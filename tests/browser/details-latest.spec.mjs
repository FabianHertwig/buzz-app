import { test, expect } from "./fixture.mjs";
import { end, open } from "./timeline.mjs";
import { channelUnread } from "./unread-state.mjs";

// The viewer's own agent: only its latest details message opens on its own.
test.use({
  productionBroker: true,
  pluginFixtures: true,
  readState: true,
  historyCounts: { alpha: 20, beta: 1 },
  agentMessageDeletion: true,
});

const filler = "More of the write-up follows here. ".repeat(12);
// Each message a second after the last, so they sort in the order sent.
let clock = Math.floor(Date.now() / 1000);
const post = (app, content, tags = []) => {
  const event = app.signOwnerAgent({
    kind: 9,
    content,
    created_at: ++clock,
    tags: [["h", "alpha"], ["audience", "details"], ...tags],
  });
  app.relay.publish("primary", event);
  return event;
};
const timeline = (page) => page.locator("[data-channel-timeline]");
const row = (page, event) =>
  timeline(page).locator(`[data-message-id="${event.id}"]`);

test("your agent's latest details message opens in place; a taller one shows from its start and is read there", async ({
  page,
  app,
}) => {
  await open(page, app);
  await page.getByRole("textbox", { name: "Message #Alpha" }).focus();
  const short = post(app, `Short brief\n\n${filler}`);
  const less = row(page, short).getByRole("button", {
    name: "Show less",
    exact: true,
  });
  await expect(less).toHaveAttribute("aria-expanded", "true");
  await expect(row(page, short).getByText(filler.trim())).toBeInViewport();
  // A newer message does not fold it.
  const tall = post(
    app,
    `Tall brief\n\n${`${filler}\n\n`.repeat(24)}Tall ending`,
  );
  await expect(less).toBeVisible();
  // Taller than the view, it shows from its brief, not its end, and the
  // timeline stops following there.
  const brief = row(page, tall).getByText("Tall brief", { exact: true });
  await expect(brief).toBeInViewport();
  await expect(row(page, tall).getByText("Tall ending")).not.toBeInViewport();
  await expect
    .poll(async () => (await channelUnread(page, "alpha")).observedCount)
    .toBe(0);
  const top = await brief.evaluate(
    (element) => element.getBoundingClientRect().top,
  );
  app.append(
    "primary",
    "alpha",
    "A later message",
    true,
    true,
    undefined,
    undefined,
    [],
    ++clock,
  );
  await expect(
    page.getByRole("button", { name: "1 new message", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      brief.evaluate((element) => element.getBoundingClientRect().top),
    )
    .toBeCloseTo(top, 0);
});

test("an agent-only message after your agent's tall details message doesn't keep it unread", async ({
  page,
  app,
}) => {
  await open(page, app);
  await page.getByRole("textbox", { name: "Message #Alpha" }).focus();
  const tall = post(
    app,
    `Tall brief\n\n${`${filler}\n\n`.repeat(24)}Tall ending`,
  );
  app.relay.publish(
    "primary",
    app.signOwnerAgent({
      kind: 9,
      content: "For other agents",
      created_at: ++clock,
      tags: [
        ["h", "alpha"],
        ["audience", "agents"],
      ],
    }),
  );
  await expect(
    row(page, tall).getByText("Tall brief", { exact: true }),
  ).toBeInViewport();
  await expect(row(page, tall).getByText("Tall ending")).not.toBeInViewport();
  await expect
    .poll(async () => (await channelUnread(page, "alpha")).observedCount)
    .toBe(0);
});

test("a details message that shows as text past a parse limit folds to its brief's lines", async ({
  page,
  app,
}) => {
  await open(page, app);
  // GFM pads the 60 one-cell rows to the header's 200 columns: 12,200 cells,
  // past the table budget, so the chat shows the body as text.
  const table = `|${"h|".repeat(200)}\n|${"-|".repeat(200)}\n${"|x|\n".repeat(60)}`;
  const content = `Plain brief\n\n${table}Plain ending`;
  const lines = (event, start = /^Plain brief/) =>
    row(page, event)
      .getByText(start)
      .evaluate((element) => {
        const line = Number.parseFloat(getComputedStyle(element).lineHeight);
        return {
          shown: element.clientHeight / line,
          whole: element.scrollHeight / line,
        };
      });
  // Someone else's starts folded, at the brief's 4 lines.
  const other = app.append(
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
  const more = row(page, other).getByRole("button", {
    name: "Show more",
    exact: true,
  });
  await expect(more).toHaveAttribute("aria-expanded", "false");
  const folded = await lines(other);
  expect(folded.shown).toBeCloseTo(4, 0);
  expect(folded.whole).toBeGreaterThan(60);
  // The toggle sits at the timeline's bottom edge. Virtua holds the list's
  // pointer events off for 150ms after every scroll, and Playwright's retry
  // scrolls again, so a click can reach the scroller instead. This test is
  // about the fold, not hit testing: toggle by keyboard.
  await more.press("Enter");
  const less = row(page, other).getByRole("button", {
    name: "Show less",
    exact: true,
  });
  await expect(less).toHaveAttribute("aria-expanded", "true");
  const whole = await lines(other);
  expect(whole.shown).toBeGreaterThan(60);
  expect(whole.shown).toBeCloseTo(whole.whole, 0);
  await less.press("Enter");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  expect((await lines(other)).shown).toBeCloseTo(4, 0);
  // Show more is reading intent, so the timeline stopped following. Go back
  // to the latest message, so the list draws each new message below.
  await end(page);
  // Past the depth limit: three lines of text, and the last one wraps.
  const wrapped = `Plain brief [^1]\n\n[^1]: ${"- ".repeat(5_000)}x`;
  const deep = app.append(
    "primary",
    "alpha",
    wrapped,
    true,
    false,
    undefined,
    undefined,
    [["audience", "details"]],
    ++clock,
  );
  await expect(
    row(page, deep).getByRole("button", { name: "Show more", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
  expect((await lines(deep)).shown).toBeCloseTo(4, 0);
  // Text that fills the brief's 4 lines, and an edit that adds a fifth line
  // at the same height: Show more comes for it. The first line can wrap, so
  // an edit first fills the lines that it leaves.
  const first = `${">".repeat(101)} x`;
  const edited = app.append(
    "primary",
    "alpha",
    first,
    true,
    true,
    undefined,
    undefined,
    [["audience", "details"]],
    ++clock,
  );
  const text = row(page, edited).getByText(/^>+ x/);
  await expect(text).toBeVisible();
  const wraps = Math.round((await lines(edited, /^>+ x/)).whole);
  expect(wraps).toBeLessThan(4);
  const four = `${first}${"\nmore".repeat(4 - wraps)}`;
  app.edit("primary", "alpha", edited, four);
  await expect(text).toContainText("more");
  const filled = await lines(edited, /^>+ x/);
  expect(filled.shown).toBeCloseTo(4, 1);
  expect(filled.whole).toBeCloseTo(4, 1);
  await expect(
    row(page, edited).getByRole("button", { name: /^Show (more|less)$/ }),
  ).toHaveCount(0);
  // An edit takes its time from its target, so this one is a second later.
  app.edit(
    "primary",
    "alpha",
    { ...edited, created_at: edited.created_at + 1 },
    `${four}\nfifth`,
  );
  clock += 2;
  await expect(
    row(page, edited).getByRole("button", { name: "Show more", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
  const hidden = await lines(edited, /^>+ x/);
  expect(hidden.shown).toBeCloseTo(4, 1);
  expect(hidden.whole).toBeCloseTo(5, 0);
  // The latest from the viewer's agent opens whole, and offers Show less.
  const own = post(app, content);
  await expect(
    row(page, own).getByRole("button", { name: "Show less", exact: true }),
  ).toHaveAttribute("aria-expanded", "true");
  expect((await lines(own)).shown).toBeGreaterThan(60);
  // Taller than the view, it stopped the timeline at its start. Go back to
  // the latest message again.
  await end(page);
  // So does one with few lines of text that wrap to many.
  const ownWrapped = post(app, wrapped);
  await expect(
    row(page, ownWrapped).getByRole("button", {
      name: "Show less",
      exact: true,
    }),
  ).toHaveAttribute("aria-expanded", "true");
  expect((await lines(ownWrapped)).shown).toBeGreaterThan(20);
});

test("an open details message offers Show less when a narrower pane wraps its text past the brief", async ({
  page,
  app,
}) => {
  await open(page, app);
  // Past the depth limit: one line of text, which wraps at a narrow width. It
  // stays clear of the brief at full width with any profile picture size.
  const own = post(app, `${">".repeat(101)} ${"wrap ".repeat(24)}x`);
  const text = row(page, own).getByText(/^>+ wrap/);
  await expect(text).toBeVisible();
  const lines = () =>
    text.evaluate(
      (element) =>
        element.clientHeight /
        Number.parseFloat(getComputedStyle(element).lineHeight),
    );
  expect(await lines()).toBeLessThan(4);
  const less = row(page, own).getByRole("button", {
    name: "Show less",
    exact: true,
  });
  await expect(less).toHaveCount(0);
  await page.setViewportSize({ width: 480, height: 950 });
  await expect(less).toHaveAttribute("aria-expanded", "true");
  expect(await lines()).toBeGreaterThan(5);
});

test.describe("In a long channel", () => {
  test.use({ historyCounts: { alpha: 120, beta: 1 } });

  test("a folded details message stays folded after it scrolls out of the list and back", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const event = post(app, `Kept brief\n\n${filler}`);
    await expect(
      row(page, event).getByRole("button", { name: "Show less", exact: true }),
    ).toBeVisible();
    // Folded by the reader, then scrolled far enough for the list to drop it.
    await row(page, event)
      .getByRole("button", { name: "Show less", exact: true })
      .click();
    // A focused row stays mounted; the reader moves on to the composer.
    await page.getByRole("textbox", { name: "Message #Alpha" }).focus();
    const history = page.getByRole("region", {
      name: "Channel message history",
    });
    // Older pages load at the top; keep going until the row is dropped.
    await expect
      .poll(async () => {
        await history.evaluate((element) => {
          element.scrollTop = 0;
        });
        return row(page, event).count();
      })
      .toBe(0);
    await history.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(
      row(page, event).getByRole("button", { name: "Show more", exact: true }),
    ).toBeVisible();
  });
});

test.describe("In a thread", () => {
  test.use({ threadUnread: true });

  test("a taller latest reply from your agent shows from its start in the thread", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const root = app.histories
      .get("primary/alpha")
      .find((row) => row.content.startsWith("Thread root"));
    const rootRow = timeline(page).locator(`[data-message-id="${root.id}"]`);
    await rootRow.hover();
    await rootRow.getByRole("button", { name: /^View thread:/ }).click();
    await expect(
      page.getByRole("textbox", { name: "Reply to thread", exact: true }),
    ).toBeVisible();
    const reply = post(
      app,
      `Thread brief\n\n${`${filler}\n\n`.repeat(24)}Thread ending`,
      [
        ["e", root.id, "", "root"],
        ["e", root.id, "", "reply"],
      ],
    );
    const shown = page
      .locator(`[data-message-id="${reply.id}"]`)
      .filter({ hasNot: timeline(page) })
      .last();
    await expect(
      shown.getByRole("button", { name: "Show less", exact: true }),
    ).toHaveCount(1);
    await expect(
      shown.getByText("Thread brief", { exact: true }),
    ).toBeInViewport();
    await expect(shown.getByText("Thread ending")).not.toBeInViewport();
  });

  test("your agent's tall nested reply is read from its start while an older reply far below it stays unread", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const history = app.histories.get("primary/alpha");
    const root = history.find(({ content }) => content === "Thread root 0");
    const parent = history.find(({ content }) => content === "Broadcast reply");
    const rootRow = row(page, root);
    await rootRow.hover();
    await rootRow.getByRole("button", { name: /^View thread:/ }).click();
    const pane = page.getByRole("region", {
      name: "Thread messages",
      exact: true,
    });
    const reply = (event) => pane.locator(`[data-message-id="${event.id}"]`);
    await pane
      .locator(`li:has([data-message-id="${parent.id}"])`)
      .locator('button[aria-expanded="false"]')
      .first()
      .click();
    await expect(
      pane.getByText("Broadcast descendant", { exact: true }),
    ).toBeVisible();
    // The reader looks away while both replies arrive.
    await page.evaluate(() => {
      document.hasFocus = () => false;
      window.dispatchEvent(new Event("blur"));
    });
    const below = app.signPeer({
      kind: 9,
      content: "Older reply below",
      created_at: ++clock,
      tags: [
        ["h", "alpha"],
        ["e", root.id, "", "reply"],
      ],
    });
    app.relay.publish("primary", below);
    const tall = post(
      app,
      `Tall brief\n\n${`${filler}\n\n`.repeat(60)}Tall ending`,
      [
        ["e", root.id, "", "root"],
        ["e", parent.id, "", "reply"],
      ],
    );
    const unread = (event) =>
      page.evaluate(
        (id) =>
          window.fixtureRelay.snapshot().session.unread.attention("alpha", id)
            .unread,
        event.id,
      );
    await expect(reply(tall)).toBeAttached();
    await expect.poll(() => unread(tall)).toBe(true);
    await expect.poll(() => unread(below)).toBe(true);
    // The thread mounts only the replies near the view, so nothing on the page
    // shows that one is left below.
    await expect(async () => {
      await reply(tall).evaluate((element) =>
        element.scrollIntoView({ block: "start" }),
      );
      await expect(reply(below)).toHaveCount(0, { timeout: 500 });
    }).toPass();
    await page
      .getByRole("textbox", { name: "Reply to thread", exact: true })
      .focus();
    await page.evaluate(() => {
      delete document.hasFocus;
      window.dispatchEvent(new Event("focus"));
    });
    await expect.poll(() => unread(tall)).toBe(false);
    expect(await unread(below)).toBe(true);
  });
});
