import { test, expect } from "./source-fixture.mjs";

const gallery = "/tests/fixtures/message-gallery.html?group=framed-cards";

// A card that draws its own frame must not touch the same author's grouped
// rows: real layout, so it needs a browser.
test("a card that owns its surface keeps the ungrouped row gap from its group", async ({
  page,
}) => {
  await page.goto(gallery);
  await expect(
    page.getByRole("region", { name: "Card", exact: true }),
  ).toHaveCount(3);
  const gap = (above, below) =>
    page.evaluate(
      ([above, below]) => {
        const box = (id) =>
          document
            .querySelector(
              `[data-message-id="${id}"] [class*="messageContent"]`,
            )
            .getBoundingClientRect();
        return box(below).top - box(above).bottom;
      },
      [above, below],
    );
  for (const density of ["bubbles", "compact"]) {
    await page.evaluate((density) => {
      if (density === "compact")
        document.documentElement.dataset.messageDensity = "compact";
    }, density);
    const ungrouped = await gap("card-other", "card-other-reply");
    expect(ungrouped, density).toBeGreaterThan(0);
    for (const [above, below] of [
      ["card-question", "card-question-after"],
      ["card-intro", "card-continued"],
    ])
      expect(
        await gap(above, below),
        `${density} ${above}`,
      ).toBeGreaterThanOrEqual(ungrouped - 0.5);
  }
});
