// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Carousel } from "./Carousel";

afterEach(cleanup);

function draw(names: readonly string[], open = vi.fn()) {
  return (
    <Carousel
      label="People"
      items={names}
      itemKey={(name) => name}
      itemLabel={(name) => name}
    >
      {(name) => (
        <button type="button" onClick={() => open(name)}>
          {name}
        </button>
      )}
    </Carousel>
  );
}

it("uses only the front card, and brings a neighbour forward when chosen", () => {
  const open = vi.fn();
  render(draw(["Ada", "Grace", "Mary"], open));
  // The middle card starts in front.
  fireEvent.click(screen.getByRole("button", { name: "Grace" }));
  expect(open).toHaveBeenLastCalledWith("Grace");
  expect(screen.queryByRole("button", { name: "Mary" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Show Mary" }));
  fireEvent.click(screen.getByRole("button", { name: "Mary" }));
  expect(open).toHaveBeenLastCalledWith("Mary");
  expect(screen.queryByRole("button", { name: "Grace" })).toBeNull();
});

it("moves with the arrow keys and keeps focus on the front card", () => {
  render(draw(["Ada", "Grace", "Mary"]));
  const grace = screen.getByRole("button", { name: "Grace" });
  grace.focus();
  fireEvent.keyDown(grace, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Ada" }),
  );
});

it("brings a card added later to the front", () => {
  const view = render(draw(["Ada"]));
  expect(screen.queryByRole("button", { name: /^Show/ })).toBeNull();
  view.rerender(draw(["Ada", "Grace"]));
  expect(screen.getByRole("button", { name: "Grace" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Show Ada" })).toBeTruthy();
});
