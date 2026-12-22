import { finalizeEvent, getPublicKey } from "nostr-tools";
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

// Browser-only: Chromium moves focus to <body> when the focused button is
// disabled, so the picker must keep focus inside itself while it checks a row.
test.use({ productionBroker: true });

const key = new Uint8Array(32).fill(23);
const owner = getPublicKey(key);
const repo = finalizeEvent(
  {
    kind: 30617,
    created_at: 1,
    content: "",
    tags: [
      ["d", "game"],
      ["name", "Game repo"],
      ["buzz-channel", "alpha"],
    ],
  },
  key,
);
const issue = finalizeEvent(
  {
    kind: 1621,
    created_at: 2,
    content: "body",
    tags: [
      ["a", `30617:${owner}:game`],
      ["subject", "Fix login"],
    ],
  },
  key,
);
const events = [repo, issue];
const values = (event, name) =>
  event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1]);
const matches = (filter, event) =>
  (!filter.kinds || filter.kinds.includes(event.kind)) &&
  (!filter.ids || filter.ids.includes(event.id)) &&
  (!filter.authors || filter.authors.includes(event.pubkey)) &&
  Object.entries(filter).every(
    ([name, wanted]) =>
      !name.startsWith("#") ||
      wanted.some((value) => values(event, name.slice(1)).includes(value)),
  );

async function openResources(page, app) {
  const held = [];
  await page.route("**/api/relay/**", async (route) => {
    if (!new URL(route.request().url()).pathname.endsWith("/query"))
      return route.fallback();
    const filters = route.request().postDataJSON();
    const ours = filters.some(
      (filter) =>
        filter.kinds?.some((kind) => [30617, 1621, 1618].includes(kind)) ||
        filter["#a"]?.some((address) => address.includes(owner)) ||
        filter.ids?.includes(issue.id) ||
        filter["#e"]?.includes(issue.id),
    );
    if (!ours) return route.fallback();
    const json = events.filter((event) =>
      filters.some((filter) => matches(filter, event)),
    );
    // Hold only the validation read of the chosen issue; a failed check
    // answers as if the issue was deleted meanwhile.
    if (filters.some((filter) => filter.ids?.includes(issue.id)))
      return held.push((ok) =>
        route.fulfill({ json: ok ? json : [] }).catch(() => {}),
      );
    return route.fulfill({ json });
  });
  await open(page, app);
  return held;
}

// WebKit blurs the search input before the toolbar can measure again.
test("the issue picker returns focus when its trigger leaves", async ({
  page,
  app,
}) => {
  await openResources(page, app);
  const form = page.getByRole("form", { name: /Send a message to/ }).first();
  const more = form.getByRole("button", { name: "More tools" });
  const name = "Add issue or pull request";
  const search = page.getByRole("searchbox", {
    name: "Search issues and pull requests",
  });
  await form.getByRole("button", { name }).click();
  await expect(search).toBeFocused();
  await form.evaluate((el) => {
    el.style.width = "140px";
  });
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await more.click();
  await page.getByRole("menuitem", { name }).click();
  await expect(search).toBeFocused();
  await form.evaluate((el) => {
    el.style.removeProperty("width");
  });
  await page.keyboard.press("Escape");
  await expect(form.getByRole("textbox", { name: /^Message/ })).toBeFocused();
});

async function choose(page, app) {
  const held = await openResources(page, app);
  const input = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await page.getByRole("button", { name: "Add issue or pull request" }).click();
  const row = page.getByRole("button", {
    name: "Fix login, Issue in Game repo",
  });
  await row.click();
  await expect.poll(() => held.length).toBe(1);
  // Pending: rows are disabled, focus stays in the popover and the check is announced.
  await expect(row).toBeDisabled();
  await expect(
    page.getByRole("searchbox", { name: "Search issues and pull requests" }),
  ).toBeFocused();
  await expect(
    page.getByRole("status").filter({ hasText: "Checking the chosen item…" }),
  ).toBeAttached();
  return { input, row, settle: (ok) => held.shift()?.(ok) };
}

test("a checked resource keeps focus in the picker, then lands in the draft", async ({
  page,
  app,
}) => {
  const { input, row, settle } = await choose(page, app);
  settle(true);
  await expect(row).toBeHidden();
  await expect(input).toContainText("Fix login");
  await expect(input).toBeFocused();
});

test("a failed resource check keeps focus in the picker", async ({
  page,
  app,
}) => {
  const { row, settle } = await choose(page, app);
  settle(false);
  await expect(page.getByRole("alert")).toContainText(
    "This issue is no longer available.",
  );
  await expect(row).toBeEnabled();
  await expect(
    page.getByRole("searchbox", { name: "Search issues and pull requests" }),
  ).toBeFocused();
});

test("a failed repository list folds into More tools without another query", async ({
  page,
  app,
}) => {
  let reads = 0;
  await page.route("**/api/relay/**", (route) => {
    const request = route.request();
    if (
      new URL(request.url()).pathname.endsWith("/query") &&
      request
        .postDataJSON()
        .some(
          (filter) =>
            filter.kinds?.includes(30617) &&
            filter["#buzz-channel"]?.includes("alpha"),
        )
    ) {
      reads++;
      // A capped reply cannot establish the full list.
      return route.fulfill({ json: Array(100).fill(repo) });
    }
    return route.fallback();
  });
  await open(page, app);
  const form = page.getByRole("form", { name: /Send a message to/ }).first();
  const name = "Add issue or pull request";
  const button = form.getByRole("button", { name });
  await expect(button).toBeEnabled();
  const before = reads;
  expect(before).toBeGreaterThan(0);
  await form.evaluate((el) => {
    el.style.width = "260px";
  });
  await form.getByRole("button", { name: "More tools" }).click();
  const row = page.getByRole("menuitem", { name });
  await expect(row).toBeEnabled();
  await row.click();
  await expect(
    page.getByRole("button", { name: "Retry repositories" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await form.evaluate((el) => {
    el.style.removeProperty("width");
  });
  await expect(button).toBeEnabled();
  expect(reads).toBe(before);
});
