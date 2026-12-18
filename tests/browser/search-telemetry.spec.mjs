import { test, expect } from "./fixture.mjs";

test.use({ productionBroker: true, pluginFixtures: true, video: "on" });

test("search lifecycle and activation join the outgoing filter only while subscribed", async ({
  page,
  app,
}) => {
  const searches = [];
  page.on("request", (request) => {
    if (
      !new URL(request.url()).pathname.endsWith("/query") ||
      request.method() !== "POST"
    )
      return;
    const filters = request.postDataJSON();
    if (Array.isArray(filters))
      searches.push(...filters.filter((filter) => filter.search));
  });
  await page.goto(app.origin);
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => typeof window.fixtureObserveSearch))
    .toBe("function");
  app.append(
    "primary",
    "alpha",
    "relay only joinneedle",
    false,
    true,
    undefined,
    undefined,
    [],
    1600000000,
  );
  const trigger = page.getByRole("button", {
    name: "Search Buzz",
    exact: true,
  });
  await trigger.click();
  let input = page.getByRole("combobox", { name: "Search Buzz" });
  await input.fill("unobservedneedle");
  await expect
    .poll(() => searches.some((filter) => filter.search === "unobservedneedle"))
    .toBe(true);
  const untouched = searches.find(
    (filter) => filter.search === "unobservedneedle",
  );
  expect(untouched).not.toHaveProperty("query_id");
  expect(untouched).not.toHaveProperty("attempt");
  expect(await page.evaluate(() => window.fixtureSearchEvents)).toEqual([]);
  await input.press("Escape");
  await expect(input).not.toBeVisible();
  // A scoped consumer must not instrument another community, even on wire.
  await page.evaluate(() =>
    window.fixtureObserveSearch(true, ["https://secondary.example"]),
  );
  await trigger.click();
  input = page.getByRole("combobox", { name: "Search Buzz" });
  await input.fill("excludedneedle");
  await expect
    .poll(() => searches.some((filter) => filter.search === "excludedneedle"))
    .toBe(true);
  expect(
    searches.find((filter) => filter.search === "excludedneedle"),
  ).not.toHaveProperty("query_id");
  expect(await page.evaluate(() => window.fixtureSearchEvents)).toEqual([]);
  await input.press("Escape");
  await expect(input).not.toBeVisible();
  await page.evaluate(() =>
    window.fixtureObserveSearch(true, ["https://primary.example"]),
  );
  await trigger.click();
  input = page.getByRole("combobox", { name: "Search Buzz" });
  // An author filter intentionally uses relay-ranked search, even if a
  // late startup head read has already added this hit to the device index.
  await input.fill("from:me joinneedle");
  const row = page
    .locator("[data-search-result]")
    .filter({ hasText: "relay only joinneedle" });
  await expect(row).toBeVisible();
  await expect
    .poll(() => searches.some((filter) => filter.search === "joinneedle"))
    .toBe(true);
  const wire = searches.find((filter) => filter.search === "joinneedle");
  const events = await page.evaluate(() => window.fixtureSearchEvents);
  const issued = events.find(
    (event) =>
      event.type === "queryIssued" && event.queryText === "from:me joinneedle",
  );
  expect(issued).toMatchObject({
    version: 1,
    community: expect.any(String),
    scope: "global",
    attempt: 1,
  });
  expect(wire).toMatchObject({
    query_id: issued.queryId,
    attempt: issued.attempt,
  });
  await expect
    .poll(() =>
      app.report.queries.some(
        ({ filter }) =>
          filter.search === "joinneedle" &&
          filter.query_id === issued.queryId &&
          filter.attempt === issued.attempt,
      ),
    )
    .toBe(true);
  expect(
    events.some(
      (event) =>
        event.type === "sessionStart" && event.sessionId === issued.sessionId,
    ),
  ).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          window.fixtureSearchEvents.some(
            (event) =>
              event.type === "resultsUpdated" &&
              event.queryId === id &&
              event.groups.some((group) =>
                group.results.some(
                  (result) => result.eventId && result.source === "relay",
                ),
              ),
          ),
        issued.queryId,
      ),
    )
    .toBe(true);
  await row.click();
  await expect(input).not.toBeVisible();
  const finished = await page.evaluate(() => window.fixtureSearchEvents);
  const activated = finished.find(
    (event) =>
      event.type === "resultActivated" && event.queryId === issued.queryId,
  );
  expect(activated).toMatchObject({
    sessionId: issued.sessionId,
    attempt: wire.attempt,
    kind: "message",
    group: "Messages",
    position: 1,
    belowMessages: false,
    eventId: expect.any(String),
    relayRank: 1,
    source: "relay",
  });
  expect(
    finished.some(
      (event) =>
        event.type === "sessionEnd" && event.sessionId === issued.sessionId,
    ),
  ).toBe(true);
  await page.evaluate(() => window.fixtureObserveSearch(false));
  await trigger.click();
  input = page.getByRole("combobox", { name: "Search Buzz" });
  await input.fill("againneedle");
  await expect
    .poll(() => searches.some((filter) => filter.search === "againneedle"))
    .toBe(true);
  const disabled = searches.find((filter) => filter.search === "againneedle");
  expect(disabled).not.toHaveProperty("query_id");
  expect(disabled).not.toHaveProperty("attempt");
});
