import { test, expect } from "./fixture.mjs";

const agent =
  "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const dm = "11111111-1111-4111-8111-111111111111";
test.use({
  productionBroker: true,
  localAgentActivity: true,
  enabledPlugins: ["buzz.bestie"],
  dmMembers: { [dm]: [agent] },
  historyCounts: { alpha: 1, beta: 1 },
  video: "on",
});

// The real shell, legacy page, ordinary DM reader and composer share the same
// saved conversation. No live community or agent is involved.
test("the former pinned DM opens in Direct messages with its draft, history and old thread addresses", async ({
  page,
  app,
}) => {
  const root = app.append(
    "primary",
    dm,
    "Earlier Bestie message",
    false,
    false,
  );
  app.append("primary", dm, "Existing thread reply", false, false, root.id);
  await page.goto(app.origin);
  await expect(
    page.getByRole("button", { name: /^Community switcher:/ }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        (key) =>
          !!window.localAgentFixture?.ready() &&
          !!window.localAgentFixture.services().agents.find(key),
        agent,
      ),
    )
    .toBe(true);
  const legacy = await page.evaluate(
    async ({ agent, dm }) => {
      const connection = window.localAgentFixture.services().relay.snapshot();
      for (const [key, value] of [
        ["solo:default-agent", agent],
        [`draft:${dm}`, "Existing Bestie draft"],
        [`bestie-first-agent.v1:${agent}`, { channel: dm }],
      ])
        localStorage.setItem(
          `buzz-view.v1:${JSON.stringify([connection.scope, key])}`,
          JSON.stringify(value),
        );
      return {
        version: 1,
        kind: "page",
        pluginId: "buzz.bestie",
        pageId: "bestie",
        scope: {
          viewer: connection.viewer,
          communityOrigin: connection.origin,
        },
      };
    },
    { agent, dm },
  );
  await page.reload();
  await expect
    .poll(() =>
      page.evaluate(
        ({ dm, agent }) => {
          if (!window.localAgentFixture?.ready()) return false;
          const connection = window.localAgentFixture
            .services()
            .relay.snapshot();
          const list = connection?.session.channels.list();
          const channel = list?.channels.find((channel) => channel.id === dm);
          return (
            list?.status === "ready" &&
            !channel?.cached &&
            channel?.members?.includes(agent)
          );
        },
        { dm, agent },
      ),
    )
    .toBe(true);
  await page.evaluate((target) => {
    location.hash = `#buzz=${encodeURIComponent(JSON.stringify(target))}`;
  }, legacy);
  const target = () =>
    page.evaluate(() => history.state.buzzNavigationV1.entry.target);
  await expect
    .poll(target)
    .toMatchObject({ kind: "conversation", channelId: dm });
  const composer = page.getByRole("textbox", { name: /^Message / });
  await expect(composer).toHaveText("Existing Bestie draft");
  await expect(
    page.getByRole("article", { name: "Welcome to Buzz" }),
  ).toBeVisible();
  const row = page.locator(
    `[data-sidebar-section="dms"] [data-channel-id="${dm}"]`,
  );
  await expect(row).toBeVisible();
  const messages = page.locator("[data-channel-history] [data-message-id]");
  await expect(messages.first()).toBeVisible();
  const rootId = await messages.first().getAttribute("data-message-id");
  await composer.fill("Continue the same conversation");
  await page.getByRole("button", { name: "Beta", exact: true }).click();
  await row.click();
  await expect(composer).toHaveText("Continue the same conversation");
  await page.evaluate(
    (target) => {
      location.hash = `#buzz=${encodeURIComponent(JSON.stringify(target))}`;
    },
    {
      ...legacy,
      route: {
        version: 1,
        params: { channelId: dm, messageId: rootId, threadRootId: rootId },
      },
    },
  );
  await expect
    .poll(target)
    .toMatchObject({ kind: "conversation", channelId: dm });
  await expect(page.getByRole("textbox", { name: /reply/i })).toBeVisible();
  await page.goBack();
  await expect(composer).toHaveText("Continue the same conversation");
  expect(
    app.report.publications.filter(({ event }) => event.kind === 9),
  ).toHaveLength(0);
});

test.describe("ordinary agent onboarding", () => {
  test.use({
    relayLatencyMs: 600,
    enabledPlugins: [],
    historyCounts: { alpha: 0, beta: 0 },
  });
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem("skip-agent-seed", "1");
      localStorage.setItem(
        "buzzodz.plugins.v1",
        JSON.stringify({
          version: 3,
          enabled: {
            "buzz.bestie": false,
            "buzz.reminders": false,
            "buzz.workflows": false,
          },
        }),
      );
    });
  });

  for (const entry of ["Agents", "an agent card"]) {
    test(`first creation through ${entry} welcomes the owner in the new agent’s DM`, async ({
      page,
      app,
    }) => {
      const dialog = page.getByRole("dialog", { name: "Create agent" });
      if (entry === "Agents") {
        await page.goto(app.origin);
        await page.getByRole("button", { name: "Agents", exact: true }).click();
        await page
          .getByRole("button", { name: "Create your first agent" })
          .click();
        await dialog.getByLabel("Name", { exact: true }).fill("Nova");
      } else {
        await page.route("https://cdn.example/nova.png", (route) =>
          route.fulfill({
            path: "public/bestie.png",
            contentType: "image/png",
          }),
        );
        await page.route("**/nova/agent.json", (route) =>
          route.fulfill({
            json: {
              id: "nova",
              name: "Nova",
              avatarUrl: "https://cdn.example/nova.png",
            },
          }),
        );
        const link = app.append(
          "primary",
          "beta",
          "[Create Nova](buzz://agent/new?card=nova)",
          false,
          false,
        );
        await page.goto(app.origin);
        await page.getByRole("button", { name: "Beta", exact: true }).click();
        await page
          .locator(`[data-channel-timeline] [data-message-id="${link.id}"]`)
          .getByRole("link")
          .click();
        await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue(
          "Nova",
        );
      }
      await dialog.getByRole("button", { name: "Create agent" }).click();
      await expect(dialog).toBeHidden();
      await page
        .locator(`[data-sidebar-section="dms"] [data-channel-id="${dm}"]`)
        .click();
      const welcome = page.getByRole("article", { name: "Welcome to Buzz" });
      await expect(welcome).toBeVisible();
      await expect(welcome).toContainText("Nova");
      await expect(
        page.getByRole("textbox", { name: /^Message / }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Alpha", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "No messages yet.", exact: true }),
      ).toBeVisible();
      await expect(welcome).toHaveCount(0);
    });
  }
});
