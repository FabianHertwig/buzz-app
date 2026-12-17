import { generateSecretKey, getPublicKey } from "nostr-tools";
import { test, expect } from "./fixture.mjs";

// Real shell anchoring, nonmodal interaction and persisted dismissal need a
// browser. The conditional Bestie note is covered at the component layer.
test.use({
  pinnedAgentsTour: true,
  productionBroker: true,
  localAgentActivity: true,
  channelIds: ["alpha", "beta"],
  historyCounts: { alpha: 2, beta: 0 },
  video: "on",
});

test("introduces pinned agents once and supports dragging context", async ({
  page,
  app,
}, testInfo) => {
  const key = generateSecretKey();
  app.serveProfile(key, { name: "Remote tester", is_agent: true });
  await page.route("**/agent-library", (route) =>
    route.fulfill({
      json: {
        definitions: [],
        identities: [{ pubkey: getPublicKey(key), name: "Remote tester" }],
      },
    }),
  );
  await page.goto(app.origin);
  const tour = page.getByRole("dialog", {
    name: "Pinned agents tour",
    exact: true,
  });
  await expect(tour).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Ask an agent", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("tour-start.png") });
  await tour
    .getByRole("button", { name: "Choose your agents", exact: true })
    .click();
  const search = tour.getByRole("searchbox", { name: "Search agents" });
  const agent = tour.getByRole("checkbox", { name: "Remote tester" });
  await expect(agent).toBeChecked();
  await agent.uncheck();
  await search.fill("no-agent-with-this-name");
  await page.keyboard.press("ArrowLeft");
  await expect(search).toBeFocused();
  await expect(tour.getByRole("status")).toHaveText(
    "No agents match your search.",
  );
  await tour.getByRole("button", { name: "Clear search agents" }).click();
  await expect(agent).not.toBeChecked();
  await tour.getByRole("button", { name: "Back", exact: true }).click();
  await tour
    .getByRole("button", { name: "Choose your agents", exact: true })
    .click();
  await expect(agent).not.toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("tour-agents.png") });
  await tour.getByRole("button", { name: "Done", exact: true }).click();
  await expect(tour).toHaveCount(0);
  await page.reload();
  const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
  await expect(ask).toHaveAttribute("data-ask-draggable", "");
  await ask.click();
  const dialog = page.getByRole("dialog", {
    name: "Ask an agent",
    exact: true,
  });
  await dialog.getByRole("button", { name: /Choose agent. Selected/ }).click();
  await dialog.getByRole("button", { name: "Edit list" }).click();
  const restored = dialog.getByRole("checkbox", { name: "Remote tester" });
  await expect(restored).toBeVisible();
  await expect(restored).not.toBeChecked();
  await ask.click();
  await expect(dialog).toHaveCount(0);
  await expect(tour).toHaveCount(0);
  // Exercise the gesture taught by card two with a real draggable link.
  app.append("primary", "alpha", "https://example.org/reference");
  const source = page.getByRole("link", {
    name: "https://example.org/reference",
    exact: true,
  });
  await expect(source).toBeVisible();
  const sentBefore = app.report.publications.filter(
    ({ event }) => event.kind === 9,
  ).length;
  await source.dragTo(
    page.getByRole("button", { name: "Ask an agent", exact: true }),
  );
  const prompt = page
    .getByRole("dialog", { name: "Ask an agent", exact: true })
    .getByRole("textbox");
  await expect
    .poll(() => prompt.evaluate((element) => element.value))
    .toContain("https://example.org/reference");
  expect(
    app.report.publications.filter(({ event }) => event.kind === 9),
  ).toHaveLength(sentBefore);
});

for (const dismissal of ["Close", "Escape"]) {
  test(`Ask takes precedence and the tour dismisses with ${dismissal}`, async ({
    page,
    app,
  }) => {
    await page.goto(app.origin);
    const tour = page.getByRole("dialog", { name: "Pinned agents tour" });
    const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
    await expect(tour).toBeVisible();
    await ask.click();
    const dialog = page.getByRole("dialog", {
      name: "Ask an agent",
      exact: true,
    });
    await expect(dialog.getByRole("textbox")).toBeEditable();
    await expect(tour).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(tour).toBeVisible();
    if (dismissal === "Close") {
      await tour.getByRole("button", { name: "Close" }).click();
    } else {
      await tour
        .getByRole("button", { name: "Choose your agents" })
        .press("Enter");
      await page.keyboard.press("Tab");
      await expect(
        tour.getByRole("searchbox", { name: "Search agents" }),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      const first = tour.getByRole("checkbox").first();
      await expect(first).toBeFocused();
      await expect(first).toBeChecked();
      await page.keyboard.press("Space");
      await expect(first).not.toBeChecked();
      await page.keyboard.press("Escape");
      await expect(ask).toBeFocused();
    }
    await expect(tour).toHaveCount(0);
  });
}

test("the checklist scrolls below the title and Close control", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 520, height: 500 });
  const identities = Array.from({ length: 20 }, (_, i) => {
    const key = generateSecretKey();
    const name = `Remote tester ${i + 1}`;
    app.serveProfile(key, { name, is_agent: true });
    return { name, pubkey: getPublicKey(key) };
  });
  await page.route("**/agent-library", (route) =>
    route.fulfill({ json: { definitions: [], identities } }),
  );
  await page.goto(app.origin);
  const tour = page.getByRole("dialog", { name: "Pinned agents tour" });
  await tour.getByRole("button", { name: "Choose your agents" }).click();
  const last = tour.getByRole("checkbox").last();
  const close = tour.getByRole("button", { name: "Close" });
  const title = tour.getByText("Choose your agents", { exact: true });
  await expect(tour.getByRole("checkbox")).toHaveCount(21);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await expect(title).toBeInViewport();
  await expect(close).toBeInViewport();
  await close.click();
  await expect(tour).toHaveCount(0);
});
