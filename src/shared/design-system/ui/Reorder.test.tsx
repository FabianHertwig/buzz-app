// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { ReorderHandle, ReorderItem, ReorderList } from "./Reorder";

afterEach(cleanup);

function Example({ handle }: { handle: boolean }) {
  const [values, setValues] = useState(["Red", "Green", "Blue"]);
  return (
    <ReorderList values={values} onReorder={setValues} labelOf={(v) => v}>
      {values.map((value) => (
        <ReorderItem key={value} value={value} handle={handle}>
          {handle && <ReorderHandle />}
          {value}
        </ReorderItem>
      ))}
    </ReorderList>
  );
}

const order = () =>
  screen.getAllByRole("listitem").map((item) => item.textContent);

it("moves an item with its handle's arrow keys and says where it went", async () => {
  const user = userEvent.setup();
  render(<Example handle />);
  await user.tab();
  await user.keyboard("{ArrowDown}");
  expect(order()).toEqual(["Green", "Red", "Blue"]);
  expect(screen.getByRole("status")).toHaveTextContent("Red moved to 2 of 3");
  await user.keyboard("{ArrowDown}{ArrowDown}");
  expect(order()).toEqual(["Green", "Blue", "Red"]);
});

it("picks up, moves and cancels a whole item from the keyboard, saying each step", async () => {
  const user = userEvent.setup();
  render(<Example handle={false} />);
  const status = screen.getByRole("status");
  await user.tab();
  await user.keyboard(" ");
  expect(status).toHaveTextContent("Red picked up, 1 of 3");
  await user.keyboard("{ArrowDown}");
  expect(order()).toEqual(["Green", "Red", "Blue"]);
  expect(status).toHaveTextContent("Red moved to 2 of 3");
  await user.keyboard("{Escape}");
  expect(order()).toEqual(["Red", "Green", "Blue"]);
  expect(status).toHaveTextContent("Move canceled");
});
