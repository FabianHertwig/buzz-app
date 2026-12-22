import { test as base, expect } from "./fixture.mjs";
import { openSettings, selectSettingsSection } from "./navigation.mjs";

const test = base;
test.use({
  productionBroker: true,
  builderlabLogin: true,
  developmentReact: true,
  historyCounts: { alpha: 0, beta: 0 },
  savedCommunities: ["primary"],
});

const json = (value, status = 200) => ({
  status,
  headers: {},
  body: JSON.stringify(value),
});

// A signed-in Builderlab account with remote agents whose global instructions
// the fake server keeps in memory, so a reload reads back what was saved.
async function fakeBuilderlab(page) {
  const server = { instructions: "Always cite sources.", saves: [] };
  // Route fulfilment cannot hold a stream open, and a closed one reads as a
  // dropped connection, so the page's Builderlab event stream is a stub that
  // reports this signed-in account once and stays open.
  await page.addInitScript(
    (state) => {
      const Real = window.EventSource;
      // biome-ignore lint/complexity/useArrowFunction: the page calls it with `new`.
      const Stub = function (url, init) {
        if (!String(url).endsWith("/api/builderlab/events"))
          return new Real(url, init);
        const target = new EventTarget();
        const stub = Object.assign(target, {
          url,
          readyState: 1,
          onmessage: null,
          onerror: null,
          onopen: null,
          close() {},
        });
        setTimeout(() => {
          const event = new MessageEvent("message", {
            data: JSON.stringify(state),
          });
          stub.onmessage?.(event);
          target.dispatchEvent(event);
        });
        return stub;
      };
      Object.assign(Stub, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
      window.EventSource = Stub;
    },
    {
      revision: "fixture",
      pending: false,
      auth: {
        subject: "owner",
        email: "owner@example.com",
        expiresAt: "2030-01-01T00:00:00Z",
        capabilities: { can_use_remote_agents: true },
      },
    },
  );
  await page.route("**/api/builderlab/capabilities**", (route) =>
    route.fulfill({
      json: {
        revision: "fixture",
        capabilities: { can_use_remote_agents: true },
      },
    }),
  );
  await page.route("**/api/builderlab/request", async (route) => {
    const input = route.request().postDataJSON();
    const body = input.body ? JSON.parse(input.body) : {};
    const route_ = String(input.path).split("/").at(-1);
    if (route_ === "list-agents")
      return route.fulfill({ json: json({ status: 1, agents: [] }) });
    if (route_ === "get-remote-agent-settings")
      return route.fulfill({
        json: json({ settings: { global_instructions: server.instructions } }),
      });
    if (route_ === "save-remote-agent-settings") {
      server.saves.push(body);
      server.instructions = body.settings.global_instructions;
      return route.fulfill({
        json: json({ settings: { global_instructions: server.instructions } }),
      });
    }
    return route.fulfill({ json: json({}, 404) });
  });
  return server;
}

async function openInstructions(page, app) {
  await page.goto(app.origin);
  await openSettings(page);
  await selectSettingsSection(page, "Builderlab");
  await page
    .getByRole("button", { name: "Open Remote agents", exact: true })
    .click();
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  return page.getByRole("textbox", { name: "Global instructions" });
}

test("edits, imports and saves global instructions that persist across a reload", async ({
  page,
  app,
}, info) => {
  const server = await fakeBuilderlab(page);
  const box = await openInstructions(page, app);
  await expect(box).toHaveValue("Always cite sources.");
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(save).toHaveCount(0);

  await box.fill("Always cite sources.\nBe brief.");
  await expect(save).toBeVisible();
  await save.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("instructions-tab.png") });

  // Import replaces the draft with the file's text.
  await page.getByLabel("Instructions file").setInputFiles({
    name: "AGENTS.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Team rules\nPrefer small PRs."),
  });
  await expect(box).toHaveValue("# Team rules\nPrefer small PRs.");

  await save.click();
  await expect(save).toHaveCount(0);
  expect(server.saves).toEqual([
    { settings: { global_instructions: "# Team rules\nPrefer small PRs." } },
  ]);

  await expect(await openInstructions(page, app)).toHaveValue(
    "# Team rules\nPrefer small PRs.",
  );
});
