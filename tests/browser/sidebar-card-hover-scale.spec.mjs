import { readFile } from "node:fs/promises";
import { test, expect } from "./playwright-test.mjs";

// A long task sidebar with the real component styles. Hovering a task card
// clears the shade of the other shaded cards. That must restyle only those
// cards; restyling every card makes each pointer move cost time in
// proportion to the sidebar's length.
const CARDS = 3_000;
const SELECTED = 2;

test("hovering a task card restyles only the shaded cards", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "webkit",
    "Chromium restyles every card for any sidebar-level :has() change",
  );
  const styles = await readFile(
    new URL(
      "../../src/shared/design-system/styles/components.css",
      import.meta.url,
    ),
    "utf8",
  );
  const card = (index) =>
    `<div class="navigation-card" data-tone="tonal"><div class="navigation-card-row"><a class="navigation-item"${index === SELECTED ? ' aria-current="page"' : ""}>Task ${index}</a></div></div>`;
  await page.setContent(
    `<!doctype html><style>${styles}.restyle-all .navigation-card{--restyle:1}</style><nav class="buzz-sidebar-navigation">${Array.from({ length: CARDS }, (_, index) => card(index)).join("")}</nav>`,
  );
  const targets = await page.evaluate(() =>
    [...document.querySelectorAll(".navigation-card-row")]
      .slice(0, 12)
      .map((row) => {
        const box = row.getBoundingClientRect();
        return { x: box.left + 10, y: box.top + box.height / 2 };
      }),
  );
  await page.mouse.move(targets[0].x, targets[0].y);
  // Times the style update that each pointer move causes.
  await page.evaluate(() => {
    window.hoverStyle = [];
    addEventListener(
      "pointerover",
      () => {
        const start = performance.now();
        document.documentElement.offsetTop;
        window.hoverStyle.push(performance.now() - start);
      },
      true,
    );
  });
  for (let move = 1; move <= 48; move++) {
    const target = targets[move % targets.length];
    await page.mouse.move(target.x, target.y);
  }
  const { hover, restyleAll } = await page.evaluate(() => {
    const nav = document.querySelector(".buzz-sidebar-navigation");
    let total = 0;
    for (let round = 0; round < 8; round++) {
      nav.classList.toggle("restyle-all");
      const start = performance.now();
      document.documentElement.offsetTop;
      total += performance.now() - start;
    }
    const moves = window.hoverStyle;
    return {
      hover: moves.reduce((sum, time) => sum + time, 0) / moves.length,
      restyleAll: total / 8,
    };
  });
  // Restyling every card is the reference. A hover that touches only the
  // selected card and the hovered card costs a small part of it.
  expect(restyleAll).toBeGreaterThan(1);
  expect(hover).toBeLessThan(restyleAll / 10);
});
