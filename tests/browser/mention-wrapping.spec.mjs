import { test, expect } from "./source-fixture.mjs";

test("a mention's avatar or icon wraps with the start of its name", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/mention-wrapping.html");
  const artwork = page.getByRole("img", { name: /@/ });
  await expect(artwork).toHaveCount(480);
  const split = await artwork.evaluateAll(
    (items) =>
      items.filter((item) => {
        const letter = document.createRange();
        letter.setStart(item.nextSibling, 0);
        letter.setEnd(item.nextSibling, 1);
        const art = item.getBoundingClientRect();
        const text = letter.getBoundingClientRect();
        return text.top >= art.bottom || art.top >= text.bottom;
      }).length,
  );
  expect(split).toBe(0);
});
