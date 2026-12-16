// @vitest-environment jsdom
import { expect, it } from "vitest";
import styles from "./Messages.module.css";
import { highlightMessage } from "./message-highlight";

const painted = styles.messageHighlight ?? "";

function item(html: string) {
  const element = document.createElement("div");
  element.innerHTML = html;
  return element.firstElementChild as HTMLElement;
}
function animationEnd(target: Element, pseudoElement: string) {
  const event = new Event("animationend", { bubbles: true });
  Object.defineProperty(event, "pseudoElement", { value: pseudoElement });
  target.dispatchEvent(event);
}
it("clears when its own wash ends, not another animation", () => {
  const row = item(
    '<div data-message-id="a" data-highlight-surface><span></span></div>',
  );
  highlightMessage(row);
  animationEnd(row.querySelector("span") as Element, "");
  animationEnd(row, "");
  expect(row.classList.contains(painted)).toBe(true);
  animationEnd(row, "::after");
  expect(row.classList.contains(painted)).toBe(false);
});

it("clears when the cue on its bubble ends, not another inner one", () => {
  const bubble = styles.messageBubble ?? "";
  const row = item(
    `<div data-message-id="a" data-highlight-surface><div class="${bubble}"><span></span></div></div>`,
  );
  highlightMessage(row);
  animationEnd(row.querySelector("span") as Element, "::after");
  animationEnd(row.querySelector(`.${CSS.escape(bubble)}`) as Element, "");
  expect(row.classList.contains(painted)).toBe(true);
  animationEnd(
    row.querySelector(`.${CSS.escape(bubble)}`) as Element,
    "::after",
  );
  expect(row.classList.contains(painted)).toBe(false);
});
