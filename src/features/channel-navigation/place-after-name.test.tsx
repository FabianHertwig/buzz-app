import { afterEach, expect, it } from "vitest";
import { placeAfterName } from "./place-after-name";

afterEach(() => {
  document.body.replaceChildren();
});

function boxAt(left: number, top: number, width: number, height: number) {
  return () => new DOMRect(left, top, width, height);
}

it("keeps a slot in place while its space is hidden, so focus can't scroll to the origin", () => {
  const row = document.createElement("div");
  const name = document.createElement("span");
  const space = document.createElement("span");
  space.setAttribute("data-space", "");
  const slot = document.createElement("div");
  name.append(document.createElement("span"), space);
  row.append(name, slot);
  document.body.append(row);
  row.getBoundingClientRect = boxAt(100, 200, 240, 32);
  // A display: none space has an empty box.
  space.getBoundingClientRect = boxAt(0, 0, 0, 0);

  const unplace = placeAfterName(slot, "data-space");
  expect(slot.style.left).toBe("");
  expect(slot.style.top).toBe("");

  // Shown, it has a box: the slot moves over it.
  space.getBoundingClientRect = boxAt(160, 208, 48, 16);
  slot.dispatchEvent(new Event("pointerleave"));
  expect(slot.style.left).toBe("60px");
  expect(slot.style.top).toBe("16px");

  // Hidden again, the slot keeps its last place.
  space.getBoundingClientRect = boxAt(0, 0, 0, 0);
  slot.dispatchEvent(new Event("pointerleave"));
  expect(slot.style.left).toBe("60px");
  unplace();
});
